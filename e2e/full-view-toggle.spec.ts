import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/v2-layout";
import { open } from "./r10-a-helpers";

test.use({ viewport: { width: 1280, height: 800 } });

const toggle = (page: Page) => page.locator('#dx-focus-controls [data-act="toggle-focus"]');
const right = (button: Locator) => button.evaluate(el => el.getBoundingClientRect().right);
const shortcut = "ControlOrMeta+Shift+f";

async function expectClear(page: Page, selector: string) {
  const action = page.locator(selector);
  await expect(action).toBeVisible();
  expect(await right(action)).toBeLessThan((await toggle(page).boundingBox())!.x);
}

// Sample from the actual click through both glides, including teardown.
async function measureToggle(page: Page, direction: "opening" | "closing") {
  const button = toggle(page);
  const samples = await button.evaluateHandle(el => {
    const content = document.querySelector("#dx-content")!;
    const chat = document.querySelector("#dx-conversation")!;
    const sidebar = document.querySelector("#dx-sidebar")!;
    const widths = [content.getBoundingClientRect().width];
    const edges = [el.getBoundingClientRect().right];
    const animations = new Set<string>();
    const complete = new Promise<void>(resolve => el.addEventListener("click", () => {
      const start = performance.now();
      // Background windows may miss the first frame; also record motion at commit.
      function recordMotion() {
        animations.add(getComputedStyle(chat).animationName);
        animations.add(getComputedStyle(sidebar).animationName);
      }
      const observer = new MutationObserver(recordMotion);
      observer.observe(chat, { attributeFilter: ["data-chat-motion"] });
      function sample() {
        widths.push(content.getBoundingClientRect().width);
        edges.push(el.getBoundingClientRect().right);
        recordMotion();
        if (performance.now() - start < 250) return requestAnimationFrame(sample);
        observer.disconnect();
        resolve();
      }
      requestAnimationFrame(sample);
    }, { once: true }));
    return { widths, edges, animations, complete };
  });
  await button.click();
  await expect(page.locator("#dx-conversation")).not.toHaveAttribute("data-chat-motion", /.+/);
  const frames = await samples.evaluate(async ({ widths, edges, animations, complete }) => {
    await complete;
    return {
      changes: widths.filter((w, i) => i && widths[i - 1] !== w).length,
      edges: [...new Set(edges)], animations: [...animations],
    };
  });
  await samples.dispose();
  expect(frames.changes).toBe(1);
  expect(frames.edges).toHaveLength(1);
  const suffix = direction === "opening" ? "open" : "close";
  expect(frames.animations).toEqual(expect.arrayContaining([`dx-chat-${suffix}`, `dx-sidebar-${suffix}`]));
}

for (const side of ["right", "left"]) {
  test(`keeps the ${side} dock alive and snaps the editor to its final width once`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open(page, "C5", { side });
    const button = toggle(page);
    const chat = page.locator("#dx-conversation");
    const sidebar = page.locator("#dx-sidebar");
    await expect(button).toHaveAccessibleName("Enter full view");
    expect(await button.boundingBox()).toMatchObject({ width: 28, height: 28, y: 6 });
    const edge = await right(button);
    expect(edge).toBe(await right(page.locator("#dx-workspace")) - 8);
    await button.hover();
    await expect(page.locator("#dx-control-tooltip")).toContainText("Enter full view");
    await expect(page.locator("#dx-control-tooltip kbd")).toHaveText(process.platform === "darwin" ? "⇧⌘F" : "Ctrl+Shift+F");
    const handle = page.locator("#dx-splitter [role=separator]");
    const before = await handle.getAttribute("aria-valuenow");
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(x + (side === "left" ? 48 : -48), box.y + 100, { steps: 6 });
    expect(await right(button)).toBe(edge);
    await page.mouse.up();
    await expect(handle).not.toHaveAttribute("aria-valuenow", before!);
    await expectClear(page, side === "right" ? '[data-act="toggle-assets"]' : '.dx-tabs-strip [data-act="file-menu"]');

    const input = chat.locator("[data-draft]");
    await input.fill("Draft in dock");
    const paneNode = await chat.elementHandle();
    const editorNode = await input.elementHandle();
    const scroll = chat.locator(":scope > .dx-chat-scroll");
    await scroll.evaluate(el => {
      // Give even a short fixture transcript a real scroll range.
      (el.firstElementChild as HTMLElement).style.minHeight = "2200px";
      el.scrollTop = 317;
    });
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(317);
    await measureToggle(page, "closing");
    await expect(sidebar).toBeHidden();
    await expect(chat).toBeHidden();
    await expect(chat).toHaveAttribute("inert", "");
    await expect(chat).toHaveCSS("visibility", "hidden");
    await expect(chat).toHaveCSS("content-visibility", "hidden");
    await expect(chat).toHaveCSS("pointer-events", "none");
    await expect(chat).toHaveCSS("animation-name", "none");
    await expect(chat).toHaveCSS("will-change", "auto");
    await expect(button).toHaveText("Exit full view");
    expect(await right(button)).toBe(edge);
    await expectClear(page, '.dx-tabs-strip [data-act="file-menu"]');
    await page.keyboard.press("ControlOrMeta+j");
    const peek = page.locator("#dx-focus-panel [data-draft]");
    await expect(peek).toHaveText("Draft in dock");
    await peek.fill("Edited in peek");
    await measureToggle(page, "opening");
    await expect(sidebar).toBeVisible();
    await expect(chat).toBeVisible();
    expect(await chat.evaluate((el, original) => el === original, paneNode)).toBe(true);
    expect(await input.evaluate((el, original) => el === original, editorNode)).toBe(true);
    await expect(input).toHaveText("Edited in peek");
    expect(await scroll.evaluate(el => el.scrollTop)).toBe(317);
    expect(await right(button)).toBe(edge);
  });
}

test("respects sidebar overrides, the new shortcut and reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "C6");
  const button = toggle(page);
  const sidebar = page.locator('[data-act="toggle-sidebar"]');
  await button.press("ControlOrMeta+Backslash");
  await expect(button).toHaveAccessibleName("Enter full view");
  await button.press(shortcut);
  await expect(button).toHaveText("Exit full view");
  await expect(page.locator("#dx-conversation")).toHaveCSS("animation-name", "none");
  await expect(button).toHaveCSS("transition-property", "none");
  await button.press(shortcut);
  await expect(button).toHaveAccessibleName("Enter full view");
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await sidebar.click();
  await expect(button).toHaveText("Exit full view");
  await expect(page.locator("#dx-sidebar")).toHaveCSS("animation-name", "none");
  await button.click();
  await expect(sidebar).toHaveAttribute("aria-expanded", "true");
});

test("reserves the live localized pill width including Windows caption space", async ({ page }) => {
  const labels = {
    en: "Exit full view", zh: "退出全视图", de: "Vollansicht verlassen",
    es: "Salir de la vista completa", fr: "Quitter la vue complète", ja: "全体表示を終了",
  };
  for (const [locale, label] of Object.entries(labels)) {
    await page.evaluate(language => localStorage.setItem("officedex.locale", language), locale);
    await open(page, "C7");
    await page.evaluate(() => {
      document.documentElement.dataset.windowChrome = "win-overlay";
      // Exercise the real pill CSS without downloading or installing an update.
      const restart = document.createElement("button");
      restart.className = "dx-restart-update";
      restart.textContent = "Restart to update";
      document.querySelector(".dx-tabs-strip")!.append(restart);
    });
    const button = toggle(page);
    await expect(button).toHaveText(label);
    const captionEdge = await page.evaluate(() => {
      const overlay = (navigator as Navigator & { windowControlsOverlay?: {
        visible: boolean; getTitlebarAreaRect(): DOMRect;
      } }).windowControlsOverlay;
      return Math.min(innerWidth - 138, overlay?.visible ? overlay.getTitlebarAreaRect().right : innerWidth);
    });
    expect(await right(button)).toBeLessThanOrEqual(captionEdge);
    await button.click({ trial: true });
    await expectClear(page, '.dx-tabs-strip [data-act="file-menu"]');
    await expectClear(page, ".dx-tabs-strip .dx-restart-update");
    expect(await button.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});
