import { expect, test, type Page } from "@playwright/test";
import { open, expectNoClip } from "../ui-audit-helpers";

const session = { session: "S2" };
const menu = (page: Page) => page.getByRole("menu");
const dialog = (page: Page) => page.getByRole("dialog");
const projectMenu = (page: Page) => page.locator('[data-act="project-menu"][data-id="folder-launch"]');
async function rename(page: Page) {
  await open(page, "C1", session);
  await projectMenu(page).click();
  await menu(page).getByRole("menuitem", { name: "Rename" }).click();
  await expect(dialog(page)).toBeVisible();
}
async function dex(page: Page) {
  await open(page, "C9", session);
  const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true });
  if (await notice.isVisible()) await notice.click();
  await page.locator("button.dx-dex").click();
  const panel = page.locator(".dx-dex-panel");
  await expect(panel).toBeVisible();
  await panel.evaluate(async node => { await Promise.all(node.getAnimations().map(a => a.finished)); });
  return panel;
}
test.afterEach(async ({ page }, info) => {
  await info.attach("overlays", { body: await page.screenshot(), contentType: "image/png" });
});

test("project menus can be reached from home, editor and assets", async ({ page }) => {
  for (const combo of ["C1", "C4", "C5"] as const) {
    await open(page, combo, session);
    await projectMenu(page).click();
    await expectNoClip(page, '[role="menu"]');
    await menu(page).getByRole("menuitem", { name: "Rename" }).click();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
  }
});
test("settings opens in the main column from a narrow sidebar", async ({ page }) => {
  await open(page, "C2", session);
  await page.locator('[data-act="toggle-sidebar"]').click();
  await page.locator('#dx-sidebar [data-act="settings"]').click();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "settings");
  await expect(page.locator("#dx-content .dx-settings-layout")).toBeVisible();
  await expect(menu(page)).toHaveCount(0);
});
test("the new document picker fits beside its Local trigger", async ({ page }) => {
  await open(page, "C1", session);
  await page.locator('#dx-sidebar [data-act="local"]').click();
  await page.locator('.dx-local-page [data-act="new-file"]').click();
  await expectNoClip(page, ".dx-new-popover");
  await expect(dialog(page).locator('[data-act="create-local"]')).toHaveCount(4);
});
test("project scope, model choices and context can be opened from the Home composer", async ({ page }) => {
  await open(page, "C1", session);
  await page.locator('[data-act="home-project-picker"]').click();
  await expect(menu(page).getByText("MO product launch")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator('[data-act="model-picker"]:visible').click();
  await expectNoClip(page, ".dx-menu");
  await page.keyboard.press("Escape");
  await page.locator('[data-act="context"]:visible').click();
  await expect(dialog(page)).toBeVisible();
});
test("file options are outside the horizontally scrolled tab strip", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  await open(page, "C5", session);
  await page.getByRole("tab").last().click();
  await page.locator('.dx-source-header-actions [data-act="file-menu"]').click();
  await expectNoClip(page, '[role="menu"]');
  expect(await menu(page).evaluate(node => !node.closest('[role="tablist"]'))).toBe(true);
});
test("a sidebar menu fits its viewport and closes when its anchor scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  await open(page, "C1", session);
  await projectMenu(page).click();
  const scroller = page.locator(".dx-sidebar-scroll");
  await expectNoClip(page, '[role="menu"]');
  const before = await scroller.evaluate(el => el.scrollTop);
  await scroller.evaluate(el => el.scrollBy(0, el.scrollTop > 0 ? -100 : 100));
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).not.toBe(before);
  await expect(menu(page)).toHaveCount(0);
});
test("keyboard users can traverse and dismiss a menu", async ({ page }) => {
  await open(page, "C1", session);
  await projectMenu(page).press("Enter");
  await page.keyboard.press("ArrowDown");
  expect(await menu(page).evaluate(el => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(projectMenu(page)).toBeFocused();
});
test("Escape cancels folder rename without altering the title", async ({ page }) => {
  await rename(page);
  await dialog(page).getByRole("textbox").fill("discard this rename");
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator('[data-act="toggle-project"][data-id="folder-launch"]')).toHaveText("MO product launch");
});
test("a save notice and file menu leave the active document accessible", async ({ page }) => {
  await open(page, "C9", session);
  await page.locator('[data-act="save"]:visible').click();
  const saved = page.locator(".od-toast-slot:not([data-exiting]) .od-toast").filter({ hasText: "Saved" });
  await expect(saved).toBeVisible();
  await page.locator('.dx-source-header-actions [data-act="file-menu"]').click();
  await menu(page).getByRole("menuitem", { name: "Details", exact: true }).click();
  await expect(dialog(page).filter({ hasText: "Details" })).toBeVisible();
  await expect(saved).toBeVisible();
  await expect(page.getByRole("tab", { selected: true })).toBeVisible();
});
test("the default Dex panel leaves the tab strip available", async ({ page }) => {
  const panel = await dex(page);
  const tabs = await page.getByRole("tablist").boundingBox();
  expect((await panel.boundingBox())!.y).toBeGreaterThanOrEqual(tabs!.y + tabs!.height);
  await expectNoClip(page, ".dx-dex-panel");
});
test("file actions open above a visible Dex panel", async ({ page }) => {
  await dex(page);
  await page.locator('.dx-source-header-actions [data-act="file-menu"]').click();
  await menu(page).getByRole("menuitem", { name: "Details" }).click();
  await expect(dialog(page)).toBeVisible();
});
for (const placement of ["floating", "home"] as const) {
  test(`mention options are visible and selectable in the ${placement} composer`, async ({ page }) => {
    if (placement === "floating") await dex(page);
    else await open(page, "C1", session);
    const draft = page.locator("textarea[data-draft]:visible");
    await draft.pressSequentially("@");
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expectNoClip(page, ".dx-mention-menu");
    await list.getByRole("option").first().click();
    await expect(list).toBeHidden();
  });
}
test("custom model setup opens as a modal above settings", async ({ page }) => {
  await open(page, "C10", { ...session, params: { section: "models" } });
  await page.locator('[data-act="add-model"]').click();
  await expect(dialog(page)).toHaveAccessibleName(/model/i);
  expect(await dialog(page).evaluate(el => el.matches(":modal"))).toBe(true);
});
test("an icon tooltip follows its anchor and disappears when focus moves", async ({ page }) => {
  await open(page, "C5", session);
  await page.locator('[data-act="home"]').hover();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await expectNoClip(page, '[role="tooltip"]');
  await page.mouse.move(650, 350);
  await expect(page.getByRole("tooltip")).toBeHidden();
});
test("the rename modal receives focus and dismisses from its close control", async ({ page }) => {
  await rename(page);
  await expect(dialog(page).getByRole("textbox")).toBeFocused();
  await expectNoClip(page, "dialog[open]");
  await dialog(page).getByRole("button", { name: "Close dialog" }).click();
  await expect(dialog(page)).toBeHidden();
});
test("a saved-file notice leaves the active tab available for keyboard navigation", async ({ page }) => {
  await open(page, "C9", session);
  await page.locator('[data-act="save"]:visible').click();
  await expect(page.locator(".od-toast").filter({ hasText: "Saved" })).toBeVisible();
  const tab = page.getByRole("tab", { selected: true });
  await tab.press("ArrowRight");
  await expect(page.getByRole("tab").nth(1)).toBeFocused();
});

test("archive toast opens on the right in a dark palette and can restore a project", async ({ page }) => {
  await open(page, "C1", session);
  const project = page.locator('#dx-sidebar [data-act="toggle-project"][data-id="folder-launch"]');
  await expect(project).toBeVisible();
  await projectMenu(page).click();
  await menu(page).getByRole("menuitem", { name: "Archive", exact: true }).click();
  await expect(project).toHaveCount(0);

  const notification = page.getByRole("status").filter({ hasText: "Project archived" });
  await expect(notification).toHaveCSS("background-color", "rgb(37, 42, 48)");
  await expect(notification).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(page.locator(".od-toast-host")).toHaveCSS("right", "16px");
  await expectNoClip(page, ".od-toast");
  await notification.getByRole("button", { name: "Undo" }).click();
  await expect(project).toBeVisible();
  await expect(notification).toHaveCount(0);
});
