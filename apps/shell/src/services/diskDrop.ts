import type { FileDropPoint } from "@officedex/contracts/uiPort";

export function onDiskDrop(
  resolvePath: (file: File) => string,
  callback: (paths: string[], point: FileDropPoint) => void,
  target: Window = window,
): () => void {
  function drop(event: DragEvent) {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    if (!(event.target instanceof Element) || !event.target.closest("[data-disk-drop-zone]")) return;
    const paths = Array.from(files, resolvePath).filter(Boolean);
    if (paths.length) callback(paths, { x: event.clientX, y: event.clientY });
  }
  target.addEventListener("drop", drop, true);
  return () => target.removeEventListener("drop", drop, true);
}
