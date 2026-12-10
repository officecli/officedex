import { expect, test } from "./support/v2-desktop";

test("workspace choices use the themed list and return keyboard focus", async ({ page }, info) => {
  await page.locator("#dx-sidebar [data-act=settings]").click();
  const language = page.getByRole("combobox", { name: "Language" });
  expect(await language.evaluate(node => node.tagName)).toBe("BUTTON");
  await language.click();
  const languages = page.getByRole("listbox", { name: "Language" });
  await expect(languages.getByRole("option")).toHaveCount(6);
  await expect(languages.getByRole("option", { selected: true })).toHaveText("English");
  await page.screenshot({ path: info.outputPath("language-menu.png") });
  await languages.getByRole("option", { name: "简体中文" }).click();
  const locale = page.locator("[data-pref=language]");
  await expect(locale).toHaveText("简体中文");
  await locale.click();
  await page.getByRole("listbox").getByRole("option", { name: "English" }).click();
  const theme = page.locator("[data-pref=theme]");
  await theme.click();
  const list = page.getByRole("listbox");
  await expect(list.getByRole("option", { name: "Light" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("appearance-light.png") });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(theme).toBeFocused();
  await expect(theme).toHaveAttribute("value", "light");
  await theme.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator("#shell")).toHaveAttribute("data-theme", "dark");
  await expect(theme).toBeFocused();
  await theme.click();
  await expect(list.getByRole("option", { selected: true })).toHaveText("Dark");
  await page.screenshot({ path: info.outputPath("appearance-dark.png") });
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Connections & permissions" }).click();
  await page.getByRole("button", { name: "Add server" }).click();
  const modal = page.getByRole("dialog", { name: "Add server" });
  const transport = modal.getByRole("combobox", { name: "Transport" });
  await transport.click();
  await expect(modal.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(transport).toBeFocused();
  await transport.click();
  await modal.getByRole("listbox").getByRole("option", { name: "HTTP" }).click();
  await expect(modal.getByRole("textbox", { name: "Server URL" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  await page.locator("#dx-sidebar [data-act=account]").click();
  const opener = page.locator("[data-act=sign-in]");
  await opener.click();
  const account = page.locator("dialog.shell-account");
  await expect(account).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(account.locator(".shell-account-back")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(account.locator("button:enabled").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("copy path reports the clipboard outcome and local sorting uses the shared list", async ({ page, openFixture }) => {
  const file = await openFixture("qa26/original.docx");
  await page.locator("#dx-sidebar [data-act=local]").click();
  await page.locator("[data-local-sort]").click();
  await page.getByRole("listbox").getByRole("option", { name: "Name" }).click();
  await expect(page.locator("[data-local-sort]")).toHaveAttribute("value", "name");
  await page.locator(`[data-act=file-menu][data-id="${file.id}"]`).click();
  await page.getByRole("menuitem", { name: "Details" }).click();
  const copy = page.getByRole("button", { name: "Copy path" });
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async () => { throw new Error("Clipboard unavailable"); } },
  }));
  await copy.click();
  await expect(page.getByText("Copy failed", { exact: true })).toBeVisible();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async (path: string) => { document.body.dataset.testCopiedPath = path; } },
  }));
  await copy.click();
  await expect(page.getByText("Path copied", { exact: true })).toBeVisible();
  expect(await page.locator("body").getAttribute("data-test-copied-path")).toContain(file.name);
});

test("diagnostic explanations are visible inside the modal on hover and focus", async ({ page }) => {
  await page.route("**/v1/support/runs?*", route => route.fulfill({ json: [
    { id: "run-test-id", workflow: "agent.test", status: "completed" },
    { id: "old-test-id", workflow: "legacy.test", status: "completed" },
  ] }));
  await page.locator("#dx-sidebar [data-act=settings]").click();
  await page.getByRole("button", { name: "About & support" }).click();
  await page.locator("[data-act=diagnostics]").click();
  const dialog = page.locator("#dx-modal");
  await dialog.getByRole("button", { name: /show history/i }).click();
  for (const target of await dialog.locator(".shell-settings-runtime-run [data-tooltip]").all()) {
    const explanation = await target.getAttribute("data-tooltip");
    await target.hover();
    await expect(dialog.getByRole("tooltip")).toHaveText(explanation!);
    await target.focus();
    await expect(target).toHaveAccessibleDescription(explanation!);
  }
  await expect(dialog.locator(".shell-settings-runtime-run [data-tooltip]")).toHaveCount(4);
});
