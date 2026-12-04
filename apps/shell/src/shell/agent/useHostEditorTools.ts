import { useLayoutEffect, useRef } from "react";
import { subscribeHostEditorTools, type ActiveClientEditor } from "../../services/hostEditorTools";
import type { HostConnection } from "../../services/hostHttp";
import type { FileMeta } from "../../shared/uiPort";
import type { CanvasAdapter } from "../editor/canvasContract";

export function useHostEditorTools(
  connection: (() => Promise<HostConnection>) | undefined,
  sessionId: string | null,
  file: FileMeta | null,
  canvas: CanvasAdapter | null,
) {
  const activeEditor = useRef<ActiveClientEditor | null>(null);
  const seenCalls = useRef(new Map<string, number>());

  useLayoutEffect(() => {
    activeEditor.current = file && canvas?.executeClientTool
      ? { id: file.id, type: file.type, execute: canvas.executeClientTool.bind(canvas) }
      : null;
    return () => { activeEditor.current = null; };
  }, [file, canvas, sessionId]);

  useLayoutEffect(() => {
    if (!connection || !sessionId) return;
    return subscribeHostEditorTools({ connection, sessionId, seenCalls: seenCalls.current, activeEditor: () => activeEditor.current });
  }, [connection, sessionId]);
}
