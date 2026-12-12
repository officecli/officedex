/** Focus editing replaces the old draggable conversation; docked Dex retains its parking behavior. */
import type { Page } from "@playwright/test";
import { expect, test } from "./support/v2-layout";

import { open } from "./r10-a-helpers";

test.use({ viewport: { width: 1280, height: 800 } });

/** The Dex bubble over an open document. */
const DEX = "button.dx-dex[data-act=dex]";

/** Drags the Dex bubble itself, which is its own handle. */
async function dragBubble(page: Page, to: { x: number; y: number }): Promise<void> {
  const box = await page.locator(DEX).boundingBox();
  expect(box, "there is no Dex bubble on this shell").not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 24 });
  await page.mouse.up();
  await page.waitForTimeout(500);
}

/** The three self-drawn window controls' own rects, read from the live DOM. */
async function windowControls(page: Page) {
  return page.evaluate(() =>
    [".dx-traffic.dx-close", ".dx-traffic.dx-min", ".dx-traffic.dx-max"].map((selector) => {
      const element = document.querySelector(selector);
      const rect = element!.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        selector,
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        centre: { x, y },
        hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className)}` : null,
        reachable: hit === element || element!.contains(hit),
      };
    }),
  );
}

async function rectOf(page: Page, selector: string) {
  return page.evaluate((target: string) => {
    const element = document.querySelector(target);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  }, selector);
}

test.describe("docked Dex parking", () => {
  test("the parked Dex bubble leaves all three controls hittable", async ({ page }) => {
    await open(page, "C9");
    await expect(page.locator(DEX)).toBeVisible();
    await dragBubble(page, { x: 6, y: 2 });
    await expect(page.locator(DEX)).toHaveAttribute("data-edge", "top");

    const controls = await windowControls(page);
    const bubble = await rectOf(page, DEX);
    // The premise: it is in the band, over the cluster's own strip.
    expect(bubble!.top).toBeLessThan(40);
    const overlapsAny = controls.some(
      (control) =>
        bubble!.left < control.rect.right &&
        bubble!.right > control.rect.left &&
        bubble!.top < control.rect.bottom &&
        bubble!.bottom > control.rect.top,
    );
    expect(overlapsAny, `the parked bubble no longer reaches the controls: ${JSON.stringify(bubble)}`).toBe(true);

    for (const control of controls) {
      expect(control.reachable, `${control.selector} is covered by ${control.hit}`).toBe(true);
    }
  });

  test("the parked Dex bubble still hangs off the edge, and is opaque doing it", async ({ page }) => {
    await open(page, "C9");
    await dragBubble(page, { x: 1278, y: 400 });
    await expect(page.locator(DEX)).toHaveAttribute("data-edge", "right");

    const parked = await page.locator(DEX).evaluate((node) => ({
      transform: getComputedStyle(node).transform,
      opacity: getComputedStyle(node).opacity,
      rect: node.getBoundingClientRect().toJSON(),
      host: document.querySelector(".dx-editor-wrapper")!.getBoundingClientRect().toJSON(),
    }));
    // eslint-disable-next-line no-console
    console.log(`W1B-FIXED parked-dex ${JSON.stringify(parked)}`);

    expect(parked.transform, "the parked bubble lost its overhang").not.toBe("none");
    expect(Number(parked.opacity)).toBe(1);
    /*
     * BRAND-DEX §04, Chat 初始位置: "右边缘趴伏，42px圆形露出60%、旋转−90°" — 60% of
     * the 42px circle showing, the rest past the edge. So the overhang is
     * measured as the fraction still inside the host rather than bounded by the
     * window: hanging out of the window is what this object is *for*, which is
     * why S4-005 was about the panel's avatars inheriting the transform and not
     * about the mark carrying it.
     *
     * A couple of pixels of slack: the −90° rotation widens the bounding box by
     * about 0.9px on each side, so an exact 25.2 would fail on geometry that is
     * correct.
     */
    const showing = parked.host.right - parked.rect.left;
    expect(showing, `${showing}px of the bubble shows; the design asks for 60% of 42`).toBeGreaterThan(42 * 0.55);
    expect(showing).toBeLessThan(42 * 0.7);
  });
});

test.describe("focus editing", () => {
  const launcher = ".dx-focus-launcher";
  const panel = "#dx-focus-panel";
  const input = `${panel} textarea[data-draft]`;

  test("the launcher exposes the open panel and removes the association when collapsed", async ({ page }) => {
    await open(page, "C7");
    const button = page.locator(launcher);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(button).toHaveAttribute("aria-controls", "dx-focus-panel");
    await expect(page.locator(panel)).toBeVisible();
    await button.click();
    await expect(page.locator(panel)).toHaveCount(0);
    await expect(button).not.toHaveAttribute("aria-controls", "dx-focus-panel");
  });

  test("the keyboard shortcut opens the composer and returns focus on close", async ({ page }) => {
    await open(page, "C7");
    await page.keyboard.press("ControlOrMeta+j");
    await expect(page.locator(input)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+j");
    await expect(page.locator(panel)).toHaveCount(0);
    await expect(page.locator(launcher)).toBeFocused();
  });

  test("closing with Escape preserves the unsent draft", async ({ page }) => {
    await open(page, "C7");
    await page.locator(launcher).click();
    await page.locator(input).fill("Keep this question");
    await page.keyboard.press("Escape");
    await expect(page.locator(panel)).toHaveCount(0);
    await page.locator(launcher).click();
    await expect(page.locator(input)).toHaveValue("Keep this question");
  });

  test("expanding the compact chat transfers the draft to the dock", async ({ page }) => {
    await open(page, "C7");
    await page.locator(launcher).click();
    await page.locator(input).fill("Review this document");
    await page.locator('[data-act="expand-focus"]').click();
    await expect(page.locator("#dx-conversation textarea[data-draft]")).toHaveValue("Review this document");
    await expect(page.locator(launcher)).toHaveCount(0);
  });

  test("a moved launcher reopens on the same side", async ({ page }) => {
    await open(page, "C7");
    await page.locator(launcher).click();
    await page.locator('[data-act="swap-focus-anchor"]').click();
    await page.locator(launcher).click();
    await expect(page.locator(panel)).toHaveCount(0);
    await page.locator(launcher).click();
    const button = (await rectOf(page, launcher))!;
    expect(button.left).toBeLessThan(30);
    expect((await rectOf(page, panel))!.left).toBeCloseTo(button.left, 0);
  });

  test("switching to focus and back keeps an already hidden sidebar hidden", async ({ page }) => {
    await open(page, "C6");
    const width = (await rectOf(page, "#dx-content"))!.width;
    await page.locator('[data-act="toggle-focus"]').click();
    await expect(page.locator(launcher)).toBeVisible();
    await page.locator(launcher).click();
    await page.locator('[data-act="expand-focus"]').click();
    await expect(page.locator("#dx-conversation")).toBeVisible();
    expect((await rectOf(page, "#dx-content"))!.width).toBeCloseTo(width, 0);
  });

  for (const side of ["right", "left"]) {
    test(`resizing a ${side}-anchored chat keeps both the composer and launcher in reach`, async ({ page }) => {
      await open(page, "C7");
      await page.locator(launcher).click();
      if (side === "left") await page.locator('[data-act="swap-focus-anchor"]').click();
      await page.setViewportSize({ width: 800, height: 520 });
      const bounds = (await rectOf(page, panel))!;
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport.width);
      expect(bounds.top).toBeGreaterThanOrEqual(40);
      expect(bounds.bottom).toBeLessThan((await rectOf(page, launcher))!.top);
      await page.locator(input).click({ trial: true });
      await page.locator(launcher).click();
      await expect(page.locator(panel)).toHaveCount(0);
    });
  }

  test("the compact panel stays above its launcher and clear of window controls", async ({ page }) => {
    await open(page, "C7");
    await page.locator('[data-act="toggle-focus-peek"]').click();
    await expect(page.locator("#dx-conversation")).toHaveCount(0);
    const panel = (await rectOf(page, "#dx-focus-panel"))!;
    const launcher = (await rectOf(page, ".dx-focus-launcher"))!;
    expect(panel.top).toBeGreaterThanOrEqual(40);
    expect(panel.bottom).toBeLessThan(launcher.top);
    expect(panel.right).toBeCloseTo(launcher.right, 0);
    for (const control of await windowControls(page)) expect(control.reachable).toBe(true);
    await page.locator('[data-act="swap-focus-anchor"]').click();
    const moved = (await rectOf(page, "#dx-focus-panel"))!;
    expect(moved.left).toBeLessThan(30);
    await page.keyboard.press("Escape");
    await expect(page.locator(".dx-focus-launcher")).toBeFocused();
  });

  test("docking restores a single conversation and the previous sidebar", async ({ page }) => {
    await open(page, "C5");
    const content = page.locator("#dx-content");
    const before = (await content.boundingBox())!.width;
    await page.locator('[data-act="toggle-focus"]').click();
    await expect(page.locator("#dx-conversation")).toHaveCount(0);
    expect((await content.boundingBox())!.width).toBeGreaterThan(before);
    await page.locator('[data-act="toggle-focus-peek"]').click();
    await page.locator('[data-act="expand-focus"]').click();
    await expect(page.locator("#dx-conversation")).toBeVisible();
    await expect(page.locator("#dx-focus-panel")).toHaveCount(0);
    expect((await content.boundingBox())!.width).toBeCloseTo(before, 0);
  });
});
