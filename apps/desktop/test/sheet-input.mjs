import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const work = await mkdtemp(path.join(tmpdir(), "officedex-sheet-input-"));
let app;
let guard, restored;
try {
  const file = path.join(work, "input.xlsx");
  await copyFile(path.join(root, "e2e/fixtures/qa26/original.xlsx"), file);
  app = await _electron.launch({
    executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
    args: [path.join(root, "apps/desktop/main.mjs"), file],
    env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "1", OFFICEDEX_INPUT_PROBE: "1", OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "profile"),
      OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
  });
  const page = await app.firstWindow();
  page.on("pageerror", error => console.error(error.stack?.slice(0, 1200) ?? error.message));
  page.on("requestfailed", req => console.error("Resource failed", new URL(req.url()).pathname));
  const frameElement = page.locator('iframe[title="input.xlsx"]');
  await frameElement.contentFrame().locator("html[data-ready],html[data-error]").waitFor({ state: "attached" });
  const frame = page.frames().find(f => new URL(f.url()).searchParams.get("suite") === "sheet");
  const state = frame.locator("html[data-ready], html[data-error]");
  await state.waitFor({ state: "attached" });
  assert.equal(await state.getAttribute("data-ready"), "sheet", await state.getAttribute("data-error") ?? "");
  await app.evaluate(({ app, BrowserWindow }) => {
    app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
  await frame.evaluate(() => {
    window.compositionLog = [];
    for (const type of ["compositionstart", "compositionupdate", "compositionend"]) {
      document.addEventListener(type, e => window.compositionLog.push([e.type, e.data, e.isTrusted]), true);
    }
  });
  const pid = app.process().pid;
  if (!process.argv.includes("--clipboard-only")) await checkIme();
  async function checkIme() {
  await frame.locator("canvas").dblclick({ position: { x: 360, y: 200 }, timeout: 3000 });
  const cell = await frame.evaluate(async () => (await import("/mount.mjs")).readSheetCell());
  assert.equal(cell.text, "");
  const keys = `tell application "System Events"
    if (unix id of (first application process whose frontmost is true)) is not ${pid} then error "Test window lost focus"
    key code 45
    key code 34
    key code 4
    key code 0
    key code 31
    delay 0.35
    key code 49
    delay 0.2
    key code 36
  end tell`;
  execFileSync("/usr/bin/osascript", ["-e", keys], { timeout: 5000 });
  const events = await frame.evaluate(() => window.compositionLog);
  await frame.waitForFunction(async ({ row, column }) =>
    (await import("/mount.mjs")).readSheetCell(row, column).text.length > 0, cell, { timeout: 5000 });
  const after = await frame.evaluate(async ({ row, column }) =>
    (await import("/mount.mjs")).readSheetCell(row, column), cell);
  console.log(JSON.stringify({ events, cell: after }));
  assert.ok(events.some(([type, , trusted]) => type === "compositionstart" && trusted));
  assert.ok(events.some(([type, , trusted]) => type === "compositionupdate" && trusted));
  assert.ok(events.some(([type, text]) => type === "compositionend" && text === after.text));
  assert.match(after.text, /^\p{Script=Han}+$/u);
  }
  if (!process.argv.includes("--ime-only")) await checkClipboard();
  async function checkClipboard() {
  const marker = "OfficeDex-P0-" + crypto.randomUUID();
  guard = spawn("/usr/bin/swift", [path.join(root, "apps/desktop/test/pasteboard-guard.swift"), marker],
    { stdio: ["pipe", "pipe", "inherit"] });
  restored = once(guard, "exit");
  const lines = createInterface({ input: guard.stdout });
  const ready = await Promise.race([once(lines, "line"), restored]);
  assert.equal(ready[0], "ready", "could not preserve the clipboard");
  const command = code => execFileSync("/usr/bin/osascript", ["-e", `tell application "System Events"
    if (unix id of (first application process whose frontmost is true)) is not ${pid} then error "Test window lost focus"
    key code ${code} using command down
  end tell`], { timeout: 5000 });
  const readCell = async address => frame.evaluate(async ({ row, column }) =>
    (await import("/mount.mjs")).readSheetCell(row, column), address);
  const point = { x: 480, y: 270 };
  await frame.locator("canvas").click({ position: point });
  const target = await frame.evaluate(async () => (await import("/mount.mjs")).readSheetCell());
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), marker);
  command(9);
  await frame.waitForFunction(async ({ row, column, marker }) =>
    (await import("/mount.mjs")).readSheetCell(row, column).text === marker, { ...target, marker }, { timeout: 5000 });
  assert.equal((await readCell(target)).text, marker);
  const formula = frame.locator("[contenteditable=true]:visible").filter({ hasText: marker }).first();
  await formula.click();
  await formula.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  assert.equal(await frame.evaluate(() => getSelection()?.toString()), marker, "expected the pasted cell text to be selected");
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text + "-sentinel"), marker);
  command(8);
  let copied = false;
  for (let i = 0; i < 50 && !copied; ++i) {
    copied = await app.evaluate(async ({ clipboard }, text) => (await clipboard.readText()).trim() === text, marker);
    if (!copied) await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.ok(copied, "copy did not publish the cell text");
  console.log("System paste and copy matched the committed Sheet cell.");
  const color = "#" + marker.slice(-6);
  const { x, y } = await page.evaluate(async ({ color, marker }) => {
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 48, 32);
    const image = new Image();
    image.id = "probe-clipboard-source";
    image.style.cssText = "position:fixed;left:8px;top:3px;z-index:99";
    image.alt = marker;
    image.src = canvas.toDataURL() + "#" + marker;
    await image.decode();
    document.body.append(image);
    const r = image.getBoundingClientRect();
    return { x: r.x + 5, y: r.y + 5 };
  }, { color, marker });
  await app.evaluate(({ BrowserWindow }, { x, y }) =>
    BrowserWindow.getAllWindows()[0].webContents.copyImageAt(x, y), { x, y });
  await page.locator("#probe-clipboard-source").evaluate(el => el.remove());
  await frame.locator("canvas").click({ position: { x: 580, y: 320 } });
  const receipts = [];
  let failure;
  page.on("response", res => {
    const url = new URL(res.url());
    if (url.pathname === "/host/media" && res.ok()) receipts.push(url.href);
    if (url.pathname === "/host/media" && !res.ok()) failure ??= [res.status(), url.searchParams.get("reference")?.slice(0, 90)];
  });
  command(9);
  for (let i = 0; !receipts.length && !failure && i < 80; ++i) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(receipts.length, `Sheet did not display a pasted Kit media reference: ${JSON.stringify(failure)}`);
  const result = await frame.evaluate(async url => {
    const snapshot = JSON.stringify(await (await import("/mount.mjs")).readSheetContent());
    const ref = new URL(url).searchParams.get("reference");
    const image = await createImageBitmap(await (await fetch(url)).blob());
    const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
    ctx.drawImage(image, 0, 0);
    return { inModel: snapshot.includes(ref), width: image.width, height: image.height,
      rgb: Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3) };
  }, receipts[0]);
  assert.deepEqual(result, { inModel: true, width: 48, height: 32, rgb: color.slice(1).match(/../g).map(s => parseInt(s, 16)) });
  console.log("System image copy and paste matched the Sheet model and Kit pixels.");
  }
} finally {
  try {
    if (guard) {
      guard.stdin.end();
      const [code] = await restored;
      assert.equal(code, 0, `pasteboard guard failed (${code === 3 || code === 4 ? "snapshot" : "restore"})`);
    }
  } finally {
    await app?.close();
    await rm(work, { recursive: true, force: true });
  }
}
