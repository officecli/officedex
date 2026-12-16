import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoClip, open } from "../ui-audit-helpers";

const session = "batch-1-controls";

async function screenshot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}

test("avatar selection follows keyboard focus and leaves the group with Tab", async ({ page }, info) => {
  await open(page, "C10", { session, params: { section: "account" } });
  await page.locator('[data-act="avatar-picker"]').click();
  const dialog = page.getByRole("dialog", { name: "Choose your avatar" });
  const group = dialog.getByRole("radiogroup", { name: "Dex avatars" });
  const radios = group.getByRole("radio");
  const first = radios.first();
  const last = radios.last();
  await expect(radios).toHaveCount(6);
  await expect(first).toBeChecked();
  await expect(group.locator('[tabindex="0"]')).toHaveCount(1);

  await first.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(last).toBeFocused();
  await expect(last).toBeChecked();
  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  await expect(first).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(dialog.locator(".dx-form-actions [data-act=modal-close]")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(first).toBeFocused();

  const second = radios.nth(1);
  await second.focus();
  await page.keyboard.press("Space");
  await expect(second).toBeChecked();
  await expect(group.locator('[tabindex="0"]')).toHaveCount(1);
  await expectNoClip(page, ".dx-avatar-options");
  await screenshot(page, info, "avatar-keyboard-focus");
});

for (const width of [1280, 620]) {
  test(`outer controls keep their type and fit at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, "C10", { session, params: { nav: width === 1280 ? "expanded" : "collapsed" } });
    const setting = page.locator('[data-pref="language"]');
    await expect(setting).toHaveCSS("font-size", "13px");
    await expect(setting).toHaveCSS("line-height", "20px");
    await expect(setting).toHaveCSS("height", "36px");
    await expect(setting.locator("xpath=ancestor::div[contains(@class,'dx-setting-row')]")).toHaveCSS("padding-top", "16px");
    await expectNoClip(page, '[data-pref="language"]');
    await screenshot(page, info, `settings-${width}`);

    await open(page, width === 1280 ? "C1" : "C2", { session });
    if (width === 1280) {
      const heading = page.locator("#dx-sidebar .dx-project-library-link");
      await expect(heading).toHaveCSS("font-size", "12px");
      await expect(heading).toHaveCSS("line-height", "18px");
    }
    await page.locator(".dx-home [data-act=model-picker]").click();
    const menu = page.getByRole("menu");
    const choice = menu.getByRole("menuitemradio").first();
    await expect(choice).toHaveCSS("font-size", "13px");
    await expect(choice).toHaveCSS("line-height", "20px");
    await expectNoClip(page, ".dx-menu");
    await screenshot(page, info, `model-menu-${width}`);

    await open(page, "C1", { session, params: { page: "local", nav: "collapsed" } });
    const search = page.locator(".dx-local-search input");
    await expect(search).toHaveCSS("font-size", "13px");
    await expect(search).toHaveCSS("line-height", "20px");
    await expectNoClip(page, ".dx-local-search");
  });
}
