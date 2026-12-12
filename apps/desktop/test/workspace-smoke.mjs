import assert from "node:assert/strict";
import { mkdir, mkdtemp, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { expect } from "@playwright/test";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { _electron } from "playwright";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-workspace-"));
const assets = ["docx", "xlsx", "pptx", "png"];
let app;
try {
  for (const ext of assets) await copyFile(path.join(root, ext === "png" ? "apps/shell/dist/officedex-logo.png" :
    `e2e/fixtures/qa26/original.${ext}`), path.join(work, `sample.${ext}`));
  const history = path.join(work, "data", "timeline");
  await copyFile(path.join(work, "sample.pptx"), path.join(work, "chat.pptx"));
  await mkdir(history, { recursive: true });
  const snapshot = unzipSync(await readFile(path.join(work, "sample.pptx")));
  const slide = "ppt/slides/slide1.xml";
  snapshot[slide] = strToU8(strFromU8(snapshot[slide]).replace("After shortcut", "First draft marker"));
  await writeFile(path.join(history, "draft.pptx"), zipSync(snapshot));
  app = await _electron.launch({ executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
    args: [path.join(root, "apps/desktop/main.mjs"), path.join(work, "sample.docx")],
    env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "0", OFFICEDEX_TEST_TABS: "0",
      OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "apps/desktop/test/fixtures/workspace-host.cjs"),
      OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") } });
  const page = await app.firstWindow();
  let writerId;
  const shellErrors = [];
  page.on("request", request => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname.startsWith("/v1/files/")) {
      const failure = request.postDataJSON()?.failure;
      if (failure) console.error("Library failure", failure);
    }
  });
  page.on("pageerror", error => shellErrors.push(error.message));
  await page.waitForURL("https://workspace.officedex.local/");
  await page.locator("#shell-root").waitFor({ state: "attached" });
  for (const [i, ext] of assets.entries()) {
    const title = `sample.${ext}`;
    if (i) await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), path.join(work, title));
    if (ext === "png") {
      await page.waitForFunction(name => Array.from(document.images).some(img => img.alt === name && img.naturalWidth && !img.hidden), title);
      await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }); });
      assert.equal(await page.evaluate(id => window.documents.copyFile(id), title), null);
      const destination = path.join(work, "image-copy.png");
      await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ filePath, canceled: false }); }, destination);
      assert.equal(await page.evaluate(id => window.documents.copyFile(id), title), destination);
      assert.deepEqual(await readFile(destination), await readFile(path.join(work, title)));
    } else {
      const frame = page.frameLocator(`iframe[title="${title}"]`);
      await frame.locator(`html[data-ready="${["document", "sheet", "presentation"][i]}"]`).waitFor({ state: "attached", timeout: 30000 });
      assert.equal(await frame.locator("html").evaluate(() => typeof window.documents), "undefined");
      const marker = `P109-save-${ext}`;
      const tool = [
        { tool: "word.replaceSelection", args: { text: marker } },
        { tool: "sheet.setData", args: { row: 0, column: 0, data: [[{ value: marker }]] } },
        { tool: "presentation.addTextBox", args: { slide: 0, text: marker } },
      ][i];
      const sessionId = await frame.locator("html").evaluate(() => new URLSearchParams(location.search).get("session"));
      if (!i) writerId = sessionId;
      const sourceBytes = await readFile(path.join(work, title));
      await page.evaluate(({ sessionId, tool }) => window.documents.editor.command(sessionId, {
        method: "agent.exec", callId: crypto.randomUUID(), ...tool,
      }), { sessionId, tool });
      await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }); });
      assert.equal(await page.evaluate(id => window.documents.editor.saveCopy(id), sessionId), null);
      assert.deepEqual(await readFile(path.join(work, title)), sourceBytes);
      const copyPath = path.join(work, `edited-copy.${ext}`);
      await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ filePath, canceled: false }); }, copyPath);
      const copy = await page.evaluate(id => window.documents.editor.saveCopy(id), sessionId);
      assert.equal(copy.filePath, copyPath);
      assert.deepEqual(await readFile(path.join(work, title)), sourceBytes);
      assert.ok(Object.entries(unzipSync(await readFile(copyPath))).some(([name, bytes]) =>
        name.endsWith(".xml") && strFromU8(bytes).includes(marker)), `Missing pending edit in ${ext} copy`);
      await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find(item => item.label === "File")
        .submenu.items.find(item => item.label === "Save").click());
      await expect.poll(async () => {
        const entries = unzipSync(await readFile(path.join(work, title)));
        return Object.entries(entries).some(([name, bytes]) => name.endsWith(".xml") && strFromU8(bytes).includes(marker));
      }, { timeout: 15000 }).toBe(true);
      console.log(`Native Save persisted ${title}`);
      if (ext === "pptx") {
        async function historyMenu() {
          await page.locator(`[data-act="file-menu"][data-id="${title}"]`).click();
          await page.getByRole("menuitem", { name: "History" }).click();
        }
        await historyMenu();
        await page.getByRole("menuitem", { name: "First draft" }).click();
        const old = page.frameLocator('iframe[title="node-1"]');
        await old.locator('html[data-ready="presentation"]').waitFor({ state: "attached" });
        const oldId = await old.locator("html").evaluate(() => new URLSearchParams(location.search).get("session"));
        const readSlide = id => page.evaluate(id => window.documents.editor.command(id, { method: "agent.exec",
          callId: crypto.randomUUID(), tool: "presentation.snapshot", args: {} }), id);
        assert.match(await readSlide(oldId), /First draft marker/);
        await assert.rejects(page.evaluate(id => window.documents.editor.command(id, { method: "saveIntent" }), oldId));
        await historyMenu();
        await page.getByRole("menuitem", { name: title, exact: true }).click();
        await expect(page.locator('iframe[title="node-1"]')).toHaveCount(0);
        assert.match(await readSlide(sessionId), /P109-save-pptx/);
        console.log("History menu displayed the imported snapshot and restored the current deck");
      }
    }
    console.log(`Workspace opened ${title}`);
  }
  const original = path.join(work, "sample.docx");
  const archive = unzipSync(await readFile(original));
  const document = "word/document.xml";
  archive[document] = strToU8(strFromU8(archive[document]).replace("P109-save-docx", "changed-by-another-editor"));
  const changed = zipSync(archive);
  await writeFile(original, changed);
  await page.evaluate(async id => {
    const editor = window.documents.editor;
    await editor.command(id, { method: "agent.exec", callId: crypto.randomUUID(),
      tool: "word.replaceSelection", args: { text: "P109-restore-unsaved" } });
  }, writerId);
  await assert.rejects(page.evaluate(id => window.documents.editor.command(id, { method: "saveIntent" }), writerId));
  const [draft] = await page.evaluate(() => window.documents.listDrafts());
  assert.equal(draft.name, "sample.docx");
  const restored = await page.evaluate(id => window.documents.restoreDraft(id), draft.id);
  assert.ok(strFromU8(unzipSync(await readFile(restored))[document]).includes("P109-restore-unsaved"));
  assert.deepEqual(await readFile(original), Buffer.from(changed));
  console.log("Conflict preserved the external file and restored the unsaved Writer edit to a copy");
  const ppt = await page.locator('iframe[title="sample.pptx"]').getAttribute("src");
  const deckId = new URL(ppt).searchParams.get("session");
  const pptPath = path.join(work, "sample.pptx");
  const marker = "P109-pre-crash-edit";
  await page.evaluate(({ deckId, marker }) => window.documents.editor.command(deckId, { method: "agent.exec",
    callId: crypto.randomUUID(), tool: "presentation.addTextBox", args: { slide: 0, text: marker } }), { deckId, marker });
  const kitWork = path.join(work, "data", "kit");
  const children = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n")
    .map(line => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line))
    .filter(row => row && Number(row[2]) === app.process().pid && row[3].endsWith(` serve --work ${kitWork}`));
  assert.equal(children.length, 1, "Expected exactly one Kit owned by the test window");
  process.kill(Number(children[0][1]), "SIGKILL");
  await expect.poll(() => {
    try { process.kill(Number(children[0][1]), 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  }).toBe(true);
  const receipt = await page.evaluate(id => window.documents.editor.command(id, { method: "saveIntent" }), deckId);
  assert.equal(receipt.complete, true);
  assert.ok(Object.entries(unzipSync(await readFile(pptPath))).some(([name, bytes]) =>
    name.startsWith("ppt/slides/slide") && strFromU8(bytes).includes(marker)));
  console.log("Kit restarted after a forced exit and saved the pending presentation edit");
  await page.locator('[data-act="open-chat"][data-id="slide-session"]').click({ timeout: 8000 });
  const image = page.locator("img.shell-streamed-slide");
  await expect(image).toBeVisible({ timeout: 8000 });
  const rendered = await image.evaluate(async img => {
    await img.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.drawImage(img, 0, 0);
    return [img.naturalWidth, img.naturalHeight, ...context.getImageData(1, 1, 1, 1).data];
  });
  assert.deepEqual(rendered, [320, 180, 16, 121, 64, 255]);
  await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), pptPath);
  await expect(image).toHaveCount(0);
  await expect(page.locator('iframe[title="sample.pptx"]')).toBeVisible();
  console.log("Opening the conversation rendered its streamed slide; opening the deck restored the Kit editor");
  assert.equal(await page.locator('iframe[title="sample.docx"]').count(), 1);
  assert.equal(await page.locator('iframe[title="sample.xlsx"]').count(), 1);
  await page.evaluate(id => window.documents.editor.command(id, {
    method: "agent.exec", callId: crypto.randomUUID(), tool: "presentation.addTextBox",
    args: { slide: 0, text: "P109-to-discard" },
  }), deckId);
  const snapshotText = id => page.evaluate(id => window.documents.editor.command(id, {
    method: "agent.exec", callId: crypto.randomUUID(), tool: "presentation.snapshot", args: {},
  }), id);
  assert.match(await snapshotText(deckId), /P109-to-discard/);
  await page.evaluate(id => window.documents.editor.discard(id), deckId);
  await page.evaluate(id => window.documents.editor.close(id), deckId);
  const reopened = await page.evaluate(() => window.documents.editor.open("sample.pptx", { toolbar: "full" }));
  await page.reload();
  await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), pptPath);
  const reopenedFrame = page.frameLocator('iframe[title="sample.pptx"]');
  await reopenedFrame.locator('html[data-ready="presentation"]').waitFor({ state: "attached", timeout: 30000 });
  const liveId = await reopenedFrame.locator("html").evaluate(() => new URLSearchParams(location.search).get("session"));
  const liveContent = await snapshotText(liveId);
  assert.match(liveContent, /P109-pre-crash-edit/);
  assert.doesNotMatch(liveContent, /P109-to-discard/);
  await page.evaluate(id => window.documents.editor.close(id), reopened.sessionId);
  console.log("Reopening a discarded presentation restored the saved content");
  await page.locator('[data-act="open-chat"][data-id="review-session"]').click();
  const conversationDeck = page.frameLocator('iframe[title="chat.pptx"]');
  const html = conversationDeck.locator("html[data-ready], html[data-error]");
  await html.waitFor({ state: "attached", timeout: 30000 });
  assert.equal(await html.getAttribute("data-error"), null, "A conversation presentation must support the requested compact toolbar");
  assert.equal(await html.getAttribute("data-ready"), "presentation");
  await expect(conversationDeck.getByRole("button", { name: /^(?:undo\b|撤销)/i }).first()).toBeHidden();
  console.log("The finished deck opened from its conversation in compact mode");
  assert.deepEqual(shellErrors, []);
} catch (error) {
  const page = app?.windows()[0];
  if (page) {
    const details = page.getByRole("button", { name: "Details", exact: true });
    if (await details.count() === 1) await details.click({ timeout: 1500 }).catch(() => {});
    console.error((await page.locator("body").innerText({ timeout: 3000 })).slice(-2300));
    for (const frame of page.frames()) console.error(new URL(frame.url()).pathname,
      await frame.locator("html").getAttribute("data-error", { timeout: 1500 }).catch(() => null));
  }
  throw error;
} finally {
  await app?.close();
  await rm(work, { recursive: true, force: true });
}
