import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { sendDocumentShortcut } from "./document-shortcut.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const work = await mkdtemp(path.join(tmpdir(), "officedex-interactions-"));
let app;
try {
  const files = [];
  for (const ext of ["docx", "xlsx", "pptx"]) {
    const name = `original.${ext}`;
    const file = path.join(work, name);
    await copyFile(path.join(root, "e2e/fixtures/qa26", name), file);
    files.push(file);
  }
  app = await _electron.launch({
    executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
    args: [path.join(root, "apps/desktop/main.mjs"), ...files],
    env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "1", OFFICEDEX_INPUT_PROBE: "0", OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "profile"),
      OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
  });
  const page = await app.firstWindow();
  const frames = files.map(f => page.frameLocator(`iframe[title="${path.basename(f)}"]`));
  const receipts = [];
  for (const frame of frames) {
    const html = frame.locator("html[data-ready]");
    await html.waitFor({ state: "attached" });
    receipts.push(await html.evaluate(() => {
      const session = new URLSearchParams(location.search).get("session");
      window.saveReceipts = [];
      document.addEventListener("officedex:save-intent", e => window.saveReceipts.push(e.detail.sessionId));
      return session;
    }));
  }
  for (let i = 0; i < files.length; i++) {
    await page.getByRole("tab", { name: path.basename(files[i]) }).click();
    await sendDocumentShortcut(app, page, frames[i], "S");
    const target = page.frames().find(f => new URL(f.url()).searchParams.get("session") === receipts[i]);
    await target.waitForFunction(() => window.saveReceipts.length > 0, null, { timeout: 3000 });
    for (let j = 0; j < frames.length; j++) {
      assert.deepEqual(await frames[j].locator("html").evaluate(() => window.saveReceipts), j <= i ? [receipts[j]] : []);
    }
  }
  console.log("Save intents reached each selected document exactly once");
  for (const kind of ["hover-peek", "modal", "dex"]) {
    await page.evaluate(kind => {
      const box = document.createElement(kind === "modal" ? "dialog" : "aside");
      box.id = "probe-overlay";
      box.style.cssText = "position:fixed;top:90px;left:45px;margin:0;width:180px;height:80px;background:white;z-index:5";
      if (kind === "hover-peek") box.setAttribute("popover", "manual");
      const button = document.createElement("button");
      button.textContent = kind;
      button.onclick = () => box.dataset.clicked = "yes";
      box.append(button);
      document.body.append(box);
      if (kind === "modal") box.showModal();
      if (kind === "hover-peek") box.showPopover();
    }, kind);
    const box = page.locator("#probe-overlay");
    assert.ok(await box.evaluate(el => {
      const r = el.getBoundingClientRect();
      return [r.left + 1, r.right - 1].every(x => [r.top + 1, r.bottom - 1].every(y =>
        el.contains(document.elementFromPoint(x, y))));
    }));
    await box.getByRole("button").click({ timeout: 3000 });
    assert.equal(await box.getAttribute("data-clicked"), "yes");
    await box.evaluate(el => el.remove());
    console.log(`${kind}: four corners and button received hit tests`);
  }
} finally {
  await app?.close();
  await rm(work, { recursive: true, force: true });
}
