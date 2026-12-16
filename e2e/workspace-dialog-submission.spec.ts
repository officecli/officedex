import { chooseWorkspaceValue, previewWorkspaceTheme } from "./support/workspace-choice";
import { expect, test } from "./support/v2-desktop";

test("new project dialogs keep their field and keyboard focus in both themes and languages", async ({ page, app }, info) => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(810, 650));
  await page.locator('[data-act="settings"]').click();
  for (const theme of ["light", "dark"] as const) {
    await previewWorkspaceTheme(page, theme);
    for (const locale of ["en", "zh"]) {
      await chooseWorkspaceValue(page.locator('[data-pref="language"]'), locale);
      const opener = page.locator('[data-act="new-project"]');
      await opener.focus();
      await page.keyboard.press("Enter");
      const modal = page.getByRole("dialog");
      const input = modal.getByRole("textbox");
      await expect(input).toBeFocused();
      await input.fill("Quarterly sales");
      const bounds = await modal.boundingBox();
      expect(bounds?.width).toBeLessThanOrEqual(450);
      expect(bounds!.x).toBeGreaterThan(0);
      await info.attach(`modal-${theme}-${locale}`, { body: await page.screenshot(), contentType: "image/png" });
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
  }
});

test("project creation keeps the draft and locks every dismiss path until the Host replies", async ({ page, hostRequest }) => {
  let attempts = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/v1/folders", async route => {
    if (route.request().method() !== "POST") return route.continue();
    if (++attempts === 1) {
      await pending;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Please retry" }) });
    }
    return route.continue();
  });
  const opener = page.locator('[data-act="new-project"]');
  await opener.click();
  const modal = page.locator("#dx-modal");
  const field = modal.getByRole("textbox");
  const name = "Modal retry project";
  await field.fill(name);
  await page.mouse.click(3, 96);
  await expect(field).toHaveValue(name);
  await field.press("Enter");
  try {
    await expect(modal).toHaveAttribute("aria-busy", "true", { timeout: 5000 });
    await expect.poll(() => attempts, { timeout: 5000 }).toBe(1);
    await expect(modal.locator("[data-act=modal-close]:disabled")).toHaveCount(2);
    await field.press("Enter");
    await page.keyboard.press("Escape");
    await page.mouse.click(3, 96);
    await expect(modal).toBeVisible();
    expect(attempts).toBe(1);
  } finally { release(); }
  await expect(modal.getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue(name);
  await field.press("Enter");
  await expect(modal).toHaveCount(0);
  expect(attempts).toBe(2);
  const folders = await hostRequest<Array<{ name: string }>>("GET", "/v1/folders");
  expect(folders.filter(folder => folder.name === name)).toHaveLength(1);
});
