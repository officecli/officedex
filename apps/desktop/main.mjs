import { app, autoUpdater, BrowserWindow, dialog, Menu, safeStorage, session, ipcMain, MessageChannelMain, shell as electronShell } from "electron";
import { copyFile, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostSupervisor } from "./host-supervisor.mjs";
import { documentPath } from "./activation.mjs";
import { connectHost } from "./host-channel.mjs";
import { createUpdateChannel } from "./update-channel.mjs";
import { attachOfficeCliUpdateChannel, createOfficeCliUpdater } from "./officecli-update.mjs";
import { attachNativeFileGrants } from "./native-file-grants.mjs";
import { assetFilters, createNativeAssets, imageTypes, readImageBytes } from "./native-assets.mjs";
import { attachTemplateReader } from "./template-reader.mjs";
import { attachImageEditDrafts, createImageEditDraftStore } from "./image-edit-drafts.mjs";
import { OfflineService } from "../../packages/kit-host/src/offline-service.mjs";
import { ResourceCache } from "../../packages/kit-host/src/resources.mjs";
import { publishFile } from "../../packages/kit-host/src/recovery.mjs";
import { attachEditorPort } from "./editor-port.mjs";
import { attachmentSourceGuard } from "./attachment-source.mjs";
import { isAttachmentEditId } from "../../packages/contracts/src/editor-bridge.ts";
import { commandTimeout, editorCommand, libraryPath, libraryRecord, recordId } from "./workspace-editor.mjs";

const startupTiming = process.env.OFFICEDEX_MEASURE_STARTUP === "1";
const startupClock = () => performance.timeOrigin + performance.now();
function markStartup(name, detail = {}) {
  if (startupTiming) process.stdout.write(`officedex-startup ${JSON.stringify({ name, epochMs: startupClock(), ...detail })}\n`);
}
markStartup("desktop:entry");

const shell = "https://workspace.officedex.local";
const shellPage = url => url === shell + "/" || url === shell + "/?deckDemo=1";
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
    const file = documentPath(value, cwd, true);
    if (!file) continue;
    if (openInWindow) openInWindow(file);
    else pending.push({ file, fromUrl: /^officedex:/i.test(value) });
  }
}
app.on("open-file", (event, file) => { event.preventDefault(); activate([file]); });
app.on("open-url", (event, url) => { event.preventDefault(); activate([url]); });
app.on("second-instance", (_event, argv, cwd) => activate(argv, cwd));
app.on("activate", () => focusWindow?.());
let exiting = false;
let quitting = false;
let closeOfficeCliUpdates;
app.on("before-quit", event => {
  if (exiting) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  Promise.all([service.close(), closeOfficeCliUpdates?.()]).finally(() => supervisor.close()).then(() => {
    exiting = true;
    app.quit();
  }).catch(error => {
    console.error("Desktop shutdown failed", error.message);
    app.exit(1);
  });
});

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start).catch(async error => {
  if (quitting) return;
  console.error(error);
  await supervisor.close();
  app.exit(1);
});

async function start() {
  markStartup("desktop:ready");
  const probe = !app.isPackaged && process.env.OFFICEDEX_DESKTOP_PROBE === "1";
  const legacyTabs = probe || (!app.isPackaged && process.env.OFFICEDEX_TEST_TABS === "1");
  const shellDist = path.join(here, "../shell/dist");
  const hostEntry = !app.isPackaged && process.env.OFFICEDEX_DEV_HOST_ENTRY || path.join(here, "../host/main.mjs");
  let win;
  let nativeFiles;
  function chooseFiles(multiple) {
    if (!win || win.isDestroyed()) throw new Error("Desktop file picker unavailable");
    const extensions = ["docx", "xlsx", "pptx"];
    return dialog.showOpenDialog(win, {
      properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
      filters: [legacyTabs ? { name: "Office documents", extensions } : assetFilters.get("attachments")],
    });
  }
  const ports = new Map();
  const previewWindows = new Map();
  const openingAttachments = new Map();
  const attachmentSource = attachmentSourceGuard(docs, id => ports.get(id), openingAttachments);
  const officeCliUpdater = app.isPackaged && ["darwin", "win32"].includes(process.platform) &&
    ["arm64", "x64"].includes(process.arch)
    ? createOfficeCliUpdater({ userData: dataDir, resourcesPath: process.resourcesPath }) : undefined;
  const hostLauncher = {
    launchHost(entry, bootstrap) {
      const epochMs = startupTiming ? startupClock() : undefined;
      const launched = supervisor.launchHost(entry, bootstrap, process.execPath, {
        officeCliUserData: officeCliUpdater?.hostEnv.OFFICEDEX_PACKAGED_OFFICECLI_USER_DATA,
      });
      markStartup("host:spawn", { epochMs, pid: launched.child.pid });
      if (officeCliUpdater) {
        const previous = closeOfficeCliUpdates?.();
        closeOfficeCliUpdates = attachOfficeCliUpdateChannel(launched.child, officeCliUpdater, previous);
      }
      attachmentSource.attach(launched.child);
      attachTemplateReader(launched.child, dataDir, service);
      launched.child.on("message", async message => {
        if (message?.type !== "host:open-external" || typeof message.id !== "string") return;
        let ok = false;
        try {
          if (typeof message.url === "string") {
            const parsed = new URL(message.url);
            if (parsed.protocol === "mailto:" || (parsed.protocol === "https:" && !parsed.username && !parsed.password)) {
              await electronShell.openExternal(message.url);
              ok = true;
            }
          }
        } catch {
          ok = false;
        }
        if (launched.child.connected) launched.child.send({ type: "desktop:open-external", id: message.id, ok });
      });
      nativeFiles = attachNativeFileGrants(launched.child, async () => {
        const result = await chooseFiles(false);
        return result.canceled ? null : result.filePaths[0];
      });
      return launched;
    },
  };
  let hostExited = false;
  const updates = app.isPackaged && ["darwin", "win32"].includes(process.platform) ? createUpdateChannel({
    async loadUpdater() { return (await import("electron-updater")).default.autoUpdater; },
    nativeUpdater: autoUpdater,
  }) : undefined;
  let connection;
  const hostStartup = (async () => {
    if (probe) return;
    connection = await connectHost(hostLauncher, hostEntry, dataDir, safeStorage, () => {
      hostExited = true;
    }, { currentVersion: app.isPackaged ? app.getVersion() : "dev", updates });
    if (startupTiming) {
      markStartup("host:ready");
      const requestedEpochMs = startupClock();
      const request = get(new URL("/v1/health", connection.origin), {
        headers: { authorization: `Bearer ${connection.token}` }, agent: false,
        signal: AbortSignal.timeout(5_000),
      }, response => {
        markStartup("host:health", { requestedEpochMs, status: response.statusCode });
        response.resume();
      });
      request.on("error", () => markStartup("host:health-error", { requestedEpochMs }));
    }
  })();
  // Observe failures during resource setup; startup below still awaits the original promise.
  void hostStartup.catch(() => {});
  if (app.isPackaged) app.setAsDefaultProtocolClient("officedex");
  async function openFile(file) {
    file = await realpath(file);
    for (const [id, existing] of docs) if (existing.file === file) return id;
    const opened = await service.open(file);
    docs.set(opened.sessionId, { file, opened });
    return opened.sessionId;
  }
  activate(process.argv.slice(1), process.cwd());
  if (legacyTabs) {
    await hostStartup;
    for (const { file } of pending.splice(0)) await openFile(file);
  }
  const catalog = JSON.parse(await readFile(path.join(assets, "resources/catalog.json")));
  const resourceCache = await ResourceCache.open(path.join(assets, "resources"));
  const staticFiles = new Map([
    [shell + "/", legacyTabs ? path.join(here, "tabs.html") : path.join(shellDist, "index.html")],
    [shell + "/officedex-logo.png", path.join(shellDist, "officedex-logo.png")],
    [shell + "/document-preview", path.join(here, "tabs.html")],
    [shell + "/tabs.mjs", path.join(here, "tabs.mjs")],
    [editor + "/index.html", path.join(here, "../editor/index.html")],
    [editor + "/mount.mjs", path.join(here, "../editor/mount.mjs")],
    [editor + "/frame-clock.mjs", path.join(here, "../editor/frame-clock.mjs")],
    [editor + "/embedded-frame-clock.mjs", path.join(here, "../../scripts/embedded-frame-clock.mjs")],
    [editor + "/sheet-workbook-executor.mjs", path.join(here, "../editor/sheet-workbook-executor.mjs")],
    [editor + "/print-pages.mjs", path.join(here, "../editor/print-pages.mjs")],
    [editor + "/print.css", path.join(here, "../editor/print.css")],
    [editor + "/sdk.mjs", path.join(assets, "bundle/offline-editor.js")],
  ]);
  const serve = async request => {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const file = staticFiles.get(url.origin + url.pathname);
    if (file) return new Response(await readFile(file), { headers: { "Content-Type": mime[path.extname(file)] } });
    if (url.origin === shell && !legacyTabs && /^\/(?:assets|sdk-sheet|sdk-sheet-locales|home-cases)(?:\/[\w-][\w.-]*)+$/.test(url.pathname)) {
      const resource = await realpath(path.join(shellDist, url.pathname)).catch(() => null);
      if (!resource?.startsWith(await realpath(shellDist) + path.sep)) return new Response(null, { status: 404 });
      const type = mime[path.extname(resource)] ?? ({ ".jpg": "image/jpeg", ".woff2": "font/woff2" })[path.extname(resource)];
      if (!type) return new Response(null, { status: 404 });
      return new Response(await readFile(resource), { headers: { "Content-Type": type } });
    }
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
  const chrome = process.platform === "darwin"
    ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 } }
    : process.platform === "win32"
      ? { titleBarStyle: "hidden", titleBarOverlay: { color: "#eef0f3", symbolColor: "#1f2328", height: 40 } }
      : {};
  win = new BrowserWindow({
    width: 1060,
    height: 760,
    minWidth: 720,
    minHeight: 540,
    ...chrome,
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(here, "preload.cjs") },
  });
  focusWindow = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  const trusted = e => !win.isDestroyed() && e.sender === win.webContents &&
    e.senderFrame === win.webContents.mainFrame && shellPage(e.senderFrame.url);
  attachImageEditDrafts(ipcMain, trusted, createImageEditDraftStore(dataDir));
  ipcMain.on("desktop:window", (event, action) => {
    if (!trusted(event)) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "toggleFullscreen") win.setFullScreen(!win.isFullScreen());
    else if (action === "toggleMaximize") win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.on("desktop:theme", (event, theme) => {
    if (!trusted(event) || process.platform !== "win32" || typeof win.setTitleBarOverlay !== "function") return;
    if (theme === "dark") {
      win.setTitleBarOverlay({ color: "#24272c", symbolColor: "#e6edf3", height: 40 });
    } else if (theme === "light") {
      win.setTitleBarOverlay({ color: "#eef0f3", symbolColor: "#1f2328", height: 40 });
    }
  });
  ipcMain.on("desktop:print-active", event => {
    if (!trusted(event)) return;
    documentCommand("p");
  });
  ipcMain.handle("desktop:fullscreen", e => {
    if (!trusted(e)) throw new Error("Untrusted window request");
    return win.isFullScreen();
  });
  for (const name of ["enter-full-screen", "leave-full-screen"]) {
    win.on(name, () => {
      if (shellPage(win.webContents.mainFrame.url)) {
        win.webContents.send("desktop:fullscreen-changed", win.isFullScreen());
      }
    });
  }
  ipcMain.handle("desktop:connection", async e => {
    if (!trusted(e)) throw new Error("Host connection unavailable");
    await hostStartup;
    if (!trusted(e) || !connection || hostExited) throw new Error("Host connection unavailable");
    return connection;
  });
  ipcMain.on("desktop:grant-drop", (event, file) => {
    if (!trusted(event)) {
      event.returnValue = "";
      return;
    }
    if (legacyTabs || !connection || !nativeFiles || hostExited) {
      event.returnValue = legacyTabs && typeof file === "string" && path.isAbsolute(file) ? file : "";
      return;
    }
    // sendSync waits in the renderer. Main stays free to receive the Host's acknowledgement.
    nativeFiles.grant(file).then(
      canonical => { event.returnValue = canonical; },
      () => { event.returnValue = ""; },
    );
  });
  let activeId;
  function workspaceAction(name, action) {
    ipcMain.handle("editor:" + name, (event, ...args) => {
      if (!trusted(event) || legacyTabs || !connection || hostExited) throw new Error("Workspace unavailable");
      return action(...args);
    });
  }
  const nativeAssets = createNativeAssets({
    dataDir, grant: file => nativeFiles.grant(file),
    grantTemplate: (file, fingerprint) => nativeFiles.grantTemplate(file, fingerprint),
    async choose(filter, multiple) {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
        filters: [filter],
      });
      return canceled ? null : filePaths;
    },
  });
  workspaceAction("pickAssets", nativeAssets.pick);
  workspaceAction("pickTemplateSource", nativeAssets.pickTemplateSource);
  workspaceAction("grantTemplateSource", nativeAssets.grantTemplateSource);
  workspaceAction("readImageReference", nativeAssets.readImageReference);
  workspaceAction("importImageReference", nativeAssets.importImageReference);
  workspaceAction("open", async (fileId, options) => {
    const file = await realpath(await libraryPath(connection, fileId));
    await attachmentSource.waitForRefresh(fileId, file);
    if (attachmentSource.isLocked(fileId, file)) throw new Error("Wait for the reviewed edit to finish before opening this document");
    for (const key of [fileId, file]) openingAttachments.set(key, (openingAttachments.get(key) ?? 0) + 1);
    try {
      const opened = await service.open(file);
      const toolbar = options?.toolbar === "compact" ? "compact" : "full";
      const zoom = Number.isFinite(options?.zoom) ? options.zoom : undefined;
      docs.set(opened.sessionId, { file, fileId, opened, toolbar, zoom, resolveFile: () => libraryPath(connection, fileId) });
      return { fileId, sessionId: opened.sessionId, suite: opened.suite };
    } finally {
      for (const key of [fileId, file]) {
        const remaining = openingAttachments.get(key) - 1;
        if (remaining) openingAttachments.set(key, remaining);
        else openingAttachments.delete(key);
      }
    }
  });
  workspaceAction("openDemo", async () => {
    if ([...docs.values()].some(doc => doc.demo)) throw new Error("The recording is already open");
    const directory = await mkdtemp(path.join(dataDir, "deck-demo-"));
    try {
      const file = path.join(directory, "Recording.pptx");
      await writeFile(file, await readFile(new URL("../host/assets/blank.pptx", import.meta.url)),
        { flag: "wx", mode: 0o600 });
      const opened = await service.open(file);
      docs.set(opened.sessionId, { file, opened, toolbar: "compact", demo: directory });
      return { fileId: opened.sessionId, sessionId: opened.sessionId, suite: opened.suite };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  });
  workspaceAction("openAttachmentEdit", async editId => {
    if (!isAttachmentEditId(editId)) {
      throw new Error("Invalid attachment edit");
    }
    const file = path.join(await realpath(dataDir), "v2", "attachment-edits", editId, "working.docx");
    if (await realpath(file) !== file) throw new Error("Attachment edit unavailable");
    const opened = await service.open(file);
    docs.set(opened.sessionId, { file, opened, toolbar: "compact", attachment: true });
    return { fileId: editId, sessionId: opened.sessionId, suite: opened.suite };
  });
  workspaceAction("image", async fileId => readImageBytes(await libraryPath(connection, fileId)));
  workspaceAction("listDrafts", () => service.listDrafts());
  workspaceAction("restoreDraft", id => service.restoreDraft(id));
  async function copyDestination(source) {
    const { name, ext, dir } = path.parse(source);
    if (!/^\.(?:docx|xlsx|pptx)$/i.test(ext) && !imageTypes.has(ext.toLowerCase())) throw new Error("Unsupported file type");
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: path.join(dir, `${name}-copy${ext}`),
      filters: [{ name: ext.slice(1).toUpperCase(), extensions: [ext.slice(1)] }] });
    if (canceled || !filePath) return null;
    const existing = await realpath(filePath).catch(() => null);
    if (path.extname(filePath).toLowerCase() !== ext.toLowerCase() || existing === source ||
        (existing && Array.from(docs.values()).some(doc => doc.file === existing))) {
      throw new Error("Choose another file with the original extension");
    }
    return filePath;
  }
  workspaceAction("copyFile", async fileId => {
    const source = await realpath(await libraryPath(connection, fileId));
    const filePath = await copyDestination(source);
    if (!filePath) return null;
    const temp = await mkdtemp(path.join(path.dirname(filePath), ".officedex-copy-"));
    try {
      const staged = path.join(temp, path.basename(filePath));
      await copyFile(source, staged);
      await rename(staged, filePath);
    } finally { await rm(temp, { recursive: true, force: true }); }
    return nativeFiles.grant(filePath);
  });
  workspaceAction("saveCopy", async id => {
    const doc = docs.get(id);
    const port = ports.get(id);
    if (!doc || !port) throw new Error("Document unavailable");
    const filePath = await copyDestination(await realpath(doc.file));
    if (!filePath) return null;
    if (ports.get(id) !== port) throw new Error("Document changed while choosing a destination");
    doc.copies ??= new Map();
    await publishFile(filePath, async staged => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (ports.get(id) !== port) throw new Error("Document changed while exporting");
        const copyToken = randomUUID();
        doc.copies.set(copyToken, staged);
        try {
          const result = await editorCommand(port, { method: "exportCopy", copyToken });
          if (result?.complete === true) return;
          if (result?.complete !== false) throw new Error("Editor did not confirm the copy");
        } finally { doc.copies.delete(copyToken); }
      }
      throw new Error("New edits arrived during both export attempts");
    });
    return { filePath: await nativeFiles.grant(filePath) };
  });
  workspaceAction("discard", id => service.discard(id));
  function presentation(id) {
    const doc = docs.get(id);
    if (doc?.opened.suite !== "presentation" || doc.preview) throw new Error("Choose an open presentation");
    return doc;
  }
  workspaceAction("timeline", id => libraryRecord(connection, presentation(id).fileId, "timeline"));
  workspaceAction("importTimeline", async (id, snapshot) => {
    const doc = presentation(id);
    const file = await realpath(await libraryRecord(connection, doc.fileId, `timeline/${recordId(snapshot)}/path`));
    const timelineRoot = await realpath(path.join(dataDir, "timeline"));
    if (!file.startsWith(timelineRoot + path.sep) || path.extname(file).toLowerCase() !== ".pptx") {
      throw new Error("Invalid timeline presentation");
    }
    if (doc.state?.dirty || (await service.content(id)).unsaved) throw new Error("Save the current presentation before opening history");
    const opened = await service.open(file);
    try {
      await service.importDisk(opened.sessionId);
      if (docs.get(id) !== doc) throw new Error("Presentation was closed");
      docs.set(opened.sessionId, { file, fileId: doc.fileId, preview: true, opened });
      return { sessionId: opened.sessionId, fileId: doc.fileId, suite: opened.suite };
    } catch (error) { await service.closeSession(opened.sessionId); throw error; }
  });
  async function closeDocument(id) {
    const temporary = docs.get(id)?.demo ?? docs.get(id)?.previewDirectory;
    if (!docs.delete(id)) return;
    if (activeId === id) activeId = null;
    const port = ports.get(id);
    ports.delete(id);
    port?.close();
    try { await service.closeSession(id); }
    finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
  }
  workspaceAction("close", closeDocument);
  workspaceAction("popOut", async id => {
    const source = docs.get(id);
    if (!source?.fileId || source.preview || !source.state || source.state.dirty) {
      throw new Error("Save the document before opening a preview window.");
    }
    const file = await libraryPath(connection, source.fileId);
    const directory = await mkdtemp(path.join(dataDir, "document-preview-"));
    let previewId;
    let preview;
    try {
      const snapshot = path.join(directory, path.basename(file));
      const copied = await attachmentSource.refreshWhenClean(source.fileId, file, async () => {
        await copyFile(file, snapshot);
        return true;
      });
      if (!copied) throw new Error("Save the document before opening a preview window.");
      const opened = await service.open(snapshot);
      previewId = opened.sessionId;
      docs.set(previewId, { file: snapshot, opened, preview: true, previewDirectory: directory });
      preview = new BrowserWindow({
        width: 960, height: 680, title: path.basename(file), show: false,
        webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(here, "preload.cjs") },
      });
      const contents = preview.webContents;
      previewWindows.set(contents, previewId);
      preview.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      preview.webContents.on("will-navigate", event => event.preventDefault());
      preview.on("closed", () => {
        previewWindows.delete(contents);
        void closeDocument(opened.sessionId).catch(error => console.error("Document preview cleanup failed", error.message));
      });
      await preview.loadURL(shell + "/document-preview");
      preview.show();
    } catch (error) {
      if (preview && !preview.isDestroyed()) preview.destroy();
      if (previewId) await closeDocument(previewId);
      else await rm(directory, { recursive: true, force: true });
      throw error;
    }
  });
  workspaceAction("command", async (id, command) => {
    if (command?.method === "demo.step" && docs.get(id)?.demo) {
      return editorCommand(ports.get(id), command);
    }
    if (!docs.has(id) || !["resolveSelection", "saveIntent", "undo", "redo", "setZoom", "setToolbar", "agent.exec", "review.locate"].includes(command?.method)) {
      throw new Error("Invalid document command");
    }
    const port = ports.get(id);
    const result = await editorCommand(port, command);
    // Sheet can publish its final changeset while the first save is writing.
    if (command.method === "saveIntent" && result?.complete === false &&
        activeId === id && ports.get(id) === port && docs.get(id)?.opened.suite === "sheet") {
      return editorCommand(port, command);
    }
    return result;
  });
  workspaceAction("importDisk", async (id, options) => {
    const port = ports.get(id);
    if (!port) throw new Error("Editor port is disconnected");
    const doc = docs.get(id);
    if (!doc) throw new Error("Document is unavailable");
    const reload = async () => {
      if (ports.get(id) !== port) throw new Error("Editor changed during import");
      const state = await service.importDisk(id);
      if (ports.get(id) !== port) throw new Error("Editor changed during import");
      await editorCommand(port, { method: "reload", content: state.content, nextChangeSetRevision: state.nextChangeSetRevision });
    };
    if (options?.whenClean === true) return attachmentSource.refreshWhenClean(doc.fileId, doc.file, reload);
    if (attachmentSource.isLocked(doc.fileId, doc.file)) throw new Error("Document is busy applying a reviewed edit");
    return reload();
  });
  ipcMain.handle("desktop:take-open-files", async e => {
    if (!trusted(e) || legacyTabs || !connection || !nativeFiles || hostExited) throw new Error("Native open unavailable");
    const granted = new Set();
    let unavailable = false;
    const batch = pending.splice(0);
    for (const { file, fromUrl } of batch) {
      if (fromUrl) {
        // An external URL can be launched by a browser and does not prove a native file selection.
        const { response } = await dialog.showMessageBox(win, { type: "question", message: "Open this document in OfficeDex?",
          detail: file, buttons: ["Cancel", "Open"], defaultId: 0, cancelId: 0 });
        if (response !== 1) continue;
      }
      try { granted.add(await nativeFiles.grant(file)); }
      catch { unavailable = true; }
    }
    if (unavailable && granted.size === 0) throw new Error("The selected file is no longer available");
    return [...granted];
  });
  ipcMain.on("tabs:activate", (event, id) => {
    if (trusted(event) && (id === null || docs.has(id))) activeId = id;
  });
  function documentCommand(key) {
    if (key === "s" && docs.get(activeId)?.preview) return;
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
    if (!legacyTabs) {
      if (win.webContents.mainFrame.url === shell + "/") win.webContents.send("desktop:save-active");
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
      const timer = setTimeout(() => { stop(); warn("The editor did not confirm the save."); }, commandTimeout("saveIntent"));
      port.on("message", reply).once("close", stop);
    }
    port.postMessage({ id, method: "saveIntent" });
  }
  function requestCloseTab() {
    if (win.isDestroyed()) return;
    if (shellPage(win.webContents.mainFrame.url)) {
      win.webContents.send("desktop:close-active-tab");
      return;
    }
    win.close();
  }
  win.webContents.on("before-input-event", (event, input) => {
    const modifier = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const key = input.key?.toLowerCase();
    if (input.type !== "keyDown" || !modifier || input.shift || input.alt || input.isComposing ||
        !["p", "s", "w"].includes(key)) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (key === "w") requestCloseTab();
    else documentCommand(key);
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [
      { label: "Open…", accelerator: "CmdOrCtrl+O", click: async () => {
        try {
          const result = await chooseFiles(true);
          if (!result.canceled) activate(result.filePaths);
        } catch {
          if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: "error", message: "Unable to open the file picker" });
        }
      } },
      { label: "Save", accelerator: "CmdOrCtrl+S", click: () => documentCommand("s") },
      { label: "Print…", accelerator: "CmdOrCtrl+P", click: () => documentCommand("p") },
      { label: "Close Tab", accelerator: "CmdOrCtrl+W", click: () => requestCloseTab() },
      { label: "Close Window", accelerator: "CmdOrCtrl+Shift+W", role: "close" },
    ] },
    { role: "editMenu" }, { role: "windowMenu" },
  ]));
  const previewSession = event => event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === shell + "/document-preview" ? previewWindows.get(event.sender) : undefined;
  ipcMain.handle("tabs:list", e => {
    const previewId = previewSession(e);
    return Array.from(docs).filter(([id, doc]) => previewId ? id === previewId : !doc.previewDirectory && trusted(e))
      .map(([id, doc]) => ({ id, name: path.basename(doc.file), suite: doc.opened.suite,
      ...(process.env.OFFICEDEX_INPUT_PROBE === "1" && { probe: "input" }),
      }));
  });
  ipcMain.on("tabs:connect", (e, id) => {
    const previewId = previewSession(e);
    const doc = docs.get(id);
    if (!doc || (doc.previewDirectory ? previewId !== id : !trusted(e))) return;
    const { port1, port2 } = new MessageChannelMain();
    const previous = ports.get(id);
    ports.set(id, port1);
    previous?.close();
    port1.on("close", () => {
      if (ports.get(id) !== port1) return;
      ports.delete(id);
      if (!previewId && !legacyTabs && !win.isDestroyed()) win.webContents.send("editor:event", {
        sessionId: id, type: "failure", detail: "Editor port disconnected",
      });
    });
    attachEditorPort(port1, service, doc, () => kit.request("font-catalog"), probe, message => {
      if (!previewId && !legacyTabs && ports.get(id) === port1 && !win.isDestroyed()) win.webContents.send("editor:event", message);
    });
    e.senderFrame.postMessage("tabs:port", id, [port2]);
  });
  win.on("closed", () => app.quit());
  if (startupTiming) win.webContents.once("dom-ready", () => markStartup("shell:dom-ready"));
  markStartup("shell:load-start");
  const shellLoaded = win.loadURL(shell).then(() => markStartup("shell:load-finish"));
  await Promise.all([shellLoaded, hostStartup]);
  if (!legacyTabs) return;
  let opening = Promise.resolve();
  openInWindow = file => {
    opening = opening.then(() => openFile(file)).then(id => {
      if (!win.isDestroyed()) win.webContents.send("tabs:opened", id);
    }).catch(error => {
      if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: "error", message: "Unable to open document", detail: error.message });
    });
  };
  for (const { file } of pending.splice(0)) openInWindow(file);
}
