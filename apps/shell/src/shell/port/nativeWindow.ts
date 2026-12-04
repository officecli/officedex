import type { WindowPort } from "@officedex/contracts/uiPort";
import type { KitViewPort } from "@officedex/contracts/editor-bridge";
import type { HostConnection } from "../../services/hostHttp";

interface NativeWindow {
  close(): void;
  minimize(): void;
  toggleFullscreen(): void;
  toggleMaximize(): void;
  fullscreen(): Promise<boolean>;
  onFullscreenChange(listener: (fullscreen: boolean) => void): () => void;
  onSaveRequested(listener: () => void): () => void;
}

export interface DesktopPreload {
  window: NativeWindow;
  connection(): Promise<HostConnection>;
  takeOpenFiles?(): Promise<string[]>;
  readImage?(fileId: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string }>;
  copyFile?(fileId: string): Promise<string | null>;
  listDrafts?(): Promise<{ id: string; name: string; updatedAt: string }[]>;
  restoreDraft?(id: string): Promise<string>;
  droppedPath(file: File): string;
  connect(sessionId: string): void;
  activate(sessionId: string | null): void;
  editor?: KitViewPort;
}

export function desktopPreload(): DesktopPreload | undefined {
  return (globalThis.window as (Window & { documents?: DesktopPreload }) | undefined)?.documents;
}

export function createNativeWindowControls(): WindowPort {
  const host = desktopPreload()?.window;
  let fullscreen = false;
  let revision = 0;
  let unsubscribe: (() => void) | undefined;
  const listeners = new Set<(value: boolean) => void>();
  const announce = (value: boolean) => {
    if (value === fullscreen) return;
    fullscreen = value;
    for (const listener of listeners) listener(value);
  };
  return {
    close: () => host?.close(),
    minimize: () => host?.minimize(),
    toggleFullscreen: () => host?.toggleFullscreen(),
    isFullscreen: () => fullscreen,
    onSaveRequested: host?.onSaveRequested,
    onFullscreenChange(listener) {
      listeners.add(listener);
      if (host && !unsubscribe) {
        const snapshotRevision = ++revision;
        unsubscribe = host.onFullscreenChange(value => { revision++; announce(value); });
        void host.fullscreen().then(value => {
          if (revision === snapshotRevision) announce(value);
        }).catch(console.error);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          revision++;
          unsubscribe?.();
          unsubscribe = undefined;
        }
      };
    },
  };
}
