import { chooseWorkspaceValue } from "../support/workspace-choice";
import { expect, test, type Page } from "@playwright/test";
import { acknowledgeUsageNotice, open, expectNoClip } from "../ui-audit-helpers";

const session = { session: "S7" };
const sections = ["general", "files", "models", "permissions", "notifications", "account", "license", "about"];
const nav = (page: Page, id: string) => page.locator(`.dx-settings-nav [data-id="${id}"]`);
const pref = (page: Page, id: string) => page.locator(`[data-act="preference-toggle"][data-id="${id}"]`);

async function settings(page: Page) {
  await open(page, "C10", session);
  await expect(nav(page, "general")).toHaveAttribute("aria-current", "page");
}

async function modelDialog(page: Page) {
  await settings(page);
  await nav(page, "models").click();
  await page.locator('[data-act="add-model"]').click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test.afterEach(async ({ page }, info) => {
  await info.attach("settings", { body: await page.screenshot(), contentType: "image/png" });
});

test("all settings sections identify the selected page and render their controls", async ({ page }) => {
  await settings(page);
  for (const section of sections) {
    await nav(page, section).click();
    await expect(nav(page, section)).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".dx-settings-content")).toContainText(/\S/);
    expect(await page.locator(".dx-settings-content :is(button, input, select)").count()).toBeGreaterThan(0);
  }
});

test("expanded and compact Home lead to a readable settings layout", async ({ page }) => {
  for (const combination of ["C1", "C2"] as const) {
    await open(page, combination, session);
    if (combination === "C2") await page.locator('[data-act="toggle-sidebar"]').click();
    await page.locator('#dx-sidebar [data-act="settings"]').click();
    await expect(page.locator("#shell")).toHaveAttribute("data-page", "settings");
    await expectNoClip(page, ".dx-settings-nav button");
    await expect(page.locator(".dx-settings-content")).toBeInViewport();
  }
});

test("turning off Enter to send allows a multiline draft in the home composer", async ({ page }) => {
  await settings(page);
  await expect(pref(page, "enterSends")).toBeChecked();
  await pref(page, "enterSends").click();
  await expect(pref(page, "enterSends")).not.toBeChecked();
  await page.locator('[data-act="home"]').click();
  const draft = page.locator("textarea[data-draft]:visible");
  await draft.fill("first");
  await draft.press("End");
  await draft.press("Enter");
  await draft.pressSequentially("second");
  await expect(draft).toHaveValue("first\nsecond");
});

test("the model configuration dialog is readable and retains keyboard focus", async ({ page }) => {
  const dialog = await modelDialog(page);
  await expect(dialog).toHaveAccessibleName(/\S/);
  expect(await dialog.evaluate(el => el.matches(":modal"))).toBe(true);
  await page.locator('[data-act="add-model"]').evaluate(el => el.focus());
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    // Chromium includes its address bar in the cycle. Workspace controls
    // behind the dialog must never receive the key.
    expect(await dialog.evaluate(el => el.contains(document.activeElement) ||
      (!document.hasFocus() && document.activeElement === document.body))).toBe(true);
  }
  await dialog.getByRole("button").first().focus();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-act="add-model"]')).toBeFocused();
});

test("reducing motion updates the live workspace and its Dex animation", async ({ page }) => {
  await settings(page);
  await pref(page, "reduced").click();
  await expect(page.locator("#shell")).toHaveClass(/dx-reduced/);
  await page.locator('[data-act="home"]').click();
  await page.locator('[data-act="open-local"]:visible').first().click();
  await acknowledgeUsageNotice(page);
  const dex = page.locator("button.dx-dex");
  await dex.click();
  const panel = page.locator(".dx-dex-panel");
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el => el.getAnimations().length)).toBe(0);
});

test("reviewing file access from permissions explains the workspace boundary", async ({ page }) => {
  await settings(page);
  await nav(page, "permissions").click();
  await page.locator('[data-act="permissions"]').click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/files|workspace|folder/i);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("the model dialog resolves the shell font and uses a visible text colour", async ({ page }, info) => {
  const dialog = await modelDialog(page);
  const style = await dialog.evaluate(el => {
    const shell = getComputedStyle(document.querySelector("#shell")!);
    const dialog = getComputedStyle(el);
    return { shellFont: shell.fontFamily, dialogFont: dialog.fontFamily, textColour: dialog.color };
  });
  expect(style.dialogFont).toBe(style.shellFont);
  expect(style.textColour).not.toBe("rgba(0, 0, 0, 0)");
  await info.attach("computed-style", { body: JSON.stringify(style), contentType: "application/json" });
});

test("a model dialog fits the minimum desktop viewport in both themes", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  for (const theme of ["light", "dark"]) {
    await modelDialog(page);
    await page.keyboard.press("Escape");
    await nav(page, "general").click();
    await chooseWorkspaceValue(page.locator('[data-pref="theme"]'), theme);
    await nav(page, "models").click();
    await page.locator('[data-act="add-model"]').click();
    await expectNoClip(page, '[role="dialog"], dialog[open]');
    await page.keyboard.press("Escape");
  }
});

test("motion preference survives navigation between settings sections", async ({ page }) => {
  await settings(page);
  await pref(page, "reduced").click();
  await nav(page, "about").click();
  await nav(page, "general").click();
  await expect(pref(page, "reduced")).toBeChecked();
  await pref(page, "reduced").click();
  await expect(page.locator("#shell")).not.toHaveClass(/dx-reduced/);
});

test("the working conversation has one pointer-transparent attention surface", async ({ page }) => {
  await open(page, "C5", { ...session, params: { canvasChrome: "doc" } });
  const attention = page.locator(".shell-attention");
  await expect(attention).toHaveCount(1);
  await expect(attention).toHaveCSS("pointer-events", "none");
  await expect(page.locator('[data-act="open-tab"][aria-selected="true"]')).toBeVisible();
});
