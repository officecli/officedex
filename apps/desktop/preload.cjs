const { ipcRenderer, contextBridge } = require("electron");
if (process.isMainFrame) {
  const origin = "https://workspace.officedex.local";
  ipcRenderer.on("tabs:port", (event, id) => window.postMessage({ type: "host:port", id }, origin, event.ports));
  contextBridge.exposeInMainWorld("documents", {
    connection: () => ipcRenderer.invoke("desktop:connection"),
    onOpened: callback => { ipcRenderer.on("tabs:opened", (_event, id) => callback(id)); },
    list: () => ipcRenderer.invoke("tabs:list"),
    connect: id => ipcRenderer.send("tabs:connect", id),
    activate: id => ipcRenderer.send("tabs:activate", id),
  });
}
