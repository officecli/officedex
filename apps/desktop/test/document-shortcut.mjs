import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export async function sendDocumentShortcut(app, page, frame, key, { system = true } = {}) {
  await app.evaluate(({ app, BrowserWindow }) => {
    app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
  await frame.locator("body").click({ position: { x: 8, y: 8 } });
  assert.equal(await page.evaluate(() => document.activeElement?.title),
    await frame.owner().getAttribute("title"));
  if (process.platform === "darwin" && system) {
    const code = { S: 1, P: 35 }[key];
    assert.ok(code);
    execFileSync("/usr/bin/osascript", ["-e", `tell application "System Events"
      if (unix id of (first application process whose frontmost is true)) is not ${app.process().pid} then error "Test window lost focus"
      key code ${code} using command down
    end tell`], { timeout: 5000 });
    return;
  }
  await app.evaluate(({ BrowserWindow }, { keyCode, modifier }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers: [modifier] });
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers: [modifier] });
  }, { keyCode: key, modifier: process.platform === "darwin" ? "meta" : "control" });
}
