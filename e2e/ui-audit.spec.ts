/**
 * S0's smoke test: proves the audit harness itself works before eight sessions
 * build three hours of findings on top of it.
 *
 * It asserts the fixture reaches all ten shell combinations and that the data
 * each session was promised is actually there. It deliberately asserts nothing
 * about how anything *looks* — that is the sessions' job, and a harness test
 * that also grades the UI would fail for two unrelated reasons.
 *
 * Needs the fixture server: `preview_start ui-audit`, or
 * `npx vite --port 3100 --strictPort` in this directory.
 */

import { expect, test } from "@playwright/test";

import { capture, COMBINATIONS, open } from "./ui-audit-helpers";

const SESSION = { session: "S0" };

test.describe("UI audit harness", () => {
  test("reaches all ten shell combinations with the data each one needs", async ({ page }) => {
    const expected = {
      C1: ["home"], C2: ["home", "compact"], C3: ["local"],
      C4: ["assets", "with-chat"], C5: ["editor", "with-chat"],
      C6: ["editor", "compact", "with-chat", "chat-right"],
      C7: ["editor", "compact", "focus"],
      C8: ["assets", "with-chat", "workspace-closed"],
      C9: ["editor", "compact"], C10: ["settings"],
    };

    for (const combination of COMBINATIONS) {
      // Some axes are persisted preferences, so start each scenario with a new profile state.
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await open(page, combination, SESSION);
      const layout = await page.locator("#dx-workspace").evaluate((element) =>
        ["compact", "with-chat", "chat-right", "focus", "workspace-closed"]
          .filter((axis) => element.classList.contains(`dx-${axis}`)));
      expect([await page.locator("#shell").getAttribute("data-page"), ...layout], combination)
        .toEqual(expected[combination]);
      if (combination === "C7") {
        await expect(page.locator("#dx-conversation")).toBeHidden();
        await expect(page.locator('[data-act="toggle-focus"]')).toBeVisible();
      }
      await capture(page, combination, "workspace", SESSION);
    }
  });

  test("serves the awkward fixture the sessions were promised", async ({ page }) => {
    await open(page, "C3", SESSION);
    const folder = (id: string) => page.locator(`[data-act="local-folder"][data-id="${id}"]`);
    await expect(folder("folder-long")).toContainText("二〇二六年第三季度");
    await folder("folder-bulk").click();
    await expect(page.locator('#dx-local-results [data-act="open-local"]')).toHaveCount(45);
    await folder("").click();
    await folder("folder-empty").click();
    await expect(page.locator("#dx-local-results .dx-empty")).toBeVisible();
    await open(page, "C9", SESSION);
    await expect(page.locator('[data-act="open-tab"]')).toHaveCount(7);
  });

  test("renders the mandatory-update page on demand", async ({ page }) => {
    await page.goto("/?forceUpdate=downloading");
    await expect(page.locator(".force-update-title, h1")).toBeVisible();
    // No shell behind it: this page replaces the application, it does not
    // appear beside it (UpdateGate).
    await expect(page.locator("#shell")).toHaveCount(0);
  });

  test("gives a production build nothing, whatever the URL says", async ({ page }) => {
    // The dev server is a development build, so the fixture is on here by
    // design; the production branch is asserted in src/shell/dev/fixture.test.ts.
    // What this checks is the other half: that without the parameter, the
    // browser still gets the empty preview workspace and not the fixture.
    await page.goto("/");
    await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true");
    await expect(page.locator("#shell")).toHaveAttribute("data-page", "home");
    await expect(page.locator('[data-act="open-local"], [data-act="open-tab"]')).toHaveCount(0);
  });
});
