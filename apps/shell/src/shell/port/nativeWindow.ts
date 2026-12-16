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
  onFocusShortcut?(listener: (key: "\\" | "j") => void): () => void;
  setFocusShortcuts?(toggleMode: boolean, togglePeek: boolean): void;
  onToggleSidebarRequested?(listener: () => void): () => void;
  onCloseTabRequested?(listener: () => void): () => void;
  setTheme?(theme: "light" | "dark"): void;
  setLanguage?(language: string): void;
  printActive?(): void;
}

type NativeImage = { bytes: Uint8Array<ArrayBuffer>; type: string };

export interface DesktopPreload {
  readImageEditDraft?(key: string): string | null | false;
  writeImageEditDraft?(key: string, raw: string | null): boolean;
  window: NativeWindow;
  connection(): Promise<HostConnection>;
  prepareUpdate(): Promise<void>;
  takeOpenFiles?(): Promise<string[]>;
  notify?(input: { title: string; body: string }): Promise<void>;
  pickAssets(kind: "attachments" | "references"): Promise<string[] | null>;
  pickDirectory?(): Promise<string | null>;
  pickTemplateSource(): Promise<{ selectionId: string; fileName: string } | null>;
  grantTemplateSource(selectionId: string): Promise<{ path: string; sourceGrant: string }>;
  readImageReference(path: string): Promise<NativeImage>;
  importImageReference(bytes: Uint8Array<ArrayBuffer>, extension: string): Promise<string>;
  readImage(fileId: string): Promise<NativeImage>;
  copyFile(fileId: string): Promise<string | null>;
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
    onFocusShortcut: host?.onFocusShortcut,
    setFocusShortcuts: host?.setFocusShortcuts,
    onToggleSidebarRequested: host?.onToggleSidebarRequested,
    onCloseTabRequested: host?.onCloseTabRequested,
    setTheme: theme => host?.setTheme?.(theme),
    printActive: host?.printActive ? () => host.printActive?.() : undefined,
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
