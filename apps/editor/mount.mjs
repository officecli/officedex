const parentOrigin = "https://workspace.officedex.local";
const sessionId = new URLSearchParams(globalThis.location?.search).get("session");
let documentPort;
let activeEditor;
let activeBridge;
let printing = false;
let clearPrintView;

function mediaReadUrl(reference) {
  const prefix = `${location.origin}/host/media?`;
  if (typeof reference === "string" && reference.startsWith(prefix)) {
    const url = new URL(reference);
    if (url.searchParams.get("session") === sessionId && url.searchParams.has("reference") &&
        url.searchParams.get("purpose") === "display") return reference;
  }
  return prefix + new URLSearchParams({ session: sessionId, reference, purpose: "display" });
}

// The input probe reads the committed cell through the same public model as print.
export function readSheetCell(row, column) {
  const sheet = activeEditor.api.sheet.workbook.getActiveWorksheet();
  const cell = row === undefined ? sheet.getActiveCell() : sheet.getCell(row, column);
  return cell && { row: cell.row, column: cell.column, text: cell.getCellText() };
}

export function readSheetContent() {
  return activeEditor.api.sheet.content.getContent();
}

export async function printDocument() {
  if (printing) return;
  if (!activeEditor) throw new Error("Wait for the editor to finish opening.");
  printing = true;
  clearPrintView?.();
  let pages;
  function cleanup() {
    pages?.remove();
    document.body.classList.remove("printing-pages");
    window.removeEventListener("afterprint", cleanup);
    clearPrintView = undefined;
  }
  try {
    if (activeEditor.suite !== "document") {
      const { preparePrintPages } = await import("/print-pages.mjs");
      pages = await preparePrintPages(activeEditor);
      document.body.append(pages);
      await Promise.all(Array.from(pages.querySelectorAll("img"), image => image.decode()));
      document.body.classList.add("printing-pages");
    }
    clearPrintView = cleanup;
    window.addEventListener("afterprint", cleanup, { once: true });
    window.print();
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    printing = false;
  }
}
const pendingCalls = new Map();

export function toolbarOptions(mode, suite, catalog) {
  if (mode === "full") return undefined;
  if (mode !== "compact") throw new Error("Unknown toolbar mode");
  // rc.22 rejects toolbar at creation. Keep its live document and undo history
  // intact. Resource catalogs bind this component to its verified digest.
  if (suite === "presentation" && catalog?.files["ppt/ppt-sdk/code/sdk-66561b0e.js"] ===
      "sha256-MV9bcn61N8VgVKldelHEK2iMMr4tEtF5HNKqy8EI7H4=") {
    throw new Error("Compact toolbar unavailable in the current Presentation SDK");
  }
  return { features: { undo: { hidden: true }, redo: { hidden: true } } };
}

export class EditorAgentBridge {
  #editor;
  #send;
  #onFault;
  #release = [];
  #selectionRevision = 0;
  #dirty;
  #preparing = false;

  constructor(editor, send, onFault, dirty = false) {
    this.#editor = editor;
    this.#send = send;
    this.#onFault = onFault;
    this.#dirty = dirty;
  }

  async selection(includeText = true) {
    const editor = this.#editor;
    if (editor.suite === "document") {
      return editor.api.writer.Word.run(async context => {
        const range = context.document.getSelection();
        range.load("text");
        await context.sync();
        const text = range.text ?? "";
        return { hasSelection: Boolean(text), summary: text.slice(0, 80), ...(includeText && { text }) };
      });
    }
    if (editor.suite === "presentation") {
      return editor.api.presentation.getJsApi().PowerPoint.run(async context => {
        const slides = context.presentation.getSelectedSlides();
        const shapes = context.presentation.getSelectedShapes();
        slides.load("items/id");
        shapes.load("items/id,name");
        await context.sync();
        return { hasSelection: Boolean(slides.items.length || shapes.items.length),
          summary: shapes.items.map(s => s.name).join(", ").slice(0, 80) || slides.items.map(s => s.id).join(", ").slice(0, 80),
          slideIds: slides.items.map(s => s.id), shapeIds: shapes.items.map(s => s.id) };
      });
    }
    const sheet = editor.api.sheet.activeSheet;
    const ranges = (sheet.getSelections() ?? []).map(item => item.getRange()).filter(Boolean);
    return { hasSelection: ranges.length > 0, summary: ranges.map(r => r.address).join(", ").slice(0, 80),
      ...(includeText && { text: ranges.map(r => r.getText()).join("\n") }) };
  }

  observe() {
    const editor = this.#editor;
    this.#release.push(editor.on("selectionChange", () => {
      const revision = ++this.#selectionRevision;
      this.selection(false).then(({ summary, hasSelection }) => {
        if (revision === this.#selectionRevision) return this.#send("reportSelection", { summary, hasSelection, revision });
      }).catch(this.#onFault);
    }));
    if (editor.suite === "presentation") {
      this.#release.push(editor.api.presentation.editorInternals().on("state-change", () => this.reportState()));
    } else {
      this.#release.push(editor.on("undoRedoStateChange", () => this.reportState()));
    }
    if (editor.suite === "sheet") this.#release.push(editor.onZoomChange(() => this.reportState()));
    this.reportState();
  }

  reportState(dirty = this.#dirty) {
    this.#dirty = dirty;
    if (this.#preparing) return;
    try {
      const { canUndo, canRedo } = this.#editor.suite === "presentation"
      ? this.#editor.api.presentation.editorInternals().getDocument() : this.#editor.getUndoRedoState();
      const state = { dirty, undoable: canUndo, redoable: canRedo };
      if (this.#editor.suite === "sheet") state.zoom = this.#editor.getZoom();
      this.#send("reportState", state).catch(this.#onFault);
    } catch (error) { this.#onFault(error); }
  }

  async prepare() {
    this.#preparing = true;
    try {
      await this.#editor.prepare();
    } finally {
      this.#preparing = false;
    }
    this.reportState();
  }

  dispose() {
    this.#selectionRevision++;
    for (const unsubscribe of this.#release.splice(0)) unsubscribe();
  }

  async execute(command) {
    const editor = this.#editor;
    switch (command.method) {
      case "resolveSelection": return this.selection();
      case "undo":
      case "redo":
        if (editor.suite === "presentation") return editor.api.presentation.editorInternals()[command.method]();
        return editor[command.method]();
      case "setZoom":
        if (editor.suite !== "sheet") throw new Error("Native zoom unavailable for this suite");
        if (!Number.isFinite(command.zoom) || command.zoom <= 0) throw new Error("Invalid zoom");
        return editor.setZoom(command.zoom);
      case "agent.exec": break;
      default: throw new Error("Unknown editor command");
    }
    const { tool, args } = command;
    if (!args || typeof args !== "object") throw new Error("Invalid tool arguments");
    if (tool === "word.replaceSelection" && editor.suite === "document" && typeof args.text === "string") {
      return editor.api.writer.Word.run(async context => {
        context.document.getSelection().insertText(args.text, "Replace");
        await context.sync();
      });
    }
    if (tool === "presentation.snapshot" && editor.suite === "presentation") return editor.api.presentation.exportSnapshot();
    if (tool === "presentation.addTextBox" && editor.suite === "presentation" &&
        Number.isSafeInteger(args.slide) && args.slide >= 0 && typeof args.text === "string") {
      return editor.api.presentation.getJsApi().PowerPoint.run(async context => {
        context.presentation.slides.getItemAt(args.slide).shapes.addTextBox(args.text);
        await context.sync();
      });
    }
    if (tool === "sheet.setData" && editor.suite === "sheet" &&
        [args.row, args.column].every(n => Number.isSafeInteger(n) && n >= 0) &&
        Array.isArray(args.data) && args.data.length && args.data.every(row =>
          Array.isArray(row) && row.length > 0 && row.length === args.data[0].length)) {
      const range = editor.api.sheet.activeSheet.getRange({ type: "cells", row: args.row, column: args.column,
        rowCount: args.data.length, columnCount: args.data[0].length });
      if (!range) throw new Error("Invalid worksheet range");
      return range.setData(args.data);
    }
    throw new Error("Invalid tool or arguments for this editor");
  }
}

async function call(method, fields = {}) {
  if (!documentPort) throw new Error("Document port unavailable");
  const id = crypto.randomUUID();
  const reply = Promise.withResolvers();
  // A disk operation can consume the Kit's whole 60s request deadline.
  const timeout = method === "save" || method === "exportCopy" ? 90000 : 15000;
  const timer = setTimeout(() => reply.reject(new Error(`${method} timed out`)), timeout);
  pendingCalls.set(id, reply);
  try {
    documentPort.postMessage({ id, method, ...fields });
    return await reply.promise;
  } finally {
    clearTimeout(timer);
    pendingCalls.delete(id);
  }
}

export class EditQueue {
  #tail = Promise.resolve();
  #revision = 0;
  #send;
  #failure;

  constructor(send) { this.#send = send; }

  apply(body) {
    const seq = ++this.#revision;
    const ack = this.#tail.then(async () => {
      this.check();
      try { await this.#send("apply", { body, seq }); }
      catch (cause) {
        // A missing acknowledgement may mean Kit already applied the edit.
        this.#failure = new Error(`Reopen the document to reconcile the failed edit: ${cause.message}`, { cause });
        throw this.#failure;
      }
    });
    this.#tail = ack.catch(() => {});
    return ack;
  }

  get revision() { return this.#revision; }
  check() { if (this.#failure) throw this.#failure; }
  async drain() { await this.#tail; this.check(); }

  async bootstrap() {
    // Sheet can emit its final change after prepare() resolves.
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.#revision;
      await this.drain();
      const snapshot = await this.#send("bootstrap");
      if (revision === this.#revision) return snapshot;
    }
    throw new Error("Document changed while refreshing the editor");
  }

  async save(copyToken) {
    const revision = this.#revision;
    await this.drain();
    if (copyToken === undefined) await this.#send("save");
    else await this.#send("exportCopy", { copyToken });
    return revision === this.#revision;
  }
}

export function mediaBuffer(bytes) {
  if (ArrayBuffer.isView(bytes)) {
    if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice().buffer;
    }
    bytes = bytes.buffer;
  }
  if (bytes instanceof ArrayBuffer) return bytes;
  // Sheet can supply an ArrayBuffer from its remounted iframe.
  return ArrayBuffer.prototype.slice.call(bytes, 0);
}

export function storeMedia({ bytes, extension, kind }) {
  return call("store", { bytes: mediaBuffer(bytes), extension, kind });
}

globalThis.window?.addEventListener("message", async function connect(e) {
  if (e.origin !== parentOrigin || e.source !== parent || e.data?.type !== "kit:port" || e.data.sessionId !== sessionId || !e.ports[0]) return;
  window.removeEventListener("message", connect);
  documentPort = e.ports[0];
  let commands = Promise.resolve();
  const changes = new EditQueue(call);
  let mountEditor;
  let catalog;
  let freshSheetPage = false;
  let mode;
  let productionBridge = false;
  let toolbar = "full";
  function fault(error) {
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
  async function command(data) {
    if (!activeBridge) throw new Error("Editor is not ready");
    if (data.method === "saveIntent" || data.method === "undo" || data.method === "redo" ||
        (data.method === "agent.exec" && data.tool !== "presentation.snapshot")) {
      if (mode !== "edit") throw new Error("Document is read-only");
      changes.check();
    }
    if (data.method === "reload" || data.method === "setToolbar") {
      if (data.method === "setToolbar" && data.mode === toolbar) return;
      if (data.method === "reload" && typeof data.content !== "string") throw new Error("Missing document content");
      const nextToolbar = data.method === "setToolbar" ? data.mode : toolbar;
      toolbarOptions(nextToolbar, activeEditor.suite, catalog);
      if (mode === "edit") await activeBridge.prepare();
      let bootstrap = await changes.bootstrap();
      const revision = changes.revision;
      freshSheetPage = activeEditor.suite === "sheet";
      const previousToolbar = toolbar;
      activeBridge.dispose();
      await activeEditor.destroy();
      activeBridge = activeEditor = undefined;
      if (changes.revision !== revision) bootstrap = await changes.bootstrap();
      toolbar = nextToolbar;
      try {
        await mountEditor(data.method === "reload" ? { ...bootstrap, content: data.content,
          nextChangeSetRevision: data.nextChangeSetRevision } : bootstrap);
      } catch (error) {
        toolbar = previousToolbar;
        await mountEditor(bootstrap);
        throw error;
      }
      return;
    }
    if (data.method === "exportCopy") {
      if (typeof data.copyToken !== "string") throw new Error("Missing copy request");
      if (mode === "edit") await activeBridge.prepare();
      return { complete: await changes.save(data.copyToken) };
    }
    if (data.method === "saveIntent") {
      await activeBridge.prepare();
      const complete = await changes.save();
      activeBridge.reportState(!complete);
      return { complete };
    }
    return activeBridge.execute(data);
  }
  documentPort.onmessage = ({ data }) => {
    if (data?.method === "saveIntent") {
      document.dispatchEvent(new CustomEvent("officedex:save-intent", { detail: { id: data.id, sessionId } }));
      if (!productionBridge) return;
    }
    if (typeof data?.method === "string" && typeof data.id === "string") {
      commands = commands.then(() => command(data)).then(
        result => documentPort.postMessage({ id: data.id, ok: true, result }),
        error => documentPort.postMessage({ id: data.id, ok: false,
          error: [error.message, error.cause?.message].filter(Boolean).join(": ") }));
      return;
    }
    const p = pendingCalls.get(data?.id);
    if (p) data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  try {
    const bootstrap = await call("bootstrap");
    const { createOfflineEditor } = await import("/sdk.mjs");
    const baseUrl = new URL("/offline-resources/", location.origin).href;
    catalog = await (await fetch(baseUrl + "catalog.json")).json();
    productionBridge = bootstrap.mode === "edit" || bootstrap.mode === "readonly";
    toolbar = bootstrap.toolbar ?? "full";
    mountEditor = async ({ content, suite, nextChangeSetRevision, unsaved, mode: requestedMode, user, zoom }) => {
    const inputProbe = suite === "sheet" && e.data.inputProbe === true;
    mode = inputProbe ? "edit" : requestedMode ?? "readonly";
    let container = document.querySelector("#canvas");
    let create = createOfflineEditor;
    if (freshSheetPage && suite === "sheet") {
      const frame = document.createElement("iframe");
      frame.title = "OfficeDex Sheet";
      frame.style.cssText = "display:block;width:100%;height:100%;border:0";
      frame.src = `${location.pathname}?sheetSurface=1`;
      const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
      container.replaceChildren(frame);
      await loaded;
      container = frame.contentDocument.querySelector("#canvas");
      create = frame.contentWindow.createSheetEditor;
    }
    const editor = await create({
      suite, container, content,
      ...(toolbar === "full" ? {} : { toolbar: toolbarOptions(toolbar, suite, catalog) }),
      ...(mode === "edit" ? { mode,
        ...(suite === "sheet" ? { user: user ?? { uid: "1", name: "OfficeDex" } } : { nextChangeSetRevision }),
        attachment: { store: {
          async store({ file, extension, kind, signal }) {
            const bytes = await file.arrayBuffer();
            signal?.throwIfAborted();
            const { reference } = await storeMedia({ bytes, extension, kind });
            return { resourceRef: reference };
          },
          // Completed streams in the disposable probe have no host-side reservation.
          async cancel() {},
        } },
      } : { mode: "readonly" }),
      language: "zh-CN", direction: "ltr", resources: {
        baseUrl, catalog, runtimeScripts: ["shared/react.js", "shared/react-dom.js", "shared/react-aliases.js"],
      },
      assets: { baseUrl: location.origin, resolveReadUrl: mediaReadUrl },
      fontProvider: {
        async getSystemCatalog() {
          const { pending, schemaVersion, catalogVersion, fonts } = await call("fontCatalog");
          return { status: "available", pending, catalog: { schemaVersion, catalogVersion, fonts } };
        },
        async readResource(id, { signal } = {}) {
          const response = await fetch(`/host/font?${new URLSearchParams({ id })}`, { signal });
          if (!response.ok) throw new Error(`Font read failed (${response.status})`);
          return new Uint8Array(await response.arrayBuffer());
        },
      },
    });
    if (mode === "edit") editor.on("change", change => {
      if (inputProbe) document.dispatchEvent(new CustomEvent("officedex:probe-change", { detail: change }));
      if (productionBridge) {
        changes.apply(change.body).catch(fault);
        activeBridge?.reportState(true);
      }
    });
    try {
      await editor.start();
      if (suite === "sheet" && Number.isFinite(zoom)) await editor.setZoom(zoom);
    } catch (error) {
      await editor.destroy();
      throw error;
    }
    activeEditor = editor;
    activeBridge = new EditorAgentBridge(editor, call, fault, unsaved === true);
    if (productionBridge) activeBridge.observe();
    delete document.documentElement.dataset.error;
    document.documentElement.dataset.ready = suite;
    };
    await mountEditor(bootstrap);
  } catch (error) {
    document.querySelector("#canvas").textContent = error.message;
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
});
if (globalThis.window) {
  if (new URLSearchParams(location.search).get("sheetSurface") === "1") {
    window.createSheetEditor = async options => (await import("/sdk.mjs")).createOfflineEditor(options);
  } else {
    parent.postMessage({ type: "kit:connect", id: sessionId }, parentOrigin);
  }
}
