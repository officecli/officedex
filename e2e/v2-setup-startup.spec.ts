import { test, expect } from "./support/v2-desktop";

test("the workspace opens without a setup error when the Host has no wizard", async ({ page, hostRequest }) => {
  const stages: number[] = [];
  page.on("response", response => {
    if (new URL(response.url()).pathname === "/v1/setup/window") stages.push(response.status());
  });
  const setupResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/v1/setup");
  await page.reload();
  const setup = await setupResponse;
  expect(setup.status()).toBe(200);
  expect(await hostRequest("GET", "/v1/setup")).toBeNull();
  await expect(page.locator("#dx-sidebar")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("officedex:open-setup", { detail: "defaults" })));
  await expect(page.getByText("The setup guide is unavailable in this version.")).toBeVisible();
  await expect(page.getByText(/Local Host request failed/)).toHaveCount(0);
  expect(stages).toEqual([]);
});
