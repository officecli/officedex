import { createOfflineEditor } from "/sdk.mjs";
const parentOrigin = "https://workspace.officedex.local";
const sessionId = new URLSearchParams(location.search).get("session");
let documentPort;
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
    const p = pendingCalls.get(data?.id);
    if (p) data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  try {
    const { content, suite } = await call("bootstrap");
    const baseUrl = new URL("/offline-resources/", location.origin).href;
    const catalog = await (await fetch(baseUrl + "catalog.json")).json();
    const editor = await createOfflineEditor({
      suite, container: document.querySelector("#canvas"), content, mode: "readonly",
      language: "zh-CN", direction: "ltr", resources: {
        baseUrl, catalog, runtimeScripts: ["shared/react.js", "shared/react-dom.js", "shared/react-aliases.js"],
      },
      assets: { baseUrl: location.origin, resolveReadUrl: reference => `${location.origin}/host/media?${new URLSearchParams({ session: sessionId, reference, purpose: "display" })}` },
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
    await editor.start();
    document.documentElement.dataset.ready = suite;
  } catch (error) {
    document.querySelector("#canvas").textContent = error.message;
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
});
parent.postMessage({ type: "kit:connect", id: sessionId }, parentOrigin);
