import type { Locator } from "@playwright/test";

export async function chooseWorkspaceValue(trigger: Locator, value: string) {
  await trigger.click();
  await trigger.page().getByRole("listbox").locator(`[role="option"][data-value="${value}"]`).click();
}
