import { expect, test, type Page } from "@playwright/test";
import { COMBINATIONS } from "../ui-audit-helpers";

async function geometry(page: Page) {
  return page.evaluate(() => Object.fromEntries([
    "#dx-global-controls", "#dx-sidebar", "#dx-conversation", "#dx-content", ".dx-document-tabs",
    ".dx-home-composer", ".dx-home-recent", ".dx-local-files", ".dx-settings-layout", ".dx-dex",
  ].map(selector => {
    const el = document.querySelector(selector);
    if (!el) return [selector, null];
    const rect = el.getBoundingClientRect();
    return [selector, [rect.x, rect.y, rect.width, rect.height].map(Math.round)];
  })));
}

for (const combination of COMBINATIONS) {
  test(`${combination} agrees with the 1.x workspace layout`, async ({ page, context }, info) => {
    const reference = await context.newPage();
    const query = `/?shellFixture=1&shell=${combination}`;
    for (const [current, url] of [[reference, `http://127.0.0.1:43111${query}`], [page, query]] as const) {
      await current.clock.setFixedTime(new Date("2026-10-01T12:00:00Z"));
      await current.emulateMedia({ reducedMotion: "reduce" });
      await current.goto(url);
      await expect(current.locator("#shell")).toHaveAttribute("data-loaded", "true");
      await current.evaluate(async () => { await document.fonts.ready; });
      await info.attach(current === reference ? "1.x" : "2.0", {
        body: await current.screenshot({ animations: "disabled" }), contentType: "image/png",
      });
    }
    const expected = await geometry(reference);
    for (const key of ["#dx-global-controls", "#dx-sidebar", "#dx-content"]) {
      expect(expected[key], `1.x reference is missing ${key}`).not.toBeNull();
    }
    expect(await geometry(page)).toEqual(expected);
  });
}
