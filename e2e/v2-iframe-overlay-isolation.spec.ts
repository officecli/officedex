import { expect, test, type Locator } from "@playwright/test";
import { _electron } from "playwright";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { sendDocumentShortcut } from "../apps/desktop/test/document-shortcut.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const xml = "word/document.xml";

async function visibleSurface(surface: Locator, topInset = 0) {
  await expect(surface).toBeVisible();
  await expect.poll(() => surface.evaluate((element, inset) => {
    const r = element.getBoundingClientRect();
    // Sample inside rounded corners, in viewport coordinates like a pointer.
    return [r.left + 12, r.right - 12].every(x => [r.top + inset + 12, r.bottom - 12].every(y =>
      element.contains(document.elementFromPoint(x, y))));
  }, topInset)).toBe(true);
}

test("native workspace overlays and three independently saved editor tabs", async ({}, info) => {
  for (const name of ["OFFICEDEX_ELECTRON_BINARY", "OFFICEDEX_EDITOR_DIST", "OFFICEDEX_KIT_BINARY"]) {
    expect(process.env[name], `Set ${name} to the local acceptance artifact`).toBeTruthy();
  }
  const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-overlay-"));
  const names = ["first.docx", "second.docx", "third.docx"];
  const original = new Map<string, Buffer>();
  let app;
  try {
    for (const name of names) {
      const archive = unzipSync(await readFile(path.join(root, "e2e/fixtures/qa26/original.docx")));
      const paragraphs = Array.from({ length: 100 }, (_, i) =>
        `<w:p><w:r><w:t>${name} paragraph ${i}</w:t></w:r></w:p>`).join("");
      archive[xml] = strToU8(strFromU8(archive[xml]).replace("<w:body>", `<w:body>${paragraphs}`));
      const bytes = Buffer.from(zipSync(archive));
      original.set(name, bytes);
      await writeFile(path.join(work, name), bytes);
    }
    app = await _electron.launch({
      executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
      args: [path.join(root, "apps/desktop/main.mjs"), path.join(work, names[0])],
      env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "0", OFFICEDEX_TEST_TABS: "0",
        OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "apps/desktop/test/fixtures/workspace-host.cjs"),
        OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
    });
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const frame = (name: string) => page.frameLocator(`iframe[title="${name}"]`);
    const tab = (name: string) => page.locator(`[data-act="open-tab"][data-id="${name}"]`);
    const sessions = new Map<string, string>();
    for (const [index, name] of names.entries()) {
      if (index) await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), path.join(work, name));
      const ready = frame(name).locator('html[data-ready="document"]');
      await ready.waitFor({ state: "attached" });
      const session = await ready.evaluate(() => new URLSearchParams(location.search).get("session"));
      expect(session).toBeTruthy();
      sessions.set(name, session!);
      await page.evaluate(({ session, name }) => window.documents.editor.command(session, {
        method: "agent.exec", callId: crypto.randomUUID(), tool: "word.replaceSelection",
        args: { text: `pending-${name}` },
      }), { session, name });
    }
    expect(new Set(sessions.values()).size).toBe(3);
    const toggle = page.locator('[data-act="toggle-sidebar"]');
    if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click();
    await page.mouse.move(400, 180);
    await toggle.click();
    const sidebar = page.locator("#dx-sidebar");
    // The cap belongs to the global controls, not the interactive sidebar.
    const capHeight = await sidebar.locator(".dx-sidebar-cap").evaluate(cap => cap.getBoundingClientRect().height);
    await visibleSurface(sidebar, capHeight);
    await sidebar.locator('[data-act="search-conversations"]').click();
    await visibleSurface(page.getByRole("dialog"));
    await page.keyboard.press("Escape");
    await page.mouse.move(600, 250);
    const dex = page.locator("button.dx-dex");
    await dex.click();
    await visibleSurface(page.locator(".dx-dex-panel"));
    await page.locator('.dx-dex-panel [data-act="dex"]').click();
    await page.locator('[data-act="file-menu"]').click();
    await visibleSurface(page.getByRole("menu"));
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await visibleSurface(page.getByRole("dialog"));
    await page.screenshot({ path: info.outputPath("modal-over-editor.png") });
    await page.keyboard.press("Escape");
    const scrollOffsets = new Map<string, number>();
    for (const [index, name] of names.entries()) {
      await tab(name).click();
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
      const html = frame(name).locator("html");
      const scroll = await html.evaluateHandle(root => Array.from(root.querySelectorAll<HTMLElement>("*"))
        .filter(el => el.clientHeight > 100 && el.scrollHeight - el.clientHeight > 200 &&
          /auto|scroll/.test(getComputedStyle(el).overflowY))
        .sort((a, b) => b.clientWidth - a.clientWidth)[0]);
      const offset = (index + 1) * 60;
      expect(scroll.asElement(), `A scrollable Writer viewport in ${name}`).toBeTruthy();
      if (index === 0) {
        const surface = scroll.asElement()!;
        await surface.click({ button: "right", position: { x: 200, y: 150 } });
        const link = frame(name).getByRole("menuitem", { name: /插入超链接|insert (?:hyper)?link/i });
        const menu = frame(name).getByRole("menu").filter({ hasText: /插入超链接|insert (?:hyper)?link/i });
        await visibleSurface(menu);
        await link.click();
        await expect(menu).toBeHidden();
        await page.keyboard.press("Escape");
      }
      // Writer can restore the caret's scroll position while activating a tab.
      // Set up the starting position only; the return visit below is read-only.
      await expect.poll(() => scroll.evaluate(async (el, top) => {
        el.scrollTop = top;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return el.scrollTop;
      }, offset), { timeout: 5000 }).toBe(offset);
      scrollOffsets.set(name, offset);
      await scroll.dispose();
    }
    for (const name of names) {
      await tab(name).click();
      await expect.poll(() => frame(name).locator("html").evaluate(root =>
        Array.from(root.querySelectorAll("*")).map(el => el.scrollTop).filter(Boolean)))
        .toContain(scrollOffsets.get(name));
    }
    for (const [index, name] of names.entries()) {
      await tab(name).click();
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
      expect(await frame(name).locator("html").evaluate(() => new URLSearchParams(location.search).get("session")))
        .toBe(sessions.get(name));
      await frame(name).owner().focus();
      await sendDocumentShortcut(app, page, frame(name), "S", { system: false });
      await expect.poll(async () => strFromU8(unzipSync(await readFile(path.join(work, name)))[xml]))
        .toContain(`pending-${name}`);
      const saved = strFromU8(unzipSync(await readFile(path.join(work, name)))[xml]);
      expect(saved).toContain(`${name} paragraph 99`);
      for (const other of names.filter(other => other !== name)) expect(saved).not.toContain(`pending-${other}`);
      for (const other of names.slice(index + 1)) expect(await readFile(path.join(work, other))).toEqual(original.get(other));
    }
  } finally {
    try { await app?.close(); } finally { await rm(work, { recursive: true, force: true }); }
  }
});
