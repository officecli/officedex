import { expect, type Page } from "@playwright/test";

const EDGE_BOTTOM_CLEARANCE = 2;

export async function expectStageEdge(page: Page) {
  const stage = page.locator(".dx-editor-wrapper:visible");
  const stroke = stage.locator(":scope > .shell-attention svg > g > rect").first();
  await expect(stroke).toBeVisible();
  await expect(stroke).toHaveAttribute("rx", "0");
  await expect.poll(async () => {
    const [bounds, light] = await Promise.all([stage.boundingBox(), stroke.boundingBox()]);
    if (!bounds || !light) return Infinity;
    return Math.max(Math.abs(bounds.x - light.x), Math.abs(bounds.y - light.y),
      Math.abs(bounds.x + bounds.width - light.x - light.width),
      Math.abs(bounds.y + bounds.height - EDGE_BOTTOM_CLEARANCE - light.y - light.height));
  }).toBeLessThan(0.5);
}
