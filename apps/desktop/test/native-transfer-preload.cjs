const { ipcRenderer } = require("electron");

ipcRenderer.on("test:port", (event, mode) => {
  if (location.href === "about:blank") window.postMessage(mode, "*", event.ports);
});
