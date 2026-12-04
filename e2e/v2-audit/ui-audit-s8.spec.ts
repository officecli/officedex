import { expect, test, type Page } from "@playwright/test";
import { open } from "../ui-audit-helpers";

const session = { session: "S8" };
const act = (page: Page, name: string) => page.locator(`[data-act="${name}"]`);
test.afterEach(async ({ page }, info) => {
  await info.attach("edge-state", { body: await page.screenshot(), contentType: "image/png" });
});
test("first launch has no personal data and offers creation and open-from-disk", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true");
  await expect(page.locator(".dx-home .dx-empty")).toBeVisible();
  await expect(page.locator(".dx-home [data-act=create-local]")).toHaveCount(4);
  await expect(act(page, "open-local")).toHaveCount(0);
  await act(page, "local").click();
  await expect(page.locator("#dx-local-results .dx-empty")).toBeVisible();
  await expect(page.locator("#dx-local-results [data-act=open-picker]")).toBeVisible();
});
test("informational highlights are named and their images load", async ({ page }) => {
  await open(page, "C1", session);
  const cards = page.locator(".dx-highlight");
  expect(await cards.count()).toBeGreaterThan(1);
  for (const card of await cards.all()) {
    await expect(card).toHaveAccessibleName(/\S/);
    const image = card.locator("img");
    await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
});
test("dictation without a speech recognizer explains its availability", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "SpeechRecognition");
    Reflect.deleteProperty(window, "webkitSpeechRecognition");
  });
  await open(page, "C1", session);
  await act(page, "voice").click();
  await expect(page.locator("#dx-notice, .od-toast-host").filter({ hasText: /dictat|speech|voice/i }).first()).toBeVisible();
  await expect(page.locator(".dx-home textarea")).toBeEmpty();
});
test("permissions can be reviewed without editing or publishing a document", async ({ page }) => {
  await open(page, "C10", { ...session, params: { section: "permissions" } });
  await act(page, "permissions").click();
  await expect(page.getByRole("dialog")).toContainText(/file|folder/i);
  await page.keyboard.press("Escape");
  await expect(page.locator(".dx-settings-content")).toBeVisible();
});
test("Share opens a local copy dialog only for an active file", async ({ page }) => {
  await open(page, "C1", { ...session, params: { workspace: "empty" } });
  await expect(act(page, "share")).toHaveCount(0);
  await open(page, "C9", session);
  await act(page, "share").click();
  await expect(page.getByRole("dialog")).toContainText(/copy/i);
  await expect(page.getByRole("dialog").locator('[data-act="export"]')).toHaveAttribute("data-id", "file-plan");
});
test("sidebar Settings has a real page in expanded and compact layouts", async ({ page }) => {
  for (const combo of ["C1", "C2"] as const) {
    await open(page, combo, session);
    if (combo === "C2") await act(page, "toggle-sidebar").hover();
    await page.locator('#dx-sidebar [data-act="settings"]').click();
    await expect(page.locator(".dx-settings-nav button[aria-current=page]")).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});
test("hidden navigation cannot receive a drop intended for the content", async ({ page }) => {
  await open(page, "C9", session);
  await expect(page.locator("#dx-sidebar")).toHaveAttribute("inert", "");
  const intercepted = await page.locator("#dx-content").evaluate(el => {
    const box = el.getBoundingClientRect();
    return Boolean(document.elementFromPoint(box.left + 8, box.top + box.height / 2)?.closest("#dx-sidebar"));
  });
  expect(intercepted).toBe(false);
});
test("dragging a document tab onto another tab changes its position", async ({ page }) => {
  await open(page, "C9", session);
  const items = page.locator("[data-tab]");
  const order = () => items.evaluateAll(nodes => nodes.map(el => el.getAttribute("data-tab")));
  const before = await order();
  await items.nth(0).dragTo(items.nth(2));
  const after = await order();
  expect(after).not.toEqual(before);
  expect(after.slice().sort()).toEqual(before.slice().sort());
  await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("data-id", before[0]!);
});
test("the recent file list keeps its rows after a drag outside the table", async ({ page }) => {
  await open(page, "C1", session);
  const rows = page.locator(".dx-home-recent tr[data-row]");
  const names = await rows.allTextContents();
  await rows.first().dragTo(page.locator(".dx-home h1"));
  expect(await rows.allTextContents()).toEqual(names);
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "home");
});
test("dropping a tab outside the strip leaves all file identities intact", async ({ page }) => {
  await open(page, "C5", session);
  const ids = () => page.locator("[data-tab]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-tab")));
  const before = await ids();
  await page.locator("[data-tab]").first().dragTo(page.locator("#dx-sidebar"));
  expect(await ids()).toEqual(before);
});
