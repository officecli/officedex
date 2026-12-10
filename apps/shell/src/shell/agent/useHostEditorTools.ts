import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { maxPresentationPreviewTaskBytes } from "@officedex/contracts/stream-protocol";
import { subscribeHostEditorTools, type ActiveClientEditor, type HostSlide } from "../../services/hostEditorTools";
import type { HostConnection } from "../../services/hostHttp";
import type { FileMeta } from "../../shared/uiPort";
import type { DocStreamBlock, SheetRegionV2 } from "@officedex/contracts/stream-protocol";
import type { CanvasAdapter } from "../editor/canvasContract";
import type { SheetRegion, WorkbookFrame } from "../../services/hostEditorTools";

type SheetHeaderRegion = Extract<SheetRegionV2, { kind: "header" }>;

type LiveBook = Omit<WorkbookFrame, "region"> & {
  sequence: number;
  sheetNames?: string[];
  headers: Record<number, SheetHeaderRegion>;
  recent: { sequence: number; region: SheetRegion }[];
  all: { sequence: number; region: SheetRegion }[];
  history?: { sequence: number; region: SheetRegion; previous?: LiveBook["history"] };
};

type LiveDoc = {
  sessionId: string;
  taskId: string;
  attemptId?: string;
  sequence: number;
  blocks: { sequence: number; op: DocStreamBlock }[];
};
export type { LiveBook, LiveDoc };

const encoder = new TextEncoder();

type StoredSlide = { frame: HostSlide; bytes: number };
type CachedSlide = {
  frame?: HostSlide;
  epoch?: number;
  attemptId?: string;
  slides?: ReadonlyMap<number, StoredSlide>;
  totalBytes?: number;
  hasArtifact?: true;
  handingOff?: true;
};

const emptySlides: readonly HostSlide[] = [];

function slideByteSize(frame: HostSlide): number {
  if (!("svg" in frame)) return 0;
  let total = encoder.encode(frame.svg).byteLength;
  if (frame.assets) {
    for (const asset of Object.values(frame.assets)) total += asset.data.length;
  }
  return total;
}

function cacheSlide(slides: ReadonlyMap<string, CachedSlide>, taskId: string, slide: CachedSlide) {
  const next = new Map(slides);
  next.delete(taskId);
  next.set(taskId, slide);
  if (next.size > 4) next.delete(next.keys().next().value!);
  return next;
}

export function useHostEditorSession(
  connection: (() => Promise<HostConnection>) | undefined,
  sessionId: string | null,
  file: FileMeta | null,
  canvas: CanvasAdapter | null,
  taskId?: string,
  watchedTaskId?: string,
): { book?: LiveBook; doc?: LiveDoc; slide: HostSlide | undefined; slides: readonly HostSlide[]; epoch?: number; attemptId?: string } {
  const activeEditor = useRef<ActiveClientEditor | null>(null);
  const activeCanvas = useRef<CanvasAdapter | null>(null);
  const watchedTask = useRef(watchedTaskId);
  const seenCalls = useRef(new Map<string, number>());
  const [slides, setSlides] = useState<ReadonlyMap<string, CachedSlide>>(() => new Map());
  const [book, setBook] = useState<LiveBook>();
  const [doc, setDoc] = useState<LiveDoc>();

  useLayoutEffect(() => {
    activeCanvas.current = canvas;
    activeEditor.current = file && canvas?.executeClientTool
      ? { id: file.id, type: file.type, execute: canvas.executeClientTool.bind(canvas) }
      : null;
    return () => {
      activeCanvas.current = null;
      activeEditor.current = null;
    };
  }, [file, canvas, sessionId]);

  useLayoutEffect(() => {
    watchedTask.current = watchedTaskId;
    setSlides(current => {
      const stale = [...current].filter(([id, slide]) => slide.handingOff && id !== watchedTaskId);
      if (!stale.length) return current;
      const next = new Map(current);
      for (const [id] of stale) next.delete(id);
      return next;
    });
  }, [watchedTaskId]);

  useLayoutEffect(() => {
    setSlides(new Map());
    setBook(undefined);
    setDoc(undefined);
    if (!connection) return;
    return subscribeHostEditorTools({
      connection, sessionId, seenCalls: seenCalls.current, activeEditor: () => activeEditor.current,
      onSheetRegion: ({ sessionId, taskId, attemptId, region }) => setBook(prev => {
        if (region.kind === "reset") return undefined;
        const same = prev?.sessionId === sessionId && prev.taskId === taskId && prev.attemptId === attemptId ? prev : undefined;
        const sequence = (same?.sequence ?? 0) + 1;
        const headers = same?.headers ?? {};
        const sheetNames = region.kind === "workbook_meta" ? region.sheetNames : same?.sheetNames;
        return {
          sessionId,
          taskId,
          attemptId,
          sequence,
          ...(sheetNames ? { sheetNames } : {}),
          headers: region.kind === "header" ? { ...headers, [region.index]: region } : headers,
          history: { sequence, region, previous: same?.history },
          recent: [...(same?.recent.slice(-63) ?? []), { sequence, region }],
          all: [...(same?.all.slice(-511) ?? []), { sequence, region }],
        };
      }),
      onDocBlock: ({ sessionId, taskId, attemptId, op }) => setDoc(prev => {
        if (op.kind === "reset") return undefined;
        const same = prev?.sessionId === sessionId && prev.taskId === taskId && prev.attemptId === attemptId ? prev : undefined;
        const sequence = (same?.sequence ?? 0) + 1;
        return {
          sessionId,
          taskId,
          ...(attemptId ? { attemptId } : {}),
          sequence,
          blocks: [...(same?.blocks.slice(-511) ?? []), { sequence, op }],
        };
      }),
      attachmentEditor: async (id, callId, operation, stillCurrent) => {
        const canvas = activeCanvas.current;
        if (!canvas?.executeAttachmentEdit) throw new Error("Attachment editor unavailable");
        return canvas.executeAttachmentEdit(id, callId, operation, stillCurrent);
      },
      onArtifact: fileId => activeCanvas.current?.invalidate?.(fileId),
      onAttachmentChange: fileId => activeCanvas.current?.invalidate?.(fileId, { whenClean: true }),
      onSlideArtifact: id => setSlides(current => {
        const slide = current.get(id);
        if (slide?.hasArtifact) return current;
        // Journal catch-up can report the artifact before the Host replays the slide.
        return cacheSlide(current, id, { ...slide, hasArtifact: true });
      }),
      onSlideEnd: (id, completed) => {
        const watching = watchedTask.current === id;
        setSlides(current => {
          const slide = current.get(id);
          if (!slide) return current;
          const next = new Map(current);
          if (watching && completed && slide.hasArtifact && slide.frame) next.set(id, { ...slide, handingOff: true });
          else next.delete(id);
          return next;
        });
      },
      onSlideReset: reset => setSlides(current => {
        const existing = current.get(reset.taskId);
        // Explicit attempt reset clears all prior slides for this task so shorter retries never leak old trailing slides.
        return cacheSlide(current, reset.taskId, {
          ...(existing?.hasArtifact && { hasArtifact: true }),
          epoch: reset.epoch ?? existing?.epoch,
          attemptId: reset.attemptId,
          slides: new Map(),
          totalBytes: 0,
        });
      }),
      onSlide: frame => setSlides(current => {
        // A slide can arrive while the current task's REST projection is loading.
        const existing = current.get(frame.taskId);
        // A new server cache epoch or a new generation attemptId starts a fresh snapshot.
        const epochChanged =
          (typeof frame.epoch === "number" &&
            typeof existing?.epoch === "number" &&
            frame.epoch !== existing.epoch) ||
          (typeof frame.attemptId === "string" &&
            typeof existing?.attemptId === "string" &&
            frame.attemptId !== existing.attemptId);
        const byIndex = epochChanged ? new Map<number, StoredSlide>() : new Map(existing?.slides);
        const prior = byIndex.get(frame.slideIndex);
        if (
          !epochChanged &&
          prior &&
          typeof prior.frame.revision === "number" &&
          typeof frame.revision === "number" &&
          frame.revision < prior.frame.revision
        ) {
          return current;
        }
        let totalBytes = epochChanged ? 0 : (existing?.totalBytes ?? 0) - (prior?.bytes ?? 0);
        if (prior) byIndex.delete(frame.slideIndex);

        let nextFrame: HostSlide = frame;
        let nextBytes = slideByteSize(frame);
        if (totalBytes + nextBytes > maxPresentationPreviewTaskBytes) {
          for (const [oldIdx, oldEntry] of byIndex) {
            if (totalBytes + nextBytes <= maxPresentationPreviewTaskBytes) break;
            if (oldEntry.bytes === 0) continue;
            totalBytes -= oldEntry.bytes;
            const { type, sessionId: sId, taskId: tId, attemptId, slideIndex: oldSlideIndex, phase, epoch, revision } = oldEntry.frame;
            byIndex.set(oldIdx, {
              frame: {
                type,
                sessionId: sId,
                taskId: tId,
                ...(attemptId !== undefined && { attemptId }),
                slideIndex: oldSlideIndex,
                phase,
                ...(epoch !== undefined && { epoch }),
                ...(revision !== undefined && { revision }),
                reason: "preview-budget-exceeded",
              },
              bytes: 0,
            });
          }
          if (totalBytes + nextBytes > maxPresentationPreviewTaskBytes) {
            const { type, sessionId: sId, taskId: tId, attemptId, slideIndex, phase, epoch, revision } = frame;
            nextFrame = {
              type,
              sessionId: sId,
              taskId: tId,
              ...(attemptId !== undefined && { attemptId }),
              slideIndex,
              phase,
              ...(epoch !== undefined && { epoch }),
              ...(revision !== undefined && { revision }),
              reason: "preview-budget-exceeded",
            };
            nextBytes = 0;
          }
        }
        byIndex.set(frame.slideIndex, { frame: nextFrame, bytes: nextBytes });
        totalBytes += nextBytes;
        return cacheSlide(current, frame.taskId, {
          ...existing,
          epoch: frame.epoch ?? existing?.epoch,
          attemptId: frame.attemptId ?? (epochChanged ? undefined : existing?.attemptId),
          frame: nextFrame,
          slides: byIndex,
          totalBytes,
        });
      }),
    });
  }, [connection, sessionId]);

  const entry = taskId ? slides.get(taskId) : undefined;
  const active = entry?.frame && entry.frame.sessionId === sessionId && (!entry.handingOff || taskId === watchedTaskId)
    ? entry : undefined;
  const orderedSlides = useMemo(() => {
    if (!active?.slides?.size) return emptySlides;
    return [...active.slides.values()]
      .map(item => item.frame)
      .sort((a, b) => a.slideIndex - b.slideIndex);
  }, [active?.slides]);

  return {
    ...(book && book.sessionId === sessionId && { book }),
    ...(doc && doc.sessionId === sessionId && { doc }),
    slide: active?.frame,
    slides: orderedSlides,
    ...(active?.epoch !== undefined && { epoch: active.epoch }),
    ...(active?.attemptId !== undefined && { attemptId: active.attemptId }),
  };
}

export function useHostEditorTools(
  connection: (() => Promise<HostConnection>) | undefined,
  sessionId: string | null,
  file: FileMeta | null,
  canvas: CanvasAdapter | null,
  taskId?: string,
  watchedTaskId?: string,
) {
  return useHostEditorSession(connection, sessionId, file, canvas, taskId, watchedTaskId).slide;
}
