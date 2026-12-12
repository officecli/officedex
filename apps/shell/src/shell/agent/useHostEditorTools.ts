import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { maxPresentationPreviewTaskBytes } from "@officedex/contracts/stream-protocol";
import { subscribeHostEditorTools, type ActiveClientEditor, type HostSlide } from "../../services/hostEditorTools";
import type { HostConnection } from "../../services/hostHttp";
import type { FileMeta } from "../../shared/uiPort";
import type { DocStreamBlock, SheetRegionV2 } from "@officedex/contracts/stream-protocol";
import type { CanvasAdapter } from "../editor/canvasContract";
import type { DocumentBlockFrame, WorkbookFrame } from "../../services/hostEditorTools";
import type { PreviewIssue } from "../../services/livePreviewReplay";

type SnapshotIdentity = { sessionId: string; taskId: string; attemptId?: string };
type Snapshot<T> = SnapshotIdentity & { sequence: number; entries: Map<string, T> };
type SheetEntry = { sequence: number; region: SheetRegionV2 };
type DocEntry = { sequence: number; op: DocStreamBlock };
type LiveBook = SnapshotIdentity & { all: SheetEntry[] };
type LiveDoc = SnapshotIdentity & { blocks: DocEntry[] };

function matchesSnapshot(snapshot: SnapshotIdentity | undefined, frame: SnapshotIdentity) {
  return snapshot?.sessionId === frame.sessionId && snapshot.taskId === frame.taskId && snapshot.attemptId === frame.attemptId;
}

function snapshotFor<T>(current: Snapshot<T> | undefined, frame: SnapshotIdentity): Snapshot<T> {
  if (current && matchesSnapshot(current, frame)) return current;
  return { sessionId: frame.sessionId, taskId: frame.taskId, attemptId: frame.attemptId, sequence: 0, entries: new Map() };
}

function rememberRegion(snapshot: Snapshot<SheetEntry>, frame: WorkbookFrame) {
  let { region } = frame;
  const sequence = frame.seq;
  snapshot.sequence = Math.max(snapshot.sequence, sequence);
  const key = "index" in region ?
    `${region.kind}:${region.index}:${region.kind === "rows" ? region.start : ""}` : region.kind;
  if (region.kind === "reset") snapshot.entries.clear();
  const previous = snapshot.entries.get(key);
  if (region.kind === "workbook_meta" && previous?.region.kind === "workbook_meta") {
    region = { ...region, sheetNames: [...new Set([...previous.region.sheetNames, ...region.sheetNames])] };
  }
  if (!previous || previous.sequence < sequence) snapshot.entries.set(key, { sequence, region });
}

function rememberBlock(snapshot: Snapshot<DocEntry>, frame: DocumentBlockFrame) {
  let { op } = frame;
  const sequence = frame.seq;
  snapshot.sequence = Math.max(snapshot.sequence, sequence);
  const key = op.kind === "block" ? `block:${op.blockId}` : op.kind;
  if (op.kind === "reset") snapshot.entries.clear();
  const previous = snapshot.entries.get(key);
  if (previous && previous.sequence >= sequence) return;
  if (op.kind === "block" && op.fragment !== undefined && op.fragment > 0) {
    const prior = previous?.op;
    if (prior?.kind !== "block" || prior.fragment !== op.fragment - 1) return;
    if (op.block.type === "paragraph" && prior.block.type === "paragraph") {
      op = { ...op, block: { ...op.block, text: prior.block.text + op.block.text } };
    } else if (op.block.type === "table" && prior.block.type === "table") {
      op = { ...op, block: { ...op.block, rows: [...prior.block.rows, ...op.block.rows] } };
    } else return;
  }
  snapshot.entries.set(key, { sequence, op });
}

function ordered<T extends { sequence: number }>(snapshot: Snapshot<T>) {
  return [...snapshot.entries.values()].sort((a, b) => a.sequence - b.sequence);
}

const encoder = new TextEncoder();

type StoredSlide = { frame: HostSlide; bytes: number };
type SlideAdvisory = { update: HostSlide; draft?: Extract<HostSlide, { svg: string }> };
type CachedSlide = {
  frame?: HostSlide;
  resetSession?: string;
  epoch?: number;
  attemptId?: string;
  slides?: ReadonlyMap<number, StoredSlide>;
  advisory?: ReadonlyMap<number, SlideAdvisory>;
  advisorySession?: string;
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
): { book?: LiveBook; doc?: LiveDoc; previewIssues: readonly PreviewIssue[]; slide: HostSlide | undefined;
  slides: readonly HostSlide[]; advisory?: ReadonlyMap<number, SlideAdvisory>;
  epoch?: number; attemptId?: string; resetting?: boolean } {
  const activeEditor = useRef<ActiveClientEditor | null>(null);
  const activeCanvas = useRef<CanvasAdapter | null>(null);
  const watchedTask = useRef(watchedTaskId);
  const seenCalls = useRef(new Map<string, number>());
  const [slides, setSlides] = useState<ReadonlyMap<string, CachedSlide>>(() => new Map());
  const office = useRef<{ book?: Snapshot<SheetEntry>; doc?: Snapshot<DocEntry>; issues: Map<string, PreviewIssue> }>({ issues: new Map() });
  const [officeVersion, pulseOffice] = useState(0);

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
    office.current = { issues: new Map() };
    let renderFrame: number | undefined;
    const scheduleOfficeRender = () => {
      if (renderFrame !== undefined) return;
      renderFrame = requestAnimationFrame(() => {
        renderFrame = undefined;
        pulseOffice(version => version + 1);
      });
    };
    pulseOffice(version => version + 1);
    if (!connection) return;
    const unsubscribe = subscribeHostEditorTools({
      connection, sessionId, seenCalls: seenCalls.current, activeEditor: () => activeEditor.current,
      onSheetRegion: frame => {
        office.current.book = snapshotFor(office.current.book, frame);
        rememberRegion(office.current.book, frame);
        scheduleOfficeRender();
      },
      onDocBlock: frame => {
        office.current.doc = snapshotFor(office.current.doc, frame);
        rememberBlock(office.current.doc, frame);
        scheduleOfficeRender();
      },
      onPreviewIssue: issue => {
        office.current.issues.set(`${issue.taskId}:${issue.key}`, issue);
        if (office.current.issues.size > 256) office.current.issues.delete(office.current.issues.keys().next().value!);
        scheduleOfficeRender();
      },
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
          ...(existing?.frame?.liveProtocol === 2 && { resetSession: reset.sessionId }),
          epoch: reset.epoch ?? existing?.epoch,
          attemptId: reset.attemptId,
          slides: new Map(),
          totalBytes: 0,
        });
      }),
      onSlide: frame => setSlides(current => {
        if (frame.evictedFromCache) return current;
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
        const advisory = new Map(epochChanged ? undefined : existing?.advisory);
        if (frame.phase !== "ready") {
          const previous = advisory.get(frame.slideIndex);
          if (prior || (previous && (frame.seq ?? 0) <= (previous.update.seq ?? 0)) ||
              (frame.round ?? 0) < (previous?.update.round ?? 0)) return current;
          advisory.set(frame.slideIndex, {
            update: frame,
            draft: (frame.round ?? 0) > 0 && previous?.draft ? previous.draft
              : "svg" in frame ? frame : previous?.draft,
          });
          return cacheSlide(current, frame.taskId, {
            ...(!epochChanged && existing),
            attemptId: frame.attemptId,
            advisory,
            advisorySession: frame.sessionId,
          });
        }
        advisory.delete(frame.slideIndex);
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
                evictedFromCache: true,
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
              evictedFromCache: true,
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
          advisory,
          totalBytes,
        });
      }),
    });
    return () => {
      if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
      unsubscribe();
    };
  }, [connection, sessionId]);

  const { book, doc, previewIssues } = useMemo(() => {
    void officeVersion;
    const { book, doc, issues } = office.current;
    return {
      book: book && { taskId: book.taskId, sessionId: book.sessionId, attemptId: book.attemptId, all: ordered(book) },
      doc: doc && { taskId: doc.taskId, sessionId: doc.sessionId, attemptId: doc.attemptId, blocks: ordered(doc) },
      previewIssues: Array.from(issues.values()),
    };
  }, [officeVersion]);
  const entry = taskId ? slides.get(taskId) : undefined;
  const active = entry && (entry.frame?.sessionId === sessionId || entry.resetSession === sessionId || entry.advisorySession === sessionId) &&
    (!entry.handingOff || taskId === watchedTaskId)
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
    previewIssues,
    resetting: !!active?.resetSession && !active.frame,
    slide: active?.frame,
    slides: orderedSlides,
    advisory: active?.advisory,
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
