import { app, BrowserWindow, dialog, Menu, safeStorage, session, ipcMain, MessageChannelMain } from "electron";
import { readFile, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostSupervisor } from "./host-supervisor.mjs";
import { documentPath } from "./activation.mjs";
import { connectHost } from "./host-channel.mjs";
import { OfflineService } from "../../packages/kit-host/src/offline-service.mjs";
import { ResourceCache } from "../../packages/kit-host/src/resources.mjs";
import { attachEditorPort } from "./editor-port.mjs";

const shell = "https://workspace.officedex.local";
const editor = "https://editor.officedex.local";
const here = path.dirname(fileURLToPath(import.meta.url));
app.setName("OfficeDex");
const dataDir = process.env.OFFICEDEX_DEV_USER_DATA_DIR ?? (app.isPackaged ? app.getPath("userData") : undefined);
if (!path.isAbsolute(dataDir ?? "")) throw new Error("An isolated absolute userData path is required");
app.setPath("userData", dataDir);
const assets = app.isPackaged ? path.join(process.resourcesPath, "offline-editor") : process.env.OFFICEDEX_EDITOR_DIST;
const kitBinary = app.isPackaged ? path.join(process.resourcesPath, "offline-kit",
  process.platform === "win32" ? "offline-kit-runtime.exe" : "offline-kit-runtime") : process.env.OFFICEDEX_KIT_BINARY;
const docs = new Map();
const mime = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".png": "image/png" };

const supervisor = new HostSupervisor();
let kit;
const service = new OfflineService({ binary: kitBinary, userData: dataDir,
  launch: (...args) => (kit = supervisor.launchKit(...args)) });
const pending = [];
let openInWindow;
let focusWindow;
function activate(values, cwd) {
  focusWindow?.();
  for (const value of values) {
    const file = documentPath(value, cwd);
    if (!file) continue;
    if (openInWindow) openInWindow(file);
    else pending.push(file);
  }
}
app.on("open-file", (event, file) => { event.preventDefault(); activate([file]); });
app.on("open-url", (event, url) => { event.preventDefault(); activate([url]); });
app.on("second-instance", (_event, argv, cwd) => activate(argv, cwd));
app.on("activate", () => focusWindow?.());
let exiting = false;
app.on("before-quit", event => {
  if (exiting) return;
  event.preventDefault();
  service.close().finally(() => supervisor.close()).then(() => { exiting = true; app.quit(); }).catch(error => {
    console.error("Desktop shutdown failed", error.message);
    app.exit(1);
  });
});

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start).catch(async error => {
  console.error(error);
  await supervisor.close();
  app.exit(1);
});

async function start() {
  const probe = !app.isPackaged && process.env.OFFICEDEX_DESKTOP_PROBE === "1";
  const hostEntry = !app.isPackaged && process.env.OFFICEDEX_DEV_HOST_ENTRY || path.join(here, "../host/main.mjs");
  let hostExited = false;
  const connection = probe ? undefined : await connectHost(supervisor, hostEntry, dataDir, safeStorage, () => {
    hostExited = true;
  });
  if (app.isPackaged) app.setAsDefaultProtocolClient("officedex");
  async function openFile(file) {
    file = await realpath(file);
    for (const [id, existing] of docs) if (existing.file === file) return id;
    const opened = await service.open(file);
    docs.set(opened.sessionId, { file, opened });
    return opened.sessionId;
  }
  activate(process.argv.slice(1), process.cwd());
  for (const file of pending.splice(0)) await openFile(file);
  const catalog = JSON.parse(await readFile(path.join(assets, "resources/catalog.json")));
  const resourceCache = await ResourceCache.open(path.join(assets, "resources"));
  const staticFiles = new Map([
    [shell + "/", path.join(here, "tabs.html")], [shell + "/tabs.mjs", path.join(here, "tabs.mjs")],
    [editor + "/index.html", path.join(here, "../editor/index.html")],
    [editor + "/mount.mjs", path.join(here, "../editor/mount.mjs")],
    [editor + "/print-pages.mjs", path.join(here, "../editor/print-pages.mjs")],
    [editor + "/print.css", path.join(here, "../editor/print.css")],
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
      const bytes = await resourceCache.read(name);
      return new Response(bytes, { headers: { "Content-Type": mime[path.extname(name)] ?? "application/octet-stream" } });
    }
    if (url.pathname === "/host/font") {
      return service.font(url.searchParams.get("id"));
    }
    if (url.pathname === "/host/media") {
      const doc = docs.get(url.searchParams.get("session"));
      if (!doc) return new Response(null, { status: 404 });
      const range = request.headers.get("range");
      return service.media(doc.opened.sessionId, { reference: url.searchParams.get("reference"), range });
    }
    return new Response(null, { status: 404 });
  };
  session.defaultSession.protocol.handle("https", request => serve(request).catch(error => {
    console.error("Resource failed", new URL(request.url).pathname, error.message);
    return new Response(null, { status: error.code === "media-range-unsatisfiable" ? 416 : 500 });
  }));
  const win = new BrowserWindow({ width: 1060, height: 760, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(here, "preload.cjs") } });
  focusWindow = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  const trusted = e => !win.isDestroyed() && e.sender === win.webContents &&
    e.senderFrame === win.webContents.mainFrame && e.senderFrame.url === shell + "/";
  ipcMain.on("desktop:window", (event, action) => {
    if (!trusted(event)) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "toggleFullscreen") win.setFullScreen(!win.isFullScreen());
    else if (action === "toggleMaximize") win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.handle("desktop:fullscreen", e => {
    if (!trusted(e)) throw new Error("Untrusted window request");
    return win.isFullScreen();
  });
  for (const name of ["enter-full-screen", "leave-full-screen"]) {
    win.on(name, () => {
      if (win.webContents.mainFrame.url === shell + "/") {
        win.webContents.send("desktop:fullscreen-changed", win.isFullScreen());
      }
    });
  }
  ipcMain.handle("desktop:connection", e => {
    if (!trusted(e) || !connection || hostExited) throw new Error("Host connection unavailable");
    return connection;
  });
  const ports = new Map();
  let activeId;
  ipcMain.on("tabs:activate", (event, id) => {
    if (trusted(event) && docs.has(id)) activeId = id;
  });
  function documentCommand(key) {
    if (key === "p") {
      if (win.webContents.mainFrame.url !== shell + "/") return;
      const printError = detail => dialog.showMessageBox(win, {
        type: "warning", message: "Unable to print the active document.", detail,
      });
      const matches = win.webContents.mainFrame.frames.filter(frame => {
        if (!frame.url.startsWith(editor + "/index.html?")) return false;
        const url = new URL(frame.url);
        return docs.has(activeId) && url.searchParams.get("session") === activeId && url.searchParams.get("suite") === docs.get(activeId).opened.suite;
      });
      if (matches.length === 1) {
        matches[0].executeJavaScript("import('/mount.mjs').then(editor => editor.printDocument())")
          .catch(error => printError(error.message));
      } else {
        void printError("Wait for the document to open, then try again.");
      }
      return;
    }
    const port = ports.get(activeId);
    if (!port) {
      if (!activeId && win.webContents.mainFrame.url === shell + "/") win.webContents.send("desktop:save-active");
      return;
    }
    const id = randomUUID();
    if (!probe) {
      const warn = detail => {
        if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: "warning", message: "Unable to finish saving the document.", detail });
      };
      const stop = () => {
        clearTimeout(timer);
        port.off("message", reply);
        port.off("close", stop);
      };
      const reply = ({ data }) => {
        if (data?.id !== id || data.method) return;
        stop();
        if (!data.ok) warn(data.error);
        else if (data.result?.complete === false) warn("New edits arrived during the save. Save again to include them.");
      };
      const timer = setTimeout(() => { stop(); warn("The editor did not confirm the save."); }, 30000);
      port.on("message", reply).once("close", stop);
    }
    port.postMessage({ id, method: "saveIntent" });
  }
  win.webContents.on("before-input-event", (event, input) => {
    const modifier = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const key = input.key?.toLowerCase();
    if (input.type !== "keyDown" || !modifier || input.shift || input.alt || input.isComposing ||
        !["p", "s"].includes(key)) return;
    event.preventDefault();
    if (!input.isAutoRepeat) documentCommand(key);
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [
      { label: "Open…", accelerator: "CmdOrCtrl+O", click: async () => {
        const result = await dialog.showOpenDialog(win, { properties: ["openFile", "multiSelections"],
          filters: [{ name: "Office documents", extensions: ["docx", "xlsx", "pptx"] }] });
        if (!result.canceled) activate(result.filePaths);
      } },
      { label: "Save", accelerator: "CmdOrCtrl+S", click: () => documentCommand("s") },
      { label: "Print…", accelerator: "CmdOrCtrl+P", click: () => documentCommand("p") },
      { role: "close" },
    ] },
    { role: "editMenu" }, { role: "windowMenu" },
  ]));
  ipcMain.handle("tabs:list", e => trusted(e) ? Array.from(docs, ([id, doc]) => ({ id, name: path.basename(doc.file), suite: doc.opened.suite,
    ...(process.env.OFFICEDEX_INPUT_PROBE === "1" && { probe: "input" }) })) : []);
  ipcMain.on("tabs:connect", (e, id) => {
    if (!trusted(e) || !docs.has(id)) return;
    const { port1, port2 } = new MessageChannelMain();
    ports.get(id)?.close();
    ports.set(id, port1);
    port1.on("close", () => {
      if (ports.get(id) === port1) ports.delete(id);
    });
    attachEditorPort(port1, service, docs.get(id), () => kit.request("font-catalog"), probe);
    e.senderFrame.postMessage("tabs:port", id, [port2]);
  });
  win.on("closed", () => app.quit());
  await win.loadURL(shell);
  let opening = Promise.resolve();
  openInWindow = file => {
    opening = opening.then(() => openFile(file)).then(id => {
      if (!win.isDestroyed()) win.webContents.send("tabs:opened", id);
    }).catch(error => {
      if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: "error", message: "Unable to open document", detail: error.message });
    });
  };
  for (const file of pending.splice(0)) openInWindow(file);
}
