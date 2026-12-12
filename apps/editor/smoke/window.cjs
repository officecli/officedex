const { app, BrowserWindow } = require("electron");
const path = require("node:path");

const data = process.env.OFFICEDEX_DEV_USER_DATA_DIR;
if (!path.isAbsolute(data ?? "")) throw new Error("An isolated user data directory is required");
app.setPath("userData", data);
let window;
app.whenReady().then(() => {
  window = new BrowserWindow({ show: false, width: 1280, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  return window.loadURL("about:blank");
}).catch(error => { console.error(error); app.exit(1); });
