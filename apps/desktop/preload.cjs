const { ipcRenderer, contextBridge, webUtils } = require("electron");
const origin = "https://workspace.officedex.local";
if (process.isMainFrame && location.origin === origin) {
  function subscribe(channel, callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.off(channel, listener); };
  }
  ipcRenderer.on("tabs:port", (event, id) => window.postMessage({ type: "host:port", id }, origin, event.ports));
  contextBridge.exposeInMainWorld("documents", {
    connection: () => ipcRenderer.invoke("desktop:connection"),
    window: {
      close: () => ipcRenderer.send("desktop:window", "close"),
      minimize: () => ipcRenderer.send("desktop:window", "minimize"),
      toggleFullscreen: () => ipcRenderer.send("desktop:window", "toggleFullscreen"),
      toggleMaximize: () => ipcRenderer.send("desktop:window", "toggleMaximize"),
      fullscreen: () => ipcRenderer.invoke("desktop:fullscreen"),
      onFullscreenChange: listener => subscribe("desktop:fullscreen-changed", listener),
      onSaveRequested: listener => subscribe("desktop:save-active", listener),
    },
    droppedPath: file => webUtils.getPathForFile(file),
    onOpened: listener => subscribe("tabs:opened", listener),
    list: () => ipcRenderer.invoke("tabs:list"),
    connect: id => ipcRenderer.send("tabs:connect", id),
    activate: id => ipcRenderer.send("tabs:activate", id),
  });
}
