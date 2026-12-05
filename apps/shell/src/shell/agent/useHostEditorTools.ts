import { useLayoutEffect, useRef, useState } from "react";
import { subscribeHostEditorTools, type ActiveClientEditor, type HostSlide } from "../../services/hostEditorTools";
import type { HostConnection } from "../../services/hostHttp";
import type { FileMeta } from "../../shared/uiPort";
import type { CanvasAdapter } from "../editor/canvasContract";

type CachedSlide = { frame?: HostSlide; hasArtifact?: true; handingOff?: true };

function cacheSlide(slides: ReadonlyMap<string, CachedSlide>, taskId: string, slide: CachedSlide) {
  const next = new Map(slides);
  next.delete(taskId);
  next.set(taskId, slide);
  if (next.size > 4) next.delete(next.keys().next().value!);
  return next;
}

export function useHostEditorTools(
  connection: (() => Promise<HostConnection>) | undefined,
  sessionId: string | null,
  file: FileMeta | null,
  canvas: CanvasAdapter | null,
  taskId?: string,
  watchedTaskId?: string,
) {
  const activeEditor = useRef<ActiveClientEditor | null>(null);
  const activeCanvas = useRef<CanvasAdapter | null>(null);
  const watchedTask = useRef(watchedTaskId);
  const seenCalls = useRef(new Map<string, number>());
  const [slides, setSlides] = useState<ReadonlyMap<string, CachedSlide>>(() => new Map());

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
    if (!connection) return;
    return subscribeHostEditorTools({
      connection, sessionId, seenCalls: seenCalls.current, activeEditor: () => activeEditor.current,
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
      onSlide: frame => setSlides(current => {
        // A slide can arrive while the current task's REST projection is loading.
        return cacheSlide(current, frame.taskId, { ...current.get(frame.taskId), frame });
      }),
    });
  }, [connection, sessionId]);

  const slide = taskId ? slides.get(taskId) : undefined;
  if (!slide?.frame || slide.frame.sessionId !== sessionId || (slide.handingOff && taskId !== watchedTaskId)) return undefined;
  return slide.frame;
}
