import { createOfflineEditor } from "/sdk.mjs";
const parentOrigin = "https://workspace.officedex.local";
const sessionId = new URLSearchParams(location.search).get("session");
let documentPort;
let activeEditor;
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

async function call(method, fields = {}) {
  if (!documentPort) throw new Error("Document port unavailable");
  const id = crypto.randomUUID();
  const reply = Promise.withResolvers();
  const timer = setTimeout(() => reply.reject(new Error(`${method} timed out`)), 15000);
  pendingCalls.set(id, reply);
  try {
    documentPort.postMessage({ id, method, ...fields });
    return await reply.promise;
  } finally {
    clearTimeout(timer);
    pendingCalls.delete(id);
  }
}

export function storeMedia({ bytes, extension, kind }) {
  if (ArrayBuffer.isView(bytes)) {
    bytes = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  if (!(bytes instanceof ArrayBuffer)) throw new TypeError("Expected binary media");
  return call("store", { bytes, extension, kind });
}

window.addEventListener("message", async function connect(e) {
  if (e.origin !== parentOrigin || e.source !== parent || e.data?.type !== "kit:port" || e.data.sessionId !== sessionId || !e.ports[0]) return;
  window.removeEventListener("message", connect);
  documentPort = e.ports[0];
  documentPort.onmessage = ({ data }) => {
    if (data?.method === "saveIntent") {
      document.dispatchEvent(new CustomEvent("officedex:save-intent", { detail: { id: data.id, sessionId } }));
      return;
    }
    const p = pendingCalls.get(data?.id);
    if (p) data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  try {
    const { content, suite } = await call("bootstrap");
    const baseUrl = new URL("/offline-resources/", location.origin).href;
    const catalog = await (await fetch(baseUrl + "catalog.json")).json();
    const inputProbe = suite === "sheet" && e.data.inputProbe === true;
    const editor = await createOfflineEditor({
      suite, container: document.querySelector("#canvas"), content,
      ...(inputProbe ? { mode: "edit", user: { uid: "1", name: "OfficeDex QA" },
        attachment: { store: {
          async store({ file, extension, kind, signal }) {
            const bytes = await file.arrayBuffer();
            signal.throwIfAborted();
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
    if (inputProbe) editor.on("change", change => document.dispatchEvent(new CustomEvent("officedex:probe-change", { detail: change })));
    await editor.start();
    activeEditor = editor;
    document.documentElement.dataset.ready = suite;
  } catch (error) {
    document.querySelector("#canvas").textContent = error.message;
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
});
parent.postMessage({ type: "kit:connect", id: sessionId }, parentOrigin);
