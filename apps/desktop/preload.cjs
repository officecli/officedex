const { ipcRenderer, contextBridge, webUtils } = require("electron");
const origin = "https://workspace.officedex.local";
if (process.isMainFrame && location.origin === origin) {
  function subscribe(channel, callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.off(channel, listener); };
  }
  ipcRenderer.on("tabs:port", (event, id) => window.postMessage({ type: "host:port", id }, origin, event.ports));
  const tabs = {
    onOpened: listener => subscribe("tabs:opened", listener),
    list: () => ipcRenderer.invoke("tabs:list"),
    connect: id => ipcRenderer.send("tabs:connect", id),
    activate: id => ipcRenderer.send("tabs:activate", id),
  };
  contextBridge.exposeInMainWorld("documents", location.pathname === "/document-preview" ? tabs : {
    connection: () => ipcRenderer.invoke("desktop:connection"),
    prepareUpdate: () => ipcRenderer.invoke("desktop:prepare-update"),
    notify: input => ipcRenderer.invoke("desktop:notify", input),
    readImageEditDraft: key => ipcRenderer.sendSync("desktop:image-edit-draft", "read", key),
    writeImageEditDraft: (key, raw) => ipcRenderer.sendSync("desktop:image-edit-draft", "write", key, raw),
    takeOpenFiles: () => ipcRenderer.invoke("desktop:take-open-files"),
    pickAssets: kind => ipcRenderer.invoke("editor:pickAssets", kind),
    pickDirectory: () => ipcRenderer.invoke("editor:pickDirectory"),
    pickTemplateSource: () => ipcRenderer.invoke("editor:pickTemplateSource"),
    grantTemplateSource: selectionId => ipcRenderer.invoke("editor:grantTemplateSource", selectionId),
    readImageReference: path => ipcRenderer.invoke("editor:readImageReference", path),
    importImageReference: (bytes, extension) => ipcRenderer.invoke("editor:importImageReference", bytes, extension),
    readImage: id => ipcRenderer.invoke("editor:image", id),
    copyFile: id => ipcRenderer.invoke("editor:copyFile", id),
    listDrafts: () => ipcRenderer.invoke("editor:listDrafts"),
    restoreDraft: id => ipcRenderer.invoke("editor:restoreDraft", id),
    editor: {
      openDemo: () => ipcRenderer.invoke("editor:openDemo"),
      openLiveStage: requestId => ipcRenderer.invoke("editor:openLiveStage", requestId),
      cancelLiveStageOpen: requestId => ipcRenderer.invoke("editor:cancelLiveStageOpen", requestId),
      openAttachmentEdit: id => ipcRenderer.invoke("editor:openAttachmentEdit", id),
      open: (id, options) => ipcRenderer.invoke("editor:open", id, options),
      popOut: id => ipcRenderer.invoke("editor:popOut", id),
      close: id => ipcRenderer.invoke("editor:close", id),
      discard: id => ipcRenderer.invoke("editor:discard", id),
      saveCopy: id => ipcRenderer.invoke("editor:saveCopy", id),
      command: (id, command) => ipcRenderer.invoke("editor:command", id, command),
      importDisk: (id, options) => ipcRenderer.invoke("editor:importDisk", id, options),
      timeline: id => ipcRenderer.invoke("editor:timeline", id),
      importTimeline: (id, snapshot) => ipcRenderer.invoke("editor:importTimeline", id, snapshot),
      onEvent: callback => subscribe("editor:event", callback),
    },
    window: {
      close: () => ipcRenderer.send("desktop:window", "close"),
      minimize: () => ipcRenderer.send("desktop:window", "minimize"),
      toggleFullscreen: () => ipcRenderer.send("desktop:window", "toggleFullscreen"),
      toggleMaximize: () => ipcRenderer.send("desktop:window", "toggleMaximize"),
      fullscreen: () => ipcRenderer.invoke("desktop:fullscreen"),
      onFullscreenChange: listener => subscribe("desktop:fullscreen-changed", listener),
      onSaveRequested: listener => subscribe("desktop:save-active", listener),
      onFocusShortcut: listener => subscribe("desktop:focus-shortcut", listener),
      setFocusShortcuts: (toggleMode, togglePeek) => ipcRenderer.send("desktop:focus-shortcuts", toggleMode, togglePeek),
      onToggleSidebarRequested: listener => subscribe("desktop:toggle-sidebar", listener),
      onCloseTabRequested: listener => subscribe("desktop:close-active-tab", listener),
      setTheme: theme => ipcRenderer.send("desktop:theme", theme),
      setLanguage: language => ipcRenderer.send("desktop:language", language),
      printActive: () => ipcRenderer.send("desktop:print-active"),
    },
    droppedPath: file => {
      try {
        const path = webUtils.getPathForFile(file);
        return path ? ipcRenderer.sendSync("desktop:grant-drop", path) : "";
      } catch { return ""; }
    },
    ...tabs,
  });
}
