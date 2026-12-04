import { isReadOnlyEditorTool, type KitViewEvent, type KitViewPort, type KitViewSession, type ToolbarMode } from "@officedex/contracts/editor-bridge";
import { describeFailure } from "@officedex/contracts/fileFailure";
import type { FileMeta, ImagePort } from "../shared/uiPort";
import type { CanvasAdapter, CanvasSelection, CanvasShowOptions, CanvasZoom } from "../shell/editor/canvasContract";
import { canvasLocaleTag, readCanvasLocale } from "../shell/editor/canvasLocale";
import { KitFrames } from "./KitFrames";
import "./canvas.css";

interface KitCanvasOptions {
  editor: KitViewPort | undefined;
  connect(sessionId: string): void;
  activate(sessionId: string | null): void;
  images?: ImagePort;
  onError(message: string): void;
}

interface View {
  file: FileMeta;
  session?: KitViewSession;
  preview?: KitViewSession;
  previewRequest?: symbol;
  image?: HTMLImageElement;
  url?: string;
  ready: boolean;
  dirty: boolean;
  selection: CanvasSelection | null;
  revision: number;
  refreshPending?: boolean;
  refreshing?: boolean;
  toolbar: ToolbarMode;
  appliedToolbar?: ToolbarMode;
  changingToolbar?: boolean;
}

export function createKitCanvas(options: KitCanvasOptions): CanvasAdapter {
  const { editor, images } = options;
  const views = new Map<string, View>();
  const sessions = new Map<string, View>();
  const selectionListeners = new Set<(selection: CanvasSelection | null) => void>();
  const dirtyListeners = new Set<(dirty: boolean) => void>();
  const zoomListeners = new Set<(id: string, zoom: CanvasZoom) => void>();
  const failureListeners = new Set<Parameters<NonNullable<CanvasAdapter["onFileFailure"]>>[0]>();
  let active: View | undefined;
  let element: HTMLElement | undefined;
  let frames: KitFrames | undefined;
  let unsubscribe: (() => void) | undefined;

  function fail(view: View, reason: unknown) {
    if (views.get(view.file.id) !== view) return;
    view.ready = false;
    view.selection = null;
    if (active === view) for (const listener of selectionListeners) listener(null);
    const failure = describeFailure("open", reason);
    for (const listener of failureListeners) listener(view.file.id, failure);
    if (!failureListeners.size) options.onError(failure.detail);
  }
  function ready(view: View) {
    if (view.ready) return;
    view.ready = true;
    for (const listener of failureListeners) listener(view.file.id, null);
  }
  async function syncToolbar(view: View) {
    if (!editor || !view.ready || !view.session || view.changingToolbar || view.toolbar === view.appliedToolbar) return;
    view.changingToolbar = true;
    try {
      while (views.get(view.file.id) === view && view.toolbar !== view.appliedToolbar) {
        const mode = view.toolbar;
        await editor.command(view.session.sessionId, { method: "setToolbar", mode, id: crypto.randomUUID() });
        view.appliedToolbar = mode;
        view.selection = null;
        view.revision = -1;
        if (active === view) for (const listener of selectionListeners) listener(null);
      }
    } catch (error) {
      if (views.get(view.file.id) === view) options.onError(String(error));
    } finally { view.changingToolbar = false; }
  }
  async function refresh(view: View) {
    if (!view.ready || view.refreshing || !view.session || !editor) return;
    view.refreshing = true;
    try {
      while (view.refreshPending && views.get(view.file.id) === view && view.ready) {
        view.refreshPending = false;
        await editor.importDisk(view.session.sessionId);
      }
    } catch (error) {
      // A disk conflict still leaves the live editor available to export its changes.
      if (views.get(view.file.id) === view) options.onError(String(error));
    } finally { view.refreshing = false; }
  }
  function observe(event: KitViewEvent) {
    const view = sessions.get(event.sessionId);
    if (!view) return;
    if (event.sessionId === view.preview?.sessionId) {
      if (event.type === "failure") { clearPreview(view); if (active === view) display(view); options.onError(event.detail); }
      return;
    }
    if (event.type === "failure") { fail(view, event.detail); return; }
    if (event.type === "state") {
      const firstState = !view.ready;
      ready(view);
      if (firstState) void syncToolbar(view);
      view.dirty = event.dirty;
      if (view.refreshPending) void refresh(view);
      if (active === view) for (const listener of dirtyListeners) listener(event.dirty);
      if (event.zoom !== undefined) for (const listener of zoomListeners) listener(view.file.id, event.zoom);
    } else if (event.type === "selection" && event.revision > view.revision) {
      view.revision = event.revision;
      view.selection = event.hasSelection ? {
        fileId: view.file.id, label: `${view.file.name} · ${event.summary}`, text: "",
      } : null;
      if (active === view && !view.preview) for (const listener of selectionListeners) listener(view.selection);
    }
  }
  function display(view?: View) {
    active = view;
    const visibleSession = view?.preview?.sessionId ?? view?.session?.sessionId ?? null;
    frames?.show(visibleSession);
    options.activate(visibleSession);
    for (const entry of views.values()) if (entry.image) entry.image.hidden = entry !== view;
    for (const listener of selectionListeners) listener(view?.preview ? null : view?.selection ?? null);
    if (view) for (const listener of dirtyListeners) listener(view.dirty);
  }
  function clearPreview(view: View) {
    view.previewRequest = undefined;
    const id = view.preview?.sessionId;
    if (!id) return;
    view.preview = undefined;
    sessions.delete(id);
    frames?.remove(id);
    void editor?.close(id).catch(error => options.onError(String(error)));
  }
  function remove(view: View) {
    clearPreview(view);
    views.delete(view.file.id);
    if (active === view) display();
    if (view.url) URL.revokeObjectURL(view.url);
    view.image?.remove();
    if (view.session) {
      const id = view.session.sessionId;
      sessions.delete(id);
      frames?.remove(id);
      void editor?.close(id).catch(error => options.onError(String(error)));
    }
  }
  async function open(view: View, show?: CanvasShowOptions) {
    const { file } = view;
    if (file.type === "image") {
      if (!images) throw new Error("Image service unavailable");
      const blob = await images.readFile(file.id);
      if (!element || views.get(file.id) !== view) return;
      const image = element.ownerDocument.createElement("img");
      image.className = "shell-kit-image";
      image.alt = file.name;
      image.draggable = false;
      image.hidden = view !== active;
      view.url = URL.createObjectURL(blob);
      image.onload = () => { if (views.get(file.id) === view) ready(view); };
      image.onerror = () => fail(view, new Error("Image could not be decoded"));
      image.src = view.url;
      view.image = image;
      element.append(image);
      return;
    }
    if (!editor) throw new Error("Desktop editor session service unavailable");
    view.appliedToolbar = view.toolbar;
    const session = await editor.open(file.id, {
      toolbar: show?.toolbarProfile, zoom: typeof show?.zoom === "number" ? show.zoom : undefined,
    });
    if (!frames || views.get(file.id) !== view) { await editor.close(session.sessionId); return; }
    const suite = { doc: "document", sheet: "sheet", slides: "presentation" }[file.type];
    if (!session.sessionId || sessions.has(session.sessionId)) throw new Error("Invalid editor session ID");
    if (session.fileId !== file.id || session.suite !== suite) {
      await editor.close(session.sessionId);
      throw new Error("Editor session belongs to another file");
    }
    try {
      frames.add(session, file.name, canvasLocaleTag(readCanvasLocale()) ?? "en");
    } catch (error) {
      await editor.close(session.sessionId);
      throw error;
    }
    view.session = session;
    sessions.set(session.sessionId, view);
    if (active === view) display(view);
  }
  function show(file: FileMeta, config?: CanvasShowOptions) {
    if (!element) throw new Error("Editor canvas is not mounted");
    let view = views.get(file.id);
    if (view) {
      if (view.file.name !== file.name && view.session) frames?.rename(view.session.sessionId, file.name);
      view.file = file;
      const toolbar = config?.toolbarProfile ?? "full";
      if (view.toolbar !== toolbar) {
        view.toolbar = toolbar;
        void syncToolbar(view);
      }
      if (active !== view) display(view);
      return;
    }
    view = { file, ready: false, dirty: file.dirty, selection: null, revision: -1, toolbar: config?.toolbarProfile ?? "full" };
    views.set(file.id, view);
    display(view);
    const opening = view;
    void open(opening, config).catch(error => fail(opening, error));
  }
  function target(id: string | undefined) {
    if (!active || (id !== undefined && id !== active.file.id) || !active.ready) throw new Error("Editor is not ready");
    return active;
  }
  function listen<T>(set: Set<T>, callback: T) {
    set.add(callback);
    return () => { set.delete(callback); };
  }
  return {
    mount(container) {
      element = container;
      frames = new KitFrames(container, options.connect);
      unsubscribe = editor?.onEvent(observe);
    },
    show,
    hide: () => display(),
    unmount() {
      unsubscribe?.();
      for (const view of views.values()) remove(view);
      frames?.dispose();
      frames = undefined;
      element = undefined;
    },
    onSelection: callback => listen(selectionListeners, callback),
    onDirtyChange: callback => listen(dirtyListeners, callback),
    onZoomChange: callback => listen(zoomListeners, callback),
    onFileFailure: callback => listen(failureListeners, callback),
    async resolveSelection() {
      const view = active;
      if (!view?.ready || view.preview || !view.session || !view.selection || !editor) return null;
      const revision = view.revision;
      const result = await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "resolveSelection" });
      if (active !== view || view.preview || !view.ready || !view.selection || view.revision !== revision || !result || typeof result !== "object") return null;
      return { ...view.selection, text: "text" in result && typeof result.text === "string" ? result.text : "" };
    },
    async executeClientTool(fileId, callId, operation) {
      const view = target(fileId);
      if (!editor || !view.session || view.preview) throw new Error("Editable document unavailable");
      const session = view.session;
      const result = await editor.command(session.sessionId, {
        id: crypto.randomUUID(), method: "agent.exec", callId, ...operation,
      });
      if (isReadOnlyEditorTool(operation.tool)) return result;
      if (result && typeof result === "object" &&
          "uncertain" in result && result.uncertain === true &&
          "retryable" in result && result.retryable === false &&
          "reason" in result && typeof result.reason === "string") return result;
      if (operation.tool === "workbook.save") {
        if (result && typeof result === "object" && "saved" in result) {
          if (result.saved === true) return { saved: true };
          if (result.saved === false && "editorChanged" in result && result.editorChanged === true &&
              "reason" in result && typeof result.reason === "string") return result;
        }
        throw new Error("The workbook did not confirm the save");
      }
      if (result && typeof result === "object" && "noChanges" in result && result.noChanges === true) {
        return { applied: 0, noChanges: true };
      }
      if (!result || typeof result !== "object" || !("noChanges" in result) || result.noChanges !== false) {
        throw new Error("The editor did not confirm whether the document changed");
      }
      // A tab switch does not transfer an outstanding edit to the newly active document.
      if (views.get(fileId) !== view || view.session !== session || !view.ready) {
        return { saved: false, editorChanged: true, reason: "The edited document closed before saving." };
      }
      try {
        const saved = await editor.command(session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
        if (saved && typeof saved === "object" && "complete" in saved && saved.complete === true) {
          return { result, saved: true };
        }
      } catch {
        // Keep private filesystem errors off the conversation stream.
      }
      return { saved: false, editorChanged: true, reason: "The editor changed the document, but saving was not confirmed." };
    },
    async save(fileId) {
      const view = target(fileId);
      if (view.preview) throw new Error("Timeline snapshot is read-only");
      if (view.file.type === "image") return;
      if (!view.session || !editor) throw new Error("Editor session unavailable");
      const receipt = await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
      if (!receipt || typeof receipt !== "object" || !("complete" in receipt) || receipt.complete !== true) {
        throw new Error("The editor did not confirm a complete save");
      }
    },
    async saveCopy(fileId) {
      const view = target(fileId);
      if (view.preview) throw new Error("Return to the current presentation to save a copy");
      if (view.session && editor) return editor.saveCopy(view.session.sessionId);
      const filePath = await images?.saveCopy(fileId);
      return filePath ? { filePath } : null;
    },
    async discard(fileId) {
      const view = views.get(fileId);
      if (!view) return;
      if (view.session && editor) await editor.discard(view.session.sessionId);
      remove(view);
    },
    invalidate(fileId) {
      const view = views.get(fileId);
      if (view && view.file.type !== "image") {
        view.refreshPending = true;
        void refresh(view);
      }
    },
    closeView(fileId) { const view = views.get(fileId); if (view) remove(view); },
    async timeline(fileId) {
      const view = target(fileId);
      if (!editor || view.session?.suite !== "presentation") throw new Error("Choose an open presentation");
      return editor.timeline(view.session.sessionId);
    },
    exitTimeline(fileId) {
      const view = target(fileId);
      clearPreview(view);
      display(view);
    },
    async openTimelineNode(fileId, snapshotId) {
      const view = target(fileId);
      if (!editor || view.session?.suite !== "presentation" || !snapshotId) throw new Error("No active presentation snapshot");
      const request = view.previewRequest = Symbol();
      const preview = await editor.importTimeline(view.session.sessionId, snapshotId);
      if (active !== view || view.previewRequest !== request || !frames || views.get(fileId) !== view) {
        await editor.close(preview.sessionId);
        return;
      }
      clearPreview(view);
      try { frames.add(preview, snapshotId, canvasLocaleTag(readCanvasLocale()) ?? "en"); }
      catch (error) { await editor.close(preview.sessionId); display(view); throw error; }
      view.preview = preview;
      sessions.set(preview.sessionId, view);
      display(view);
    },
    reopen(file) {
      const view = views.get(file.id);
      if (view) remove(view);
      show(file);
    },
  };
}
