import type { Locator, Page } from "@playwright/test";

// Exercise the retained CSS without exposing a theme switch in the product.
export async function previewWorkspaceTheme(page: Page, theme: "light" | "dark") {
  await page.locator("#shell").evaluate((shell, value) => shell.setAttribute("data-theme", value), theme);
}

export async function chooseWorkspaceValue(trigger: Locator, value: string) {
  await trigger.click();
  await trigger.page().getByRole("listbox").locator(`[role="option"][data-value="${value}"]`).click();
}
