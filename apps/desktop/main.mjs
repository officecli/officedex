import { app, autoUpdater, BrowserWindow, dialog, Menu, Notification, safeStorage, screen, session, ipcMain, MessageChannelMain, shell as electronShell } from "electron";
import { loadWindowState, saveWindowState, themeBackground } from "./window-state.mjs";
import { workspaceTheme } from "../../packages/contracts/src/workspaceTheme.ts";
import { mkdirSync } from "node:fs";
import { copyFile, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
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
import {
  closeSessionAndDirectory,
  createLiveStageController,
  createLiveStageSessionHandlers,
  parseLiveStageSeedCommand,
  sheetQuota,
  sweepStaleScratchDirs,
} from "./live-stage-session.mjs";
import {
  attachmentEditorOpenTimeoutMs,
  isAttachmentEditId,
  isLiveStageErrorCode,
  liveStageErrorCodes,
  parseLiveStageAckCoverCommand,
  parseLiveStageCancelCommand,
  parseLiveStageClearSlideCommand,
  parseLiveStageDocApplyCommand,
  parseLiveStageDrawCommand,
  parseLiveStageResetCommand,
  parseLiveStageSheetApplyCommand,
} from "../../packages/contracts/src/editor-bridge.ts";
import { commandTimeout, createHostActionGuard, editorCommand, libraryPath, libraryRecord, recordId } from "./workspace-editor.mjs";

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
const liveStageUserData = path.join(dataDir, "live-stage-kit");
const liveStageService = new OfflineService({
  binary: kitBinary,
  userData: liveStageUserData,
  exclusive: true,
  launch: (...args) => {
    mkdirSync(liveStageUserData, { recursive: true });
    return supervisor.launchKit(...args);
  },
});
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
let closeAllDocuments;
app.on("before-quit", event => {
  if (exiting) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  Promise.resolve(closeAllDocuments?.())
    .catch(error => {
      console.error("Closing documents on quit failed", error?.message ?? error);
    })
    .then(() => Promise.all([service.close(), liveStageService.close(), closeOfficeCliUpdates?.()]))
    .finally(() => supervisor.close())
    .then(() => {
      exiting = true;
      app.quit();
    })
    .catch(error => {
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
  void sweepStaleScratchDirs(dataDir);
  const liveStageController = createLiveStageController();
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
      if (app.isPackaged) bootstrap.skillsRoot = path.join(process.resourcesPath, "skills");
      const epochMs = startupTiming ? startupClock() : undefined;
      const launched = supervisor.launchHost(entry, bootstrap, process.execPath, {
        inheritStderr: !app.isPackaged,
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
  const editorLocaleScripts = new Map();
  for (const [suite, namespace] of [["document", "writer-sdk"], ["presentation", "presentation-sdk"]]) {
    const config = catalog.suites[suite];
    for (const tag of ["de-DE", "es-ES", "fr-FR", "ja-JP"]) {
      if (!config?.locales?.["en-US"] || config.locales[tag]) continue;
      const relative = config.locales["en-US"].replace("en-US.js", `${tag}.js`);
      const name = config.root + relative;
      const dictionary = JSON.parse(await readFile(path.join(here, `../editor/locales/${suite}-${tag.slice(0, 2)}.json`), "utf8"));
      const script = `self.s18n.getS18n(${JSON.stringify(namespace)}).addLocaleResource(${JSON.stringify(tag)},${JSON.stringify(dictionary)});`;
      editorLocaleScripts.set(name, script);
      config.locales[tag] = relative;
      catalog.files[name] = "sha256-" + createHash("sha256").update(script).digest("base64");
    }
  }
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
    [editor + "/sheet-live-stage.mjs", path.join(here, "../editor/sheet-live-stage.mjs")],
    [editor + "/word-live-stage.mjs", path.join(here, "../editor/word-live-stage.mjs")],
    [editor + "/svg-slide-host.mjs", path.join(here, "../editor/svg-slide-host.mjs")],
    [editor + "/packages/contracts/src/preview-image-validator.mjs", path.join(here, "../../packages/contracts/src/preview-image-validator.mjs")],
    [editor + "/print-pages.mjs", path.join(here, "../editor/print-pages.mjs")],
    [editor + "/print.css", path.join(here, "../editor/print.css")],
    [editor + "/sdk.mjs", path.join(assets, "bundle/offline-editor.js")],
  ]);
  const svgSlideFile = app.isPackaged
    ? path.join(process.resourcesPath, "presentation", "dist-ssr", "svg-slide.js")
    : path.join(
        process.env.OFFICECLI_MOP_PRESENTATION_ROOT ||
          process.env.OFFICEDEX_P208_PRESENTATION ||
          path.join(here, "../../build/presentation"),
        "dist-ssr",
        "svg-slide.js",
      );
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
    // The staged esbuild entry imports sibling chunks relative to /svg-slide.js.
    if (url.pathname === "/svg-slide.js" || /^\/chunk-[A-Za-z0-9_-]+\.js$/.test(url.pathname)) {
      try {
        const svgSlideDir = await realpath(path.dirname(svgSlideFile));
        const moduleFile = await realpath(path.join(svgSlideDir, url.pathname.slice(1)));
        if (!moduleFile.startsWith(svgSlideDir + path.sep)) return new Response(null, { status: 404 });
        return new Response(await readFile(moduleFile), { headers: { "Content-Type": "text/javascript" } });
      } catch (error) {
        if (error?.code === "ENOENT") return new Response(null, { status: 404 });
        throw error;
      }
    }
    if (url.pathname === "/offline-resources/catalog.json") return Response.json(catalog);
    if (url.pathname.startsWith("/offline-resources/")) {
      const name = decodeURIComponent(url.pathname.slice("/offline-resources/".length));
      if (editorLocaleScripts.has(name)) return new Response(editorLocaleScripts.get(name), { headers: { "Content-Type": "text/javascript" } });
      if (!Object.hasOwn(catalog.files, name) || name.split(/[\\/]/).some(s => !s || s === ".." || s === ".")) return new Response(null, { status: 404 });
      const bytes = await resourceCache.read(name);
      return new Response(bytes, { headers: { "Content-Type": mime[path.extname(name)] ?? "application/octet-stream" } });
    }
    if (url.pathname === "/host/font") {
      const fontSession = url.searchParams.get("session");
      if (fontSession) {
        const doc = docs.get(fontSession);
        if (!doc) return new Response(null, { status: 404 });
        if (doc.liveStage) {
          return liveStageService.font(url.searchParams.get("id"), { sessionId: doc.opened.sessionId });
        }
      }
      return service.font(url.searchParams.get("id"));
    }
    if (url.pathname === "/host/media") {
      const doc = docs.get(url.searchParams.get("session"));
      if (!doc) return new Response(null, { status: 404 });
      const range = request.headers.get("range");
      const docService = doc.liveStage ? liveStageService : service;
      return docService.media(doc.opened.sessionId, { reference: url.searchParams.get("reference"), range });
    }
    return new Response(null, { status: 404 });
  };
  session.defaultSession.protocol.handle("https", request => serve(request).catch(error => {
    console.error("Resource failed", new URL(request.url).pathname, error.message);
    return new Response(null, { status: error.code === "media-range-unsatisfiable" ? 416 : 500 });
  }));
  const stateFile = path.join(dataDir, "v2", "window-state.json");
  const { bounds, maximize, theme: savedTheme } = loadWindowState(stateFile, screen.getPrimaryDisplay().workArea,
    screen.getAllDisplays().map(display => display.workArea));
  let windowTheme = workspaceTheme(savedTheme);
  const chrome = process.platform === "darwin"
    ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 13 } }
    : process.platform === "win32"
      ? {
          titleBarStyle: "hidden",
          titleBarOverlay: windowTheme === "dark"
            ? { color: "#24272c", symbolColor: "#e6edf3", height: 40 }
            : { color: "#eef0f3", symbolColor: "#1f2328", height: 40 },
        }
      : {};
  win = new BrowserWindow({
    ...bounds,
    ...chrome,
    show: false,
    backgroundColor: themeBackground(windowTheme),
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(here, "preload.cjs") },
  });
  let windowShown = false;
  const revealWindow = () => {
    if (windowShown || win.isDestroyed()) return;
    windowShown = true;
    clearTimeout(showFallback);
    if (maximize) win.maximize();
    win.show();
  };
  const showFallback = setTimeout(revealWindow, 1_500);
  showFallback.unref();
  win.once("ready-to-show", revealWindow);
  win.once("closed", () => clearTimeout(showFallback));
  win.on("close", () => {
    try { saveWindowState(stateFile, win, { theme: windowTheme }); }
    catch (error) { console.warn("Window state save failed", error.message); }
  });
  focusWindow = () => {
    if (win.isDestroyed()) return;
    if (!windowShown) revealWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.webContents.on("render-process-gone", () => {
    void liveStageController
      .closeAndDrain(teardownLiveStageSession, { retainErrorsForShutdown: true })
      .catch(error => {
        console.error("Live stage crash cleanup failed", error?.message ?? error);
      });
  });
  const trusted = e => !win.isDestroyed() && e.sender === win.webContents &&
    e.senderFrame === win.webContents.mainFrame && shellPage(e.senderFrame.url);
  attachImageEditDrafts(ipcMain, trusted, createImageEditDraftStore(dataDir));
  ipcMain.handle("desktop:prepare-update", async event => {
    if (!trusted(event)) throw new Error("Untrusted update request");
    await Promise.all([...pendingDocumentOpens]);
    for (const [id, doc] of docs) {
      if (doc.demo || doc.preview || doc.liveStage) continue;
      try {
        const port = ports.get(id);
        const result = await editorCommand(port, { method: "prepareUpdate" }, commandTimeout("saveIntent"));
        if (result?.complete !== true) throw new Error("Save incomplete");
      } catch (error) {
        throw new Error(`${path.basename(doc.file)}: ${error.message}`);
      }
    }
  });
  ipcMain.handle("desktop:notify", async (event, input) => {
    if (!trusted(event)) throw new Error("Untrusted notification request");
    if (typeof input?.title !== "string" || typeof input.body !== "string" ||
        !input.title.trim() || input.title.length > 256 || input.body.length > 4096) {
      throw new Error("Invalid notification");
    }
    if (!Notification.isSupported()) throw new Error("Desktop notifications unavailable");
    const notification = new Notification({ title: input.title, body: input.body });
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        notification.removeListener("show", shown);
        notification.removeListener("failed", failed);
        if (error) reject(error);
        else resolve();
      };
      const shown = () => finish();
      const failed = () => finish(new Error("Notification delivery unconfirmed"));
      const timer = setTimeout(failed, 15000);
      notification.once("show", shown).once("failed", failed);
      try { notification.show(); } catch (error) { finish(error); }
    });
  });
  ipcMain.on("desktop:window", (event, action) => {
    if (!trusted(event)) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "toggleFullscreen") win.setFullScreen(!win.isFullScreen());
    else if (action === "toggleMaximize") win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.on("desktop:theme", (event, preference) => {
    if (!trusted(event) || (preference !== "dark" && preference !== "light")) return;
    const theme = workspaceTheme(preference);
    const changed = theme !== windowTheme;
    windowTheme = theme;
    if (!win.isDestroyed()) {
      if (changed) {
        win.setBackgroundColor(themeBackground(theme));
        try { saveWindowState(stateFile, win, { theme: windowTheme }); }
        catch (error) { console.warn("Window state save failed", error.message); }
      }
      if (process.platform === "win32" && typeof win.setTitleBarOverlay === "function") {
        if (theme === "dark") {
          win.setTitleBarOverlay({ color: "#24272c", symbolColor: "#e6edf3", height: 40 });
        } else {
          win.setTitleBarOverlay({ color: "#eef0f3", symbolColor: "#1f2328", height: 40 });
        }
      }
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
  let desktopShuttingDown = false;
  const pendingDocumentOpens = new Set();
  const shutdownCleanupErrors = [];
  async function closeUnregisteredOnShutdown(sessionId, directory) {
    try {
      await service.closeSession(sessionId);
    } catch (error) {
      shutdownCleanupErrors.push(error);
    }
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        shutdownCleanupErrors.push(error);
      }
    }
  }
  function trackDocumentOpen(run) {
    if (desktopShuttingDown) {
      return Promise.reject(new Error("Application is shutting down"));
    }
    const task = Promise.resolve().then(run);
    const tracked = task.catch(() => {});
    pendingDocumentOpens.add(tracked);
    tracked.finally(() => pendingDocumentOpens.delete(tracked));
    return task;
  }
  const ensureHostActionReady = createHostActionGuard({
    trusted,
    legacyTabs,
    hostStartup,
    isHostReady: () => Boolean(connection) && !hostExited,
  });
  function workspaceAction(name, action, { allowWithoutHost = false } = {}) {
    ipcMain.handle("editor:" + name, async (event, ...args) => {
      await ensureHostActionReady(event, "Workspace unavailable", { allowWithoutHost });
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
  workspaceAction("pickDirectory", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    return canceled || !filePaths[0] ? null : filePaths[0];
  });
  workspaceAction("pickTemplateSource", nativeAssets.pickTemplateSource);
  workspaceAction("grantTemplateSource", nativeAssets.grantTemplateSource);
  workspaceAction("readImageReference", nativeAssets.readImageReference);
  workspaceAction("importImageReference", nativeAssets.importImageReference);
  workspaceAction("open", (fileId, options) => trackDocumentOpen(async () => {
    const file = await realpath(await libraryPath(connection, fileId));
    if (desktopShuttingDown) throw new Error("Application is shutting down");
    await attachmentSource.waitForRefresh(fileId, file);
    if (desktopShuttingDown) throw new Error("Application is shutting down");
    if (attachmentSource.isLocked(fileId, file)) throw new Error("Wait for the reviewed edit to finish before opening this document");
    for (const key of [fileId, file]) openingAttachments.set(key, (openingAttachments.get(key) ?? 0) + 1);
    try {
      const opened = await service.open(file);
      if (desktopShuttingDown) {
        await closeUnregisteredOnShutdown(opened.sessionId);
        throw new Error("Application is shutting down");
      }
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
  }));
  workspaceAction("openDemo", () => trackDocumentOpen(async () => {
    if ([...docs.values()].some(doc => doc.demo)) throw new Error("The recording is already open");
    const directory = await mkdtemp(path.join(dataDir, "deck-demo-"));
    try {
      const file = path.join(directory, "Recording.pptx");
      await writeFile(file, await readFile(new URL("../host/assets/blank.pptx", import.meta.url)),
        { flag: "wx", mode: 0o600 });
      if (desktopShuttingDown) throw new Error("Application is shutting down");
      const opened = await service.open(file);
      if (desktopShuttingDown) {
        await closeUnregisteredOnShutdown(opened.sessionId);
        throw new Error("Application is shutting down");
      }
      docs.set(opened.sessionId, { file, opened, toolbar: "compact", demo: directory });
      return { fileId: opened.sessionId, sessionId: opened.sessionId, suite: opened.suite };
    } catch (error) {
      if (!desktopShuttingDown) await rm(directory, { recursive: true, force: true });
      else await rm(directory, { recursive: true, force: true }).catch(err => { shutdownCleanupErrors.push(err); });
      throw error;
    }
  }));
  const liveStageHandlers = createLiveStageSessionHandlers({
    dataDir,
    blankPptxUrl: new URL("../host/assets/blank.pptx", import.meta.url),
    blankXlsxUrl: new URL("../host/assets/blank.xlsx", import.meta.url),
    blankDocxUrl: new URL("../host/assets/blank.docx", import.meta.url),
    service: liveStageService,
    docs,
    liveStageController,
  });
  workspaceAction("openLiveStage", async arg => {
    const rawRequestId = typeof arg === "string" ? arg : (arg && typeof arg === "object" ? arg.requestId : undefined);
    const rawSuite = arg && typeof arg === "object" && typeof arg.suite === "string" ? arg.suite : "presentation";
    const suite = rawSuite === "sheet" || rawSuite === "document" || rawSuite === "presentation" ? rawSuite : "presentation";
    const safeRequestId = typeof rawRequestId === "string" && rawRequestId.length > 0 && rawRequestId.length <= 128 ? rawRequestId : undefined;
    const opened = await liveStageController.open(
      (signal, opts) => liveStageHandlers.createSession(signal, { ...opts, suite }),
      liveStageHandlers.cleanupLateSession,
      { requestId: safeRequestId, timeoutMs: attachmentEditorOpenTimeoutMs },
    );
    return { fileId: opened.fileId, sessionId: opened.sessionId, suite: opened.suite };
  });
  workspaceAction("cancelLiveStageOpen", async requestId => {
    if (typeof requestId !== "string" || !requestId || requestId.length > 128) return;
    await liveStageController.cancelOpen(requestId, teardownLiveStageSession);
  }, { allowWithoutHost: true });
  workspaceAction("openAttachmentEdit", editId => trackDocumentOpen(async () => {
    if (!isAttachmentEditId(editId)) {
      throw new Error("Invalid attachment edit");
    }
    const file = path.join(await realpath(dataDir), "v2", "attachment-edits", editId, "working.docx");
    if (await realpath(file) !== file) throw new Error("Attachment edit unavailable");
    if (desktopShuttingDown) throw new Error("Application is shutting down");
    const opened = await service.open(file);
    if (desktopShuttingDown) {
      await closeUnregisteredOnShutdown(opened.sessionId);
      throw new Error("Application is shutting down");
    }
    docs.set(opened.sessionId, { file, opened, toolbar: "compact", attachment: true });
    return { fileId: editId, sessionId: opened.sessionId, suite: opened.suite };
  }));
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
    if (!doc || !port || doc.liveStage || doc.demo) throw new Error("Document unavailable");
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
  workspaceAction("discard", id => {
    if (docs.get(id)?.liveStage || docs.get(id)?.demo) throw new Error("Document unavailable");
    return service.discard(id);
  });
  function presentation(id) {
    const doc = docs.get(id);
    if (doc?.opened.suite !== "presentation" || doc.preview || doc.liveStage || doc.demo) throw new Error("Choose an open presentation");
    return doc;
  }
  workspaceAction("timeline", id => libraryRecord(connection, presentation(id).fileId, "timeline"));
  workspaceAction("importTimeline", (id, snapshot) => trackDocumentOpen(async () => {
    const doc = presentation(id);
    const file = await realpath(await libraryRecord(connection, doc.fileId, `timeline/${recordId(snapshot)}/path`));
    const timelineRoot = await realpath(path.join(dataDir, "timeline"));
    if (!file.startsWith(timelineRoot + path.sep) || path.extname(file).toLowerCase() !== ".pptx") {
      throw new Error("Invalid timeline presentation");
    }
    if (doc.state?.dirty || (await service.content(id)).unsaved) throw new Error("Save the current presentation before opening history");
    if (desktopShuttingDown) throw new Error("Application is shutting down");
    const opened = await service.open(file);
    try {
      if (desktopShuttingDown) throw new Error("Application is shutting down");
      await service.importDisk(opened.sessionId);
      if (desktopShuttingDown || docs.get(id) !== doc) throw new Error("Presentation was closed");
      docs.set(opened.sessionId, { file, fileId: doc.fileId, preview: true, opened });
      return { sessionId: opened.sessionId, fileId: doc.fileId, suite: opened.suite };
    } catch (error) {
      if (desktopShuttingDown) await closeUnregisteredOnShutdown(opened.sessionId);
      else await service.closeSession(opened.sessionId);
      throw error;
    }
  }));
  async function teardownLiveStageSession(id, priorDraw) {
    await liveStageHandlers.teardownActiveSession(id, {
      async beforeClose() {
        if (activeId === id) activeId = null;
        const port = ports.get(id);
        ports.delete(id);
        if (port) {
          try { port.postMessage({ id: randomUUID(), method: "stage.cancel", generation: liveStageController.generation }); } catch {}
          port.close();
        }
        if (priorDraw) {
          await Promise.race([priorDraw, new Promise(resolve => setTimeout(resolve, 250))]);
        }
      },
    });
  }
  async function closeDocument(id) {
    const doc = docs.get(id);
    if (doc?.liveStage || (id !== undefined && liveStageController.sessionId === id)) {
      await liveStageController.close(id, teardownLiveStageSession);
      return;
    }
    if (!doc) return;
    const temporary = doc.demo ?? doc.previewDirectory;
    if (!docs.delete(id)) return;
    if (activeId === id) activeId = null;
    const port = ports.get(id);
    ports.delete(id);
    port?.close();
    await closeSessionAndDirectory(service, id, temporary);
  }
  closeAllDocuments = async () => {
    desktopShuttingDown = true;
    const errors = [];
    try {
      await liveStageController.beginShutdown(teardownLiveStageSession);
    } catch (error) {
      errors.push(error);
    }
    while (pendingDocumentOpens.size > 0) {
      await Promise.allSettled([...pendingDocumentOpens]);
    }
    while (docs.size > 0) {
      const batch = [...docs.keys()];
      const results = await Promise.allSettled(batch.map(id => closeDocument(id)));
      for (const result of results) {
        if (result.status === "rejected") errors.push(result.reason);
      }
      if (pendingDocumentOpens.size > 0) {
        await Promise.allSettled([...pendingDocumentOpens]);
      }
    }
    if (shutdownCleanupErrors.length > 0) {
      errors.push(...shutdownCleanupErrors.splice(0, shutdownCleanupErrors.length));
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, errors.map(err => err?.message ?? String(err)).join("; "));
    }
  };
  workspaceAction("close", closeDocument, { allowWithoutHost: true });
  workspaceAction("popOut", id => trackDocumentOpen(async () => {
    const source = docs.get(id);
    if (!source?.fileId || source.preview || !source.state || source.state.dirty) {
      throw new Error("Save the document before opening a preview window.");
    }
    const file = await libraryPath(connection, source.fileId);
    const directory = await mkdtemp(path.join(dataDir, "document-preview-"));
    let previewId;
    let preview;
    try {
      if (desktopShuttingDown) throw new Error("Application is shutting down");
      const snapshot = path.join(directory, path.basename(file));
      const copied = await attachmentSource.refreshWhenClean(source.fileId, file, async () => {
        await copyFile(file, snapshot);
        return true;
      });
      if (!copied) throw new Error("Save the document before opening a preview window.");
      if (desktopShuttingDown) throw new Error("Application is shutting down");
      const opened = await service.open(snapshot);
      previewId = opened.sessionId;
      docs.set(previewId, { file: snapshot, opened, preview: true, previewDirectory: directory });
      if (desktopShuttingDown) throw new Error("Application is shutting down");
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
      if (previewId) {
        if (desktopShuttingDown) await closeDocument(previewId).catch(err => { shutdownCleanupErrors.push(err); });
        else await closeDocument(previewId);
      } else {
        if (desktopShuttingDown) await rm(directory, { recursive: true, force: true }).catch(err => { shutdownCleanupErrors.push(err); });
        else await rm(directory, { recursive: true, force: true });
      }
      throw error;
    }
  }));
  function serializeLiveStageError(error) {
    let code;
    if (isLiveStageErrorCode(error?.code)) {
      code = error.code;
    } else if (error?.name === "AbortError") {
      code = liveStageErrorCodes.cancelled;
    } else {
      const raw = error instanceof Error ? error.message : String(error ?? "");
      for (const candidate of Object.values(liveStageErrorCodes)) {
        if (raw.startsWith(`${candidate}:`)) {
          code = candidate;
          break;
        }
      }
      code ??= liveStageErrorCodes.sessionClosed;
    }
    const rawMessage = error instanceof Error ? error.message : String(error ?? "Live stage command failed");
    const prefix = `${code}:`;
    const message = rawMessage.startsWith(prefix) ? rawMessage.slice(prefix.length).trim() : rawMessage;
    const selectedSlide = Number.isInteger(error?.selectedSlide) && error.selectedSlide >= 1
      ? error.selectedSlide
      : undefined;
    const selectedSlideBlank = typeof error?.selectedSlideBlank === "boolean"
      ? error.selectedSlideBlank
      : undefined;
    const slideCleared = error?.slideCleared === true ? true : undefined;
    const untouched = error?.untouched === true ? true : undefined;
    const coverAckTimeout = error?.coverAckTimeout === true ? true : undefined;
    const staticPreviewFallback = error?.staticPreviewFallback === true ? true : undefined;
    const key = code === liveStageErrorCodes.quotaExceeded && typeof error?.key === "string" ? error.key : undefined;
    return {
      ok: false,
      error: {
        code,
        message: message || "Live stage command failed",
        ...(selectedSlide !== undefined ? { selectedSlide } : {}),
        ...(selectedSlideBlank !== undefined ? { selectedSlideBlank } : {}),
        ...(slideCleared ? { slideCleared: true } : {}),
        ...(untouched ? { untouched: true } : {}),
        ...(coverAckTimeout ? { coverAckTimeout: true } : {}),
        ...(key && { key }),
        ...(staticPreviewFallback || key ? { staticPreviewFallback: true } : {}),
      },
    };
  }

  const pendingLiveStageCoverAcks = new Map();
  function settleLiveStageCoverAcks(sessionId, outcome) {
    for (const [drawId, entry] of [...pendingLiveStageCoverAcks]) {
      if (entry.sessionId === sessionId) {
        pendingLiveStageCoverAcks.delete(drawId);
        entry.finish(outcome);
      }
    }
  }

  workspaceAction("command", async (id, command) => {
    const doc = docs.get(id);
    if (!doc) {
      if (command?.method === "stage.ackCover") {
        return { ok: true, result: { acked: false } };
      }
      if (
        command?.method === "stage.drawSlide" ||
        command?.method === "stage.seedPlaceholders" ||
        command?.method === "stage.cancel" ||
        command?.method === "stage.reset" ||
        command?.method === "stage.clearSlide" ||
        command?.method === "stage.applySheetRegion" ||
        command?.method === "stage.applyDocBlock" ||
        command?.method === "stage.camera" ||
        command?.method === "stage.scroll" ||
        command?.method === "stage.snapshot"
      ) {
        return { ok: false, error: { code: liveStageErrorCodes.sessionClosed, message: "Live stage session is closed" } };
      }
      throw new Error("Invalid document command");
    }
    if (doc.liveStage) {
      if (command?.method === "stage.captureCamera") {
        return editorCommand(ports.get(id), { method: "stage.captureCamera" }, 2_000);
      }
      if (command?.method === "stage.snapshot") {
        try {
          const result = await editorCommand(ports.get(id), { method: "stage.snapshot" }, 2_000);
          return { ok: true, result };
        } catch (error) { return serializeLiveStageError(error); }
      }
      const reset = parseLiveStageResetCommand(command);
      if (reset && reset.suite === doc.opened.suite) {
        try {
          const result = await liveStageController.runDraw(id, generation =>
            editorCommand(ports.get(id), { ...reset, generation }), { reset: true });
          return { ok: true, result };
        } catch (error) { return serializeLiveStageError(error); }
      }
      if (command?.method === "stage.scroll") {
        if (doc.opened.suite !== "document" || !Number.isFinite(command.deltaY)) {
          return { ok: false, error: { code: liveStageErrorCodes.slideError, message: "Invalid document scroll" } };
        }
        try {
          const result = await editorCommand(ports.get(id), {
            method: "stage.scroll", deltaY: Math.max(-2400, Math.min(2400, command.deltaY)),
          }, 2_000);
          return { ok: true, result };
        } catch (error) { return serializeLiveStageError(error); }
      }
      if (command?.method === "stage.camera") {
        const suite = doc.opened.suite;
        const sheet = command.sheet;
        const slide = command.slide;
        const validIndex = (index, min) => Number.isSafeInteger(index) && index >= min && index <= 200;
        if (!(suite === "sheet" && validIndex(sheet, 0)) &&
            !(suite === "presentation" && validIndex(slide, 1)) &&
            !(suite === "document" && (command.section === undefined || (validIndex(command.section, 0) && command.section < 40)))) {
          return { ok: false, error: { code: liveStageErrorCodes.slideError, message: "Invalid camera position" } };
        }
        try {
          const result = await editorCommand(ports.get(id), {
            method: "stage.camera", ...(suite === "sheet" && { sheet }),
            ...(suite === "document" && { section: command.section }),
            ...(suite === "presentation" && { slide }),
          }, 2_000);
          return { ok: true, result: { positioned: result === true } };
        } catch (error) { return serializeLiveStageError(error); }
      }
      if (command?.method === "stage.seedPlaceholders") {
        const seed = parseLiveStageSeedCommand(command);
        if (!seed || doc.opened.suite !== "presentation") {
          return { ok: false, error: { code: liveStageErrorCodes.slideError, message: "Invalid placeholder request", untouched: true } };
        }
        try {
          // No quota key: placeholders are scratch decoration, not streamed slides.
          const result = await liveStageController.runDraw(id, generation =>
            editorCommand(ports.get(id), { ...seed, generation }));
          return { ok: true, result };
        } catch (error) { return serializeLiveStageError(error); }
      }
      const ackCoverCmd = parseLiveStageAckCoverCommand(command);
      if (ackCoverCmd) {
        const entry = pendingLiveStageCoverAcks.get(ackCoverCmd.drawId);
        if (entry && entry.sessionId === id) {
          pendingLiveStageCoverAcks.delete(ackCoverCmd.drawId);
          entry.finish("acked");
        }
        return { ok: true, result: { acked: true } };
      }
      const cancelCmd = parseLiveStageCancelCommand(command);
      if (cancelCmd) {
        settleLiveStageCoverAcks(id, "cancelled");
        const generation = liveStageController.cancel(id);
        const port = ports.get(id);
        if (!port || generation === undefined) return { ok: true, result: { status: "destroyed" } };
        try {
          const ack = await editorCommand(port, { method: "stage.cancel", generation }, 5_000);
          if (ack?.status === "stopped") {
            return { ok: true, result: { status: "stopped", generation } };
          }
          return { ok: true, result: { status: "cancel_dispatched", generation } };
        } catch {
          return { ok: true, result: { status: ports.get(id) === port ? "cancel_dispatched" : "destroyed", generation } };
        }
      }
      const clearCmd = parseLiveStageClearSlideCommand(command);
      if (clearCmd) {
        try {
          const result = await liveStageController.runDraw(
            id,
            generation => editorCommand(ports.get(id), { ...clearCmd, generation }, 5_000),
            { remove: `slide:${clearCmd.slide}` },
          );
          return { ok: true, result };
        } catch (error) {
          return serializeLiveStageError(error);
        }
      }
      const sheetCmd = parseLiveStageSheetApplyCommand(command);
      if (sheetCmd) {
        try {
          const result = await liveStageController.runDraw(
            id,
            generation => editorCommand(ports.get(id), { ...sheetCmd, generation }),
            { ...sheetQuota(sheetCmd.region), pace: true },
          );
          return { ok: true, result };
        } catch (error) {
          return serializeLiveStageError(error);
        }
      }
      const docCmd = parseLiveStageDocApplyCommand(command);
      if (docCmd) {
        if (docCmd.op.kind === "meta" && typeof command.op?.placeholderText === "string") {
          docCmd.op = { ...docCmd.op, placeholderText: command.op.placeholderText.slice(0, 80) };
        }
        const approxBytes = Buffer.byteLength(JSON.stringify(docCmd.op));
        try {
          const result = await liveStageController.runDraw(
            id,
            generation => editorCommand(ports.get(id), { ...docCmd, generation, focus: command.focus !== false }),
            docCmd.op.kind === "reset" ? { reset: true } : {
              key: docCmd.op.kind === "block" ? `block:id:${docCmd.op.blockId}` : "block:metadata", approxBytes, pace: true,
            },
          );
          return { ok: true, result };
        } catch (error) {
          return serializeLiveStageError(error);
        }
      }
      const drawCmd = parseLiveStageDrawCommand(command);
      if (!drawCmd) {
        return {
          ok: false,
          error: { code: liveStageErrorCodes.slideError, message: "Invalid live stage command", untouched: true },
        };
      }
      const approxBytes = Buffer.byteLength(drawCmd.svg) +
        (drawCmd.assets ? Object.values(drawCmd.assets).reduce((sum, entry) => sum + entry.data.length, 0) : 0);
      try {
        const result = await liveStageController.runDraw(
          id,
          generation => editorCommand(ports.get(id), { ...drawCmd, generation }),
          { key: `slide:${drawCmd.slide}`, approxBytes, pace: true },
        );
        return { ok: true, result };
      } catch (error) {
        return serializeLiveStageError(error);
      }
    }
    if (doc.demo) {
      if (command?.method === "demo.step") return editorCommand(ports.get(id), command);
      // Recording inspection uses the same argument and access validation as
      // regular documents; no other editor tool can run in this session.
      if (doc.opened.suite === "presentation" && command?.method === "agent.exec" && command.tool === "presentation.inspect") {
        return editorCommand(ports.get(id), command);
      }
      throw new Error("Invalid recording command");
    }
    if (command?.method === "view.restoreCamera" && !doc.preview) {
      const value = command.position;
      const bounded = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
      if (value?.suite !== doc.opened.suite) throw new Error("Camera position belongs to another suite");
      const suite = value.suite;
      const position = suite === "presentation" && bounded(value.slide, 200) && value.slide > 0
        ? { suite, slide: value.slide }
        : suite === "sheet" && typeof value.sheet === "string" && value.sheet.length > 0 && value.sheet.length <= 31 &&
          bounded(value.row, 1_048_575) && bounded(value.column, 16_383) &&
          (value.topRow === undefined || bounded(value.topRow, 1_048_575)) &&
          (value.leftColumn === undefined || bounded(value.leftColumn, 16_383))
          ? { suite, sheet: value.sheet, row: value.row, column: value.column,
            topRow: value.topRow, leftColumn: value.leftColumn }
          : suite === "document" && Number.isFinite(value.scroll) && value.scroll >= 0 && value.scroll <= 1 &&
            (value.paragraph === undefined || bounded(value.paragraph, 100_000))
            ? { suite, paragraph: value.paragraph, scroll: value.scroll }
            : undefined;
      if (!position) throw new Error("Invalid camera position");
      return editorCommand(ports.get(id), { method: "view.restoreCamera", position }, 2_000);
    }
    if (!["resolveSelection", "saveIntent", "undo", "redo", "setZoom", "setToolbar", "setLanguage", "agent.exec", "review.locate"].includes(command?.method)) {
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
    if (!doc || doc.liveStage || doc.demo) throw new Error("Document is unavailable");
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
    await ensureHostActionReady(e, "Native open unavailable", { requireReady: () => Boolean(nativeFiles) });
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
  let focusShortcuts = { toggleMode: false, togglePeek: false };
  ipcMain.on("desktop:focus-shortcuts", (event, toggleMode, togglePeek) => {
    if (trusted(event) && typeof toggleMode === "boolean" && typeof togglePeek === "boolean") {
      focusShortcuts = { toggleMode, togglePeek };
    }
  });
  win.webContents.on("before-input-event", (event, input) => {
    const modifier = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const key = input.key?.toLowerCase();
    if (input.type !== "keyDown" || !modifier || input.isComposing) return;
    const fullView = input.shift && (input.code === "KeyF" || key === "f");
    if (!input.alt && (fullView || (!input.shift && key === "j"))) {
      if (!shellPage(win.webContents.mainFrame.url) ||
          !(fullView ? focusShortcuts.toggleMode : focusShortcuts.togglePeek)) return;
      event.preventDefault();
      if (!input.isAutoRepeat) win.webContents.send("desktop:focus-shortcut", fullView ? "f" : "j");
      return;
    }
    if (input.shift) return;
    if (input.alt) {
      if ((input.code === "KeyS" || key === "s") && shellPage(win.webContents.mainFrame.url)) {
        event.preventDefault();
        if (!input.isAutoRepeat) win.webContents.send("desktop:toggle-sidebar");
      }
      return;
    }
    if (!["p", "s", "w"].includes(key)) return;
    event.preventDefault();
    if (input.isAutoRepeat) return;
    if (key === "w") requestCloseTab();
    else documentCommand(key);
  });
  const menuLabels = {
    en: ["File", "Open…", "Save", "Print…", "Close Tab", "Close Window", "Edit", "Window"],
    zh: ["文件", "打开…", "保存", "打印…", "关闭标签页", "关闭窗口", "编辑", "窗口"],
    ja: ["ファイル", "開く…", "保存", "印刷…", "タブを閉じる", "ウインドウを閉じる", "編集", "ウインドウ"],
    de: ["Datei", "Öffnen…", "Speichern", "Drucken…", "Tab schließen", "Fenster schließen", "Bearbeiten", "Fenster"],
    es: ["Archivo", "Abrir…", "Guardar", "Imprimir…", "Cerrar pestaña", "Cerrar ventana", "Editar", "Ventana"],
    fr: ["Fichier", "Ouvrir…", "Enregistrer", "Imprimer…", "Fermer l’onglet", "Fermer la fenêtre", "Édition", "Fenêtre"],
  };
  let menuLanguage;
  function installMenu(language) {
    if (!Object.hasOwn(menuLabels, language) || menuLanguage === language) return;
    menuLanguage = language;
    const [file, open, save, print, closeTab, closeWindow, edit, windowLabel] = menuLabels[language];
    Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    { label: file, submenu: [
      { label: open, accelerator: "CmdOrCtrl+O", click: async () => {
        try {
          const result = await chooseFiles(true);
          if (!result.canceled) activate(result.filePaths);
        } catch {
          if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: "error", message: "Unable to open the file picker" });
        }
      } },
      { label: save, accelerator: "CmdOrCtrl+S", click: () => documentCommand("s") },
      { label: print, accelerator: "CmdOrCtrl+P", click: () => documentCommand("p") },
      { label: closeTab, accelerator: "CmdOrCtrl+W", click: () => requestCloseTab() },
      { label: closeWindow, accelerator: "CmdOrCtrl+Shift+W", role: "close" },
    ] },
    { role: "editMenu", label: edit }, { role: "windowMenu", label: windowLabel },
  ]));
  }
  installMenu("en");
  ipcMain.on("desktop:language", (event, language) => {
    if (!trusted(event) || !Object.hasOwn(menuLabels, language)) return;
    installMenu(language);
  });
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
      settleLiveStageCoverAcks(id, "closed");
      if (ports.get(id) !== port1) return;
      ports.delete(id);
      if (!previewId && !legacyTabs && !win.isDestroyed()) win.webContents.send("editor:event", {
        sessionId: id, type: "failure", detail: "Editor port disconnected",
      });
      if (doc.liveStage && liveStageController.sessionId === id) {
        void liveStageController.close(id, teardownLiveStageSession).catch(error => {
          console.error("Live stage disconnect cleanup failed", error?.message ?? error);
        });
      }
    });
    const docService = doc.liveStage ? liveStageService : service;
    const readFontCatalog = doc.liveStage
      ? () => liveStageService.fontCatalog({ sessionId: doc.opened.sessionId })
      : () => kit.request("font-catalog");
    attachEditorPort(port1, docService, doc, readFontCatalog, probe, async message => {
      if (!previewId && !legacyTabs && ports.get(id) === port1 && !win.isDestroyed()) {
        if (doc.liveStage && message.type === "stageProgress" && message.phase === "preparing") {
          const outcome = await new Promise(resolve => {
            let done = false;
            const finish = result => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              if (pendingLiveStageCoverAcks.get(message.drawId)?.finish === finish) {
                pendingLiveStageCoverAcks.delete(message.drawId);
              }
              resolve(result);
            };
            const timer = setTimeout(() => finish("timeout"), 1_000);
            pendingLiveStageCoverAcks.set(message.drawId, { sessionId: id, finish });
            win.webContents.send("editor:event", message);
          });
          if (outcome !== "acked") {
            const code = outcome === "cancelled"
              ? liveStageErrorCodes.cancelled
              : outcome === "closed"
                ? liveStageErrorCodes.sessionClosed
                : liveStageErrorCodes.slideError;
            const err = new Error(`${code}: Static cover was not acknowledged (${outcome})`);
            err.code = code;
            if (outcome === "timeout" || outcome === "cancelled") {
              err.untouched = true;
            }
            if (outcome === "timeout") {
              err.coverAckTimeout = true;
            }
            throw err;
          }
          return;
        }
        win.webContents.send("editor:event", message);
      } else if (doc.liveStage && message.type === "stageProgress" && message.phase === "preparing") {
        const err = new Error(`${liveStageErrorCodes.sessionClosed}: Live stage window unavailable for cover ack`);
        err.code = liveStageErrorCodes.sessionClosed;
        throw err;
      }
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
