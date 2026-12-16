import { previewWorkspaceTheme } from "../support/workspace-choice";
import { expect, test, type Page } from "@playwright/test";
import { acknowledgeUsageNotice, COMBINATIONS, capture, open, withAuditPage } from "../ui-audit-helpers";

const session = { session: "S6" };
const widths = [960, 1024, 1280, 1600];
async function fit(page: Page) {
  await expect(page.locator("#shell")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await expect(page.locator('[data-act="toggle-sidebar"]')).toBeInViewport({ ratio: 1 });
}
test("the light desktop renders each of the ten workspace layouts", async ({ browser }) => {
  for (const combo of COMBINATIONS) {
    await withAuditPage(browser, combo, async (page) => {
      await open(page, combo, session);
      await fit(page);
      await capture(page, combo, "light", session);
    });
  }
});
for (const width of widths) {
  test(`representative layouts fit ${width}px in both colour schemes`, async ({ browser }) => {
    test.setTimeout(120_000);
    for (const theme of ["light", "dark"] as const) {
      for (const combo of ["C1", "C2", "C4", "C9"] as const) {
        await withAuditPage(browser, `${combo} ${width}px ${theme}`, async (page) => {
          await open(page, combo, session);
          await previewWorkspaceTheme(page, theme);
          await fit(page);
          await capture(page, combo, `${width}-${theme}`, session);
        }, { viewport: { width, height: 820 }, colorScheme: theme });
      }
    }
  });
}
test("a dark preference stays light with the theme switch hidden", async ({ page }) => {
  await open(page, "C10", { ...session, params: { theme: "dark" } });
  await expect(page.locator('[data-pref="language"]')).toBeVisible();
  await expect(page.locator('[data-pref="theme"]')).toHaveCount(0);
  await expect(page.locator("#shell")).toHaveAttribute("data-theme", "light");
  const colour = () => page.locator("#dx-content").evaluate(el => getComputedStyle(el).backgroundColor);
  const light = await colour();
  await previewWorkspaceTheme(page, "dark");
  await expect.poll(colour).not.toBe(light);
});
test("long, empty and crowded workspaces stay within the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  for (const id of ["folder-long", "folder-empty", "folder-bulk"]) {
    await open(page, "C3", session);
    await page.locator(`[data-act="local-folder"][data-id="${id}"]`).click();
    await fit(page);
    await expect(page.locator("#dx-local-results")).toBeVisible();
    await capture(page, "C3", id, session);
  }
});
test("opening a file from Home and returning keeps a single content region", async ({ page }) => {
  await open(page, "C1", session);
  await page.locator(".dx-home [data-act=open-local]").first().press("Enter");
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "editor");
  await expect(page.locator("main:visible")).toHaveCount(1);
  await page.locator('[data-act="home"]').click();
  await expect(page.locator(".dx-home h1")).toBeVisible();
  await expect(page.locator("main:visible")).toHaveCount(1);
});
test("keyboard tab order reaches the logo and a document in compact mode", async ({ page }) => {
  await open(page, "C9", session);
  await page.locator('[data-act="toggle-sidebar"]').focus();
  const order: string[] = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const element = document.activeElement;
      if (element?.getAttribute("role") === "tab" && element.getAttribute("aria-selected") === "true") return "active-tab";
      return element?.id || element?.getAttribute("data-act") || element?.tagName || "";
    });
    order.push(stop);
    if (stop === "active-tab") break;
  }
  expect(order, JSON.stringify(order)).toEqual(expect.arrayContaining(["home", "dx-sidebar-resizer", "active-tab"]));
  expect(order.indexOf("home")).toBeLessThan(order.indexOf("dx-sidebar-resizer"));
  expect(order.indexOf("dx-sidebar-resizer")).toBeLessThan(order.indexOf("active-tab"));
});
test("the expanded floating panel follows the available content width", async ({ page }) => {
  await open(page, "C9", session);
  await acknowledgeUsageNotice(page);
  await page.locator("button.dx-dex").click();
  const panel = page.locator(".dx-dex-panel");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 720 });
    await expect(panel).toBeInViewport({ ratio: 1 });
    const box = (await panel.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  }
});
test("all three editor fallback surfaces retain the correct active file", async ({ page }) => {
  for (const [kind, id] of [["doc", "file-plan"], ["sheet", "file-forecast"], ["slides", "file-deck"]]) {
    await open(page, "C9", { ...session, params: { canvasChrome: kind, file: id } });
    await expect(page.locator(`[data-id="${id}"][data-act="open-tab"]`)).toHaveAttribute("aria-selected", "true");
    await fit(page);
    await capture(page, "C9", `${kind}-canvas`, session);
  }
});
test("tab actions remain reachable at all four desktop widths", async ({ page }) => {
  await open(page, "C9", session);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 720 });
    await page.getByRole("tab").last().click();
    const options = page.locator('.dx-source-header-actions [data-act="file-menu"]');
    await options.click();
    await expect(page.getByRole("menuitem", { name: "Details" })).toBeInViewport();
    await page.keyboard.press("Escape");
  }
});
test("the file table keeps its name column and format at different widths", async ({ page }) => {
  await open(page, "C1", session);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 800 });
    const row = page.locator(".dx-home-recent tbody tr").first();
    await row.scrollIntoViewIfNeeded();
    await expect(row.locator("td").first()).toBeInViewport();
    await expect(row.locator(".dx-source-col")).toHaveText(/^(DOCX|PPTX|XLSX)$/);
  }
});
test("the first run offers an empty library, an input and a quick start", async ({ page }) => {
  await open(page, "C1", { ...session, params: { workspace: "empty" } });
  for (const width of widths) {
    await page.setViewportSize({ width, height: 740 });
    await expect(page.locator(".dx-home [data-draft]")).toBeInViewport();
    await expect(page.locator(".dx-home [data-act=create-local]")).toHaveCount(4);
    await expect(page.locator(".dx-home .dx-empty [data-act=open-picker]")).toBeVisible();
  }
});
test("Dex can be expanded from an edge and closed with Escape", async ({ page }) => {
  await open(page, "C9", session);
  const dex = page.locator("button.dx-dex");
  await dex.focus();
  for (let i = 0; i < 3; i++) await dex.press("Shift+ArrowRight");
  await dex.press("Enter");
  await expect(page.locator(".dx-dex-panel")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(dex).toBeFocused();
});
