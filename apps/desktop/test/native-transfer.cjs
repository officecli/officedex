const { app, BrowserWindow, MessageChannelMain } = require("electron");
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

app.setPath("userData", mkdtempSync(path.join(tmpdir(), "officedex-v2-native-port-")));
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, "native-transfer-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await window.loadURL("about:blank");
    const received = [];
    const cases = [65536, 1024 * 1024].flatMap(length =>
      ["clone-control", "transfer"].map(mode => ({ mode, length })));
    for (const { mode, length } of cases) {
      const { port1, port2 } = new MessageChannelMain();
      try {
        // Send diagnostics on a separate message so loss of the binary
        // envelope cannot also erase the sender's detachment measurement.
        const observe = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${mode} delivery timed out`)), 10000);
          let binaryMessages = 0;
          let bytes;
          port1.on("message", ({ data }) => {
            if (data?.method === "sent") {
              clearTimeout(timer);
              resolve({ mode, length, binaryMessages, bytes, senderLength: data.length });
              return;
            }
            binaryMessages++;
            if (data?.method === "store" && data.bytes instanceof ArrayBuffer) {
              bytes = new Uint8Array(data.bytes);
            }
          });
          port1.start();
        });
        await window.webContents.executeJavaScript(`
          window.addEventListener("message", ({ data, ports: [port] }) => {
            const buffer = Uint8Array.from({length: data.length}, (_, i) => i % 251).buffer;
            port.postMessage({method: "store", bytes: buffer}, data.mode === "transfer" ? [buffer] : []);
            port.postMessage({method: "sent", length: buffer.byteLength});
            port.close();
          }, {once: true});
        `);
        window.webContents.mainFrame.postMessage("test:port", { mode, length }, [port2]);
        received.push(await observe);
      } finally {
        port1.close();
      }
    }
    const results = received.map(({mode, length, bytes, binaryMessages, senderLength}) => ({
      electron: process.versions.electron, mode, length, binaryMessages, senderLength,
      receivedLength: bytes?.length ?? null,
      bytesMatch: bytes?.length === length && bytes.every((value, i) => value === i % 251),
    }));
    for (const result of results) console.log(JSON.stringify(result));
    for (const result of results) {
      assert.equal(result.binaryMessages, 1);
      assert.equal(result.senderLength, result.mode === "transfer" ? 0 : result.length);
      assert.ok(result.bytesMatch, `${result.mode}: ${result.length} bytes did not match`);
    }
  } finally {
    window.destroy();
  }
}).then(() => app.exit(0), error => {
  console.error(error.message);
  app.exit(1);
});
