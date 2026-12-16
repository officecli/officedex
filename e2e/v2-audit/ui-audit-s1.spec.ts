import { chooseWorkspaceValue } from "../support/workspace-choice";
import { expect, test, type Page } from "@playwright/test";
import { COMBINATIONS, open, expectNoClip } from "../ui-audit-helpers";

const session = { session: "S1" };
const act = (page: Page, action: string, id?: string) =>
  page.locator(`[data-act="${action}"]${id === undefined ? "" : `[data-id="${id}"]`}`);
const toggle = (page: Page) => act(page, "toggle-sidebar");

test.afterEach(async ({ page }, info) => {
  await info.attach("chrome", { body: await page.screenshot(), contentType: "image/png" });
});

test("persistent global controls fit all ten workspace combinations", async ({ page }) => {
  for (const combo of COMBINATIONS) {
    await open(page, combo, session);
    await expectNoClip(page, "#dx-global-controls");
    await expect(toggle(page)).toBeInViewport({ ratio: 1 });
    await expect(act(page, "home")).toBeVisible();
  }
});

test("preview window controls have distinct, keyboard-accessible targets", async ({ page }) => {
  await open(page, "C1", session);
  for (const action of ["window-close", "window-minimize", "window-maximize"]) {
    const button = act(page, action);
    await expect(button).toHaveAccessibleName(/\S/);
    await button.hover();
    await button.focus();
    await expect(button).toBeFocused();
  }
});

test("a crowded tab strip scrolls to the last tab and its own close button", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await open(page, "C5", session);
  const tabs = page.getByRole("tablist");
  const tab = tabs.getByRole("tab").last();
  const id = await tab.getAttribute("data-id");
  expect(await tabs.evaluate(el => el.scrollWidth)).toBeGreaterThan(await tabs.evaluate(el => el.clientWidth));
  await tabs.getByRole("tab").first().press("End");
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => tabs.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await act(page, "close-file", id!).click();
  await expect(tabs.getByRole("tab")).toHaveCount(6);
});

test("project and conversation actions open their own menus", async ({ page }) => {
  await open(page, "C1", session);
  for (const [action, id] of [["project-menu", "folder-launch"], ["chat-menu", "task-working"]]) {
    const button = act(page, action, id);
    await button.focus();
    await button.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expectNoClip(page, '[role="menu"]');
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a long project name leaves room for its management action", async ({ page }) => {
  await open(page, "C1", session);
  const item = act(page, "toggle-project", "folder-long");
  await expect(item).toHaveAccessibleName(/二〇二六/);
  const row = page.locator('[data-project="folder-long"] .dx-project-row');
  await row.hover();
  const [text, menu] = await Promise.all([item.boundingBox(), act(page, "project-menu", "folder-long").boundingBox()]);
  expect(text!.x + text!.width).toBeLessThanOrEqual(menu!.x + 1);
});

test("the local list reaches the final file beyond the old 40-row page", async ({ page }) => {
  await open(page, "C3", session);
  await act(page, "local-folder", "folder-bulk").click();
  const archive = page.locator("#dx-local-results");
  await expect(archive.locator('[data-act="open-local"]')).toHaveCount(45);
  const last = archive.locator('[data-id="file-bulk-45"][data-act="open-local"]');
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await last.press("Enter");
  await expect(act(page, "open-tab", "file-bulk-45")).toHaveAttribute("aria-selected", "true");
});

test("compact navigation shows only a tooltip until clicked", async ({ page }) => {
  await open(page, "C2", session);
  await expect(page.locator("#dx-sidebar")).toHaveAttribute("inert", "");
  await toggle(page).hover();
  const shortcut = process.platform === "darwin" ? "⌥⌘S" : "Ctrl+Alt+S";
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toHaveText(`Toggle sidebar ${shortcut}`);
  await expect(tooltip.locator("kbd")).toHaveText(shortcut);
  await expect(page.locator("#dx-sidebar")).toBeHidden();
  await toggle(page).click();
  await expect(act(page, "local")).toBeInViewport({ ratio: 1 });
  await toggle(page).click();
  await expect(page.locator("#dx-sidebar")).toBeHidden();
  await expect(page.locator("#dx-sidebar")).toHaveAttribute("inert", "");
});

test("navigation is consistent between a home draft and an open editor", async ({ page }) => {
  for (const combo of ["C1", "C5"] as const) {
    await open(page, combo, session);
    for (const action of ["local", "new-conversation", "search-conversations", "account", "settings"]) {
      await expect(page.locator(`#dx-sidebar [data-act="${action}"]`)).toBeVisible();
    }
  }
});

test("each document tab exposes the active file status", async ({ page }) => {
  await open(page, "C9", session);
  for (const id of ["file-plan", "file-forecast", "file-deck"]) {
    await act(page, "open-tab", id).click();
    await expect(act(page, "save", id)).toHaveAttribute("data-status", /saved|unsaved|dirty/);
  }
});

test("the longest active filename fits beside the save affordance", async ({ page }) => {
  await open(page, "C9", session);
  await act(page, "open-tab", "file-long-en").click();
  await expectNoClip(page, '[data-act="save"][data-id="file-long-en"]');
  await expect(act(page, "open-tab", "file-long-en")).toHaveAttribute("title", /Q3-2026-product-launch/);
});

test("hover and keyboard focus can move from global controls into a file tab", async ({ page }) => {
  await open(page, "C9", session);
  await act(page, "home").hover();
  const first = page.getByRole("tab").first();
  await first.focus();
  await first.press("ArrowRight");
  await expect(page.getByRole("tab").nth(1)).toBeFocused();
});

test("the navigation labels follow the language setting", async ({ page }) => {
  await open(page, "C10", session);
  await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "zh");
  await expect(page.locator('#dx-sidebar [data-act="settings"]')).toHaveAccessibleName(/设置/);
  await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "en");
  await expect(page.locator('#dx-sidebar [data-act="settings"]')).toHaveAccessibleName("Settings");
});

test("keyboard navigation exposes a visible focus indicator", async ({ page }) => {
  await open(page, "C9", session);
  const tab = page.getByRole("tab").first();
  await tab.focus();
  await tab.press("ArrowRight");
  const focused = page.getByRole("tab").nth(1);
  await expect(focused).toBeFocused();
  expect(await focused.evaluate(el => {
    const style = getComputedStyle(el.closest(".dx-file-tab")!);
    return el.matches(":focus-visible") && (style.outlineStyle !== "none" || style.boxShadow !== "none");
  })).toBe(true);
});

test("project actions have a visible anchor after opening a compact sidebar", async ({ page }) => {
  await open(page, "C2", session);
  await expect(page.locator("#dx-sidebar")).toBeHidden();
  await toggle(page).click();
  const trigger = act(page, "project-menu", "folder-launch");
  await expect(trigger).toBeInViewport();
  await trigger.click();
  await expectNoClip(page, '[role="menu"]');
  await page.getByRole("menuitem", { name: /rename/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("pressing the sidebar switch toggles its announced state both ways", async ({ page }) => {
  await open(page, "C1", session);
  await toggle(page).press("Space");
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  await toggle(page).press("Enter");
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
});

test("the standalone editor keeps a route back to local files", async ({ page }) => {
  await open(page, "C9", session);
  await toggle(page).click();
  await act(page, "local").click();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "local");
  await expect(act(page, "local-folder", "folder-launch")).toBeVisible();
});

test("project tree names and expansion state remain distinct", async ({ page }) => {
  await open(page, "C1", session);
  const project = page.getByRole("treeitem", { name: "MO product launch", exact: true });
  await expect(project).toHaveAttribute("aria-expanded", "true");
  await act(page, "toggle-project", "folder-launch").click();
  await expect(project).toHaveAttribute("aria-expanded", "false");
});

test("Home keeps file-specific toolbar actions out of the tab order", async ({ page }) => {
  await open(page, "C9", session);
  await expect(act(page, "save", "file-plan")).toBeVisible();
  await act(page, "home").click();
  await expect(page.locator('.dx-source-header-actions [data-act="save"]:visible')).toHaveCount(0);
  await expect(page.locator('tr[data-act="open-local"]').first()).toBeVisible();
});

test("a recent file can be opened from both its table row and the local folder", async ({ page }) => {
  await open(page, "C1", session);
  const recent = page.locator('tr[data-act="open-local"]').first();
  const id = await recent.getAttribute("data-id");
  await recent.press("Enter");
  await expect(act(page, "open-tab", id!)).toHaveAttribute("aria-selected", "true");
  await act(page, "local").click();
  await act(page, "local-folder", "folder-launch").click();
  await page.locator('#dx-local-results [data-act="open-local"][data-id="file-plan"]').press("Enter");
  await expect(act(page, "open-tab", "file-plan")).toHaveAttribute("aria-selected", "true");
});
