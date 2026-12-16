import type { Page } from "@playwright/test";

export function desktopLanguageArgs() {
  const language = process.env.OFFICEDEX_E2E_LANG ?? (process.platform === "win32" ? "en-US" : "");
  return language ? [`--lang=${language}`] : [];
}

export async function acceptUsageNotice(page: Page) {
  const accept = page.locator(".shell-usage-notice").getByRole("button", { name: /^(Got it|知道了)$/ });
  if (await accept.isVisible()) await accept.click();
}
