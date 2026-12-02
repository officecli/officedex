import { app, BrowserWindow, session, ipcMain, MessageChannelMain } from "electron";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KitClient } from "../../packages/kit-host/src/client.mjs";
import { bindDocumentPort } from "../../packages/kit-host/src/document-port.mjs";

const shell = "https://workspace.officedex.local";
const editor = "https://editor.officedex.local";
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.OFFICEDEX_DEV_USER_DATA_DIR;
if (!path.isAbsolute(dataDir ?? "")) throw new Error("An isolated absolute userData path is required");
app.setPath("userData", dataDir);
const assets = process.env.OFFICEDEX_EDITOR_DIST;
const docs = new Map();
const mime = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".png": "image/png" };

app.whenReady().then(start).catch(error => {
  console.error(error);
  app.exit(1);
});

async function start() {
const kit = KitClient.launch(process.env.OFFICEDEX_KIT_BINARY, path.join(dataDir, "kit"));
app.on("will-quit", () => kit.close());
  await kit.ready;
  for (const file of process.argv.slice(process.argv.indexOf(fileURLToPath(import.meta.url)) + 1)) {
    if (!path.isAbsolute(file) || !/\.(docx|xlsx|pptx)$/i.test(file)) throw new Error("Expected an absolute Office document path");
    docs.set(randomUUID(), { file, opened: await kit.request("open", { path: file }) });
  }
  const catalog = JSON.parse(await readFile(path.join(assets, "resources/catalog.json")));
  const staticFiles = new Map([
    [shell + "/", path.join(here, "tabs.html")], [shell + "/tabs.mjs", path.join(here, "tabs.mjs")],
    [editor + "/index.html", path.join(here, "../editor/index.html")],
    [editor + "/mount.mjs", path.join(here, "../editor/mount.mjs")],
    [editor + "/sdk.mjs", path.join(assets, "bundle/offline-editor.js")],
  ]);
  const serve = async request => {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const file = staticFiles.get(url.origin + url.pathname);
    if (file) return new Response(await readFile(file), { headers: { "Content-Type": mime[path.extname(file)] } });
    if (url.origin !== editor) return new Response(null, { status: 403 });
    if (url.pathname === "/offline-resources/catalog.json") return Response.json(catalog);
    if (url.pathname.startsWith("/offline-resources/")) {
      const name = decodeURIComponent(url.pathname.slice("/offline-resources/".length));
      if (!Object.hasOwn(catalog.files, name) || name.split(/[\\/]/).some(s => !s || s === ".." || s === ".")) return new Response(null, { status: 404 });
      const bytes = await readFile(path.join(assets, "resources", name));
      if ("sha256-" + createHash("sha256").update(bytes).digest("base64") !== catalog.files[name]) throw new Error("resource hash mismatch");
      return new Response(bytes, { headers: { "Content-Type": mime[path.extname(name)] ?? "application/octet-stream" } });
    }
    if (url.pathname === "/host/font") {
      const r = await kit.request("font-read", { resourceId: url.searchParams.get("id") });
      return new Response(r.bytes, { headers: { "Content-Type": r.contentType } });
    }
    if (url.pathname === "/host/media") {
      const doc = docs.get(url.searchParams.get("session"));
      if (!doc) return new Response(null, { status: 404 });
      const range = request.headers.get("range");
      const r = await kit.request("open-media-read", { documentId: doc.opened.documentId, reference: url.searchParams.get("reference"), purpose: "display", ...(range && { range }) });
      return new Response(r.bytes, { status: r.offset != null ? 206 : 200, headers: { "Content-Type": r.contentType, ...(r.offset != null && { "Content-Range": `bytes ${r.offset}-${r.offset + r.length - 1}/${r.totalLength}` }) } });
    }
    return new Response(null, { status: 404 });
  };
  session.defaultSession.protocol.handle("https", request => serve(request).catch(error => {
    console.error("Resource failed", new URL(request.url).pathname, error.message);
    return new Response(null, { status: error.code === "media-range-unsatisfiable" ? 416 : 500 });
  }));
  const win = new BrowserWindow({ width: 1060, height: 760, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(here, "preload.cjs") } });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  const trusted = e => e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame && e.senderFrame.url === shell + "/";
  ipcMain.handle("tabs:list", e => trusted(e) ? Array.from(docs, ([id, doc]) => ({ id, name: path.basename(doc.file), suite: doc.opened.suite })) : []);
  ipcMain.on("tabs:connect", (e, id) => {
    if (!trusted(e) || !docs.has(id)) return;
    const { port1, port2 } = new MessageChannelMain();
    bindDocumentPort(port1, kit, docs.get(id).opened);
    e.senderFrame.postMessage("tabs:port", id, [port2]);
  });
  win.on("closed", () => app.quit());
  await win.loadURL(shell);
}
