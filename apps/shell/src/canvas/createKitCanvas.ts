import { attachmentEditorOpenTimeoutMs, isAttachmentEditId, isReadOnlyEditorTool, type KitViewEvent, type KitViewPort, type KitViewSession, type ToolbarMode } from "@officedex/contracts/editor-bridge";
import { describeFailure } from "@officedex/contracts/fileFailure";
import type { FileMeta, ImagePort } from "../shared/uiPort";
import type { CanvasAdapter, CanvasSelection, CanvasShowOptions, CanvasZoom } from "../shell/editor/canvasContract";
import { canvasLocaleTag, readCanvasLocale } from "../shell/editor/canvasLocale";
import { KitFrames } from "./KitFrames";
import { loadNexaEdgeOps, readNexaEdgeImage } from "../renderer/presentation/bundledPptxDemo";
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
  imageRead?: symbol;
  imageBlob?: Blob;
  url?: string;
  ready: boolean;
  dirty: boolean;
  selection: CanvasSelection | null;
  revision: number;
  refreshPending?: "any" | "clean";
  refreshing?: Promise<void>;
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
  let demo: { startedAt: string | null; stage: HTMLElement; stop: AbortController } | undefined;
  let demoFinished = Promise.resolve();

  async function withScratchEditor<T>(container: HTMLElement, opening: Promise<KitViewSession>, title: string,
    signal: AbortSignal, run: (session: KitViewSession) => Promise<T>, openTimeout?: number) {
    const scratchFrames = frames;
    const session = openTimeout ? await new Promise<KitViewSession>((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("The attachment editor did not open"));
      }, openTimeout);
      void opening.then(opened => {
        clearTimeout(timer);
        if (timedOut) void editor!.close(opened.sessionId).catch(() => {});
        else resolve(opened);
      }, error => {
        clearTimeout(timer);
        reject(error);
      });
    }) : await opening;
    let release: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (!scratchFrames || scratchFrames !== frames) throw new Error("The editor canvas closed");
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("The editor did not open")), attachmentEditorOpenTimeoutMs);
        const abort = () => reject(signal.reason);
        const unsubscribe = editor!.onEvent(event => {
          if (event.sessionId !== session.sessionId) return;
          if (event.type === "state") resolve();
          if (event.type === "failure") reject(new Error(event.detail));
        });
        release = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          unsubscribe();
        };
        signal.addEventListener("abort", abort, { once: true });
        scratchFrames.add(session, title, canvasLocaleTag(readCanvasLocale()) ?? "en", container);
      });
      signal.throwIfAborted();
      return await run(session);
    } finally {
      release?.();
      scratchFrames?.remove(session.sessionId);
      await editor!.close(session.sessionId);
    }
  }

  function stopDemo() {
    demo?.stop.abort();
    demo?.stage.remove();
    demo = undefined;
  }

  async function replayDemo(session: KitViewSession, stage: HTMLElement, signal: AbortSignal) {
    for (const entry of await loadNexaEdgeOps()) {
      signal.throwIfAborted();
      const { op, slide, seq, shape, background } = entry;
      if ((op !== "slide.begin" && op !== "shape.add") || !slide) continue;
      const digest = shape?.kind === "picture" && shape.imageRef?.digest;
      const image = digest ? await readNexaEdgeImage(digest) : undefined;
      signal.throwIfAborted();
      await editor!.command(session.sessionId, { id: crypto.randomUUID(), method: "demo.step", slide, seq, shape,
        background: typeof background === "string" ? background : undefined, image });
      await new Promise(resolve => setTimeout(resolve, 35));
    }
    signal.throwIfAborted();
    stage.dataset.replayComplete = "true";
  }

  function showDemo(startedAt: string | null) {
    if (demo?.startedAt === startedAt || !element || !editor?.openDemo) return;
    stopDemo();
    const stage = element.ownerDocument.createElement("div");
    stage.className = "shell-live-deck";
    stage.dataset.testid = "shell-live-deck";
    const frame = element.ownerDocument.createElement("div");
    frame.className = "shell-live-deck-frame";
    const lock = element.ownerDocument.createElement("div");
    lock.className = "shell-live-deck-lock";
    frame.append(lock);
    stage.append(frame);
    element.append(stage);
    const stop = new AbortController();
    const signal = stop.signal;
    demo = { startedAt, stage, stop };
    // Desktop allows a single recording session. Wait for its close, including
    // when the previous open is still pending, before starting the next one.
    demoFinished = demoFinished.then(async () => {
      if (signal.aborted) return;
      await withScratchEditor(frame, editor.openDemo!(), "NexaEdge AI Fabric", signal, async session => {
        let finish!: () => void;
        const stopped = new Promise<void>(resolve => { finish = resolve; });
        signal.addEventListener("abort", finish, { once: true });
        try {
          // Keep a completed recording visible. On cancel, close the session
          // even if an IPC command is still waiting on the removed frame.
          await Promise.race([stopped, replayDemo(session, stage, signal).then(() => stopped)]);
        } finally {
          signal.removeEventListener("abort", finish);
        }
      });
    }).catch(error => { if (!stop.signal.aborted) options.onError(String(error)); });
  }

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
  function refresh(view: View) {
    const session = view.session;
    if (view.refreshing || !view.ready || !session || !editor || !view.refreshPending) return view.refreshing;
    if (view.refreshPending === "clean" && view.dirty) {
      view.refreshPending = undefined;
      return;
    }
    view.refreshing = (async () => {
      while (view.refreshPending && views.get(view.file.id) === view && view.ready) {
        const mode = view.refreshPending;
        view.refreshPending = undefined;
        if (mode === "clean" && view.dirty) continue;
        if (mode === "clean") await editor.importDisk(session.sessionId, { whenClean: true });
        else await editor.importDisk(session.sessionId);
      }
    })().catch(error => {
      if (views.get(view.file.id) === view) options.onError(String(error));
    }).finally(() => {
      view.refreshing = undefined;
      return refresh(view);
    });
    return view.refreshing;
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
  async function loadImage(view: View) {
    const { file } = view;
    const read = view.imageRead = Symbol();
    const current = () => views.get(file.id) === view && view.imageRead === read;
    try {
      if (!images) throw new Error("Image service unavailable");
      const blob = await images.readFile(file.id);
      if (!element || !current()) return;
      const image = element.ownerDocument.createElement("img");
      image.className = "shell-kit-image";
      image.alt = file.name;
      image.draggable = false;
      image.hidden = view !== active;
      const url = URL.createObjectURL(blob);
      image.onload = () => { if (current()) ready(view); };
      image.onerror = () => { if (current()) fail(view, new Error("Image could not be decoded")); };
      image.src = url;
      view.image?.remove();
      if (view.url) URL.revokeObjectURL(view.url);
      view.ready = false;
      view.imageBlob = blob;
      view.url = url;
      view.image = image;
      element.append(image);
    } catch (error) {
      if (current()) fail(view, error);
    }
  }
  async function open(view: View, show?: CanvasShowOptions) {
    const { file } = view;
    if (file.type === "image") return loadImage(view);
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
    stopDemo();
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
    showFileless({ demo: replay, demoStartedAt = null } = {}) {
      display();
      if (replay) showDemo(demoStartedAt);
      else stopDemo();
    },
    hide() { stopDemo(); display(); },
    unmount() {
      stopDemo();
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
    async executeAttachmentEdit(editId, callId, operation, stillCurrent) {
      if (!element || !editor?.openAttachmentEdit || !isAttachmentEditId(editId) || editId !== callId ||
          operation.tool !== "word.replaceExact" || !stillCurrent()) {
        throw new Error("Attachment editor unavailable");
      }
      const scratch = element.ownerDocument.createElement("div");
      scratch.hidden = true;
      element.append(scratch);
      try {
        return await withScratchEditor(scratch, editor.openAttachmentEdit(editId), "Attachment edit",
          AbortSignal.timeout(attachmentEditorOpenTimeoutMs * 2), async session => {
            if (!stillCurrent()) throw new Error("The conversation changed");
            const result = await editor.command(session.sessionId, {
              id: crypto.randomUUID(), method: "agent.exec", callId, ...operation,
            });
            if (result && typeof result === "object" && "noChanges" in result) {
              if (result.noChanges === true) return { applied: 0, noChanges: true };
              if (result.noChanges === false && stillCurrent()) {
                const saved = await editor.command(session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
                if (saved && typeof saved === "object" && "complete" in saved && saved.complete === true) return { saved: true };
              }
            }
            throw new Error("Attachment edits were not saved");
          }, attachmentEditorOpenTimeoutMs);
      } finally { scratch.remove(); }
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
      if (view.file.type === "image") {
        // Image edits create new versions. Verify the displayed version still exists on disk.
        const shown = view.imageBlob;
        if (!shown || !images) throw new Error("Image service unavailable");
        const disk = await images.readFile(view.file.id);
        const conflict = "The image changed on disk. Reopen it before saving.";
        if (shown.size !== disk.size) throw new Error(conflict);
        const chunkSize = 256 * 1024;
        for (let start = 0; start < shown.size; start += chunkSize) {
          const [left, right] = await Promise.all([shown, disk].map(async blob =>
            new Uint8Array(await blob.slice(start, start + chunkSize).arrayBuffer())));
          if (!left.every((byte, index) => byte === right[index])) throw new Error(conflict);
        }
        if (views.get(view.file.id) !== view || shown !== view.imageBlob) throw new Error(conflict);
        return;
      }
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
    invalidate(fileId, options) {
      const view = views.get(fileId);
      if (view) {
        if (options?.whenClean && view.dirty) return;
        if (view.file.type === "image") { void loadImage(view); return; }
        view.refreshPending = view.refreshPending === "any" || !options?.whenClean ? "any" : "clean";
        return refresh(view);
      }
    },
    async locateReview(fileId, location, text) {
      const deadline = Date.now() + attachmentEditorOpenTimeoutMs;
      let view: View | undefined;
      while (!(view = active)?.ready || view.file.id !== fileId || view.changingToolbar) {
        if (Date.now() >= deadline || !element) throw new Error("The review document did not become ready.");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await view.refreshing;
      if (active !== view || !view.session || !editor || view.preview) throw new Error("Open the current document to locate this change.");
      await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "review.locate", location, text });
    },
    ...(editor?.popOut && { async popOut(fileId: string) {
      const view = target(fileId);
      await view.refreshing;
      if (active !== view || !view.session) throw new Error("The document is not ready.");
      await editor.popOut!(view.session.sessionId);
    } }),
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
