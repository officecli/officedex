/**
 * Wave 3, track H — the canvas contract.
 *
 * Five findings (S4-002, S4-003, S4-009, S4-010, S6-015) with one cause: the
 * shell and the editor mounted inside it had no way to tell each other anything.
 * The floating presence placed itself against the viewport and landed on the
 * sheet tab strip; `App` drew a status bar over three editors that each draw
 * one; and nothing told a mounted runtime which language to speak.
 *
 * This file is the fence around the two channels that fixed it
 * (`src/shell/editor/canvasSurface.ts`, `…/canvasLocale.ts`), and it asserts the
 * *absence* case as hard as the presence case. A channel whose silent default is
 * wrong is worse than no channel at all: `createShellCanvas()` returns null in
 * every browser, so silence is the common path, and it has to mean "behave
 * exactly as before".
 *
 * ── What r10 moved ─────────────────────────────────────────────────────────
 *
 * Both channels are unchanged. Their consumers are not:
 *
 *  - The floating presence panel and its dock are gone. Dex is the floating
 *    agent affordance now (a 42px bubble over the document), and it keeps off
 *    the editor's bottom controls from its own `editorKind` rather than from
 *    this channel — so the presence-placement cases went with the panel.
 *  - The shell draws no status bar at all: `--shell-statusbar-h` is 0px for
 *    good. So "the editor's status bar takes the shell's place" is no longer a
 *    decision the shell makes each time; what survives is that there is never a
 *    second row, whatever an editor reports.
 *  - The attention border frames the whole Office editor, including its ribbon
 *    and footer. The chrome channel still reports those strips for layout.
 *
 * **No `test.skip`, conditional or otherwise.** `e2e/ui-audit-s4.spec.ts` is 30
 * cases gated on `S4_BRIDGE`; run without it they print `30 skipped` and exit 0,
 * which reads like success and once was reported as such. Everything here runs
 * against the Electron layout fixture —
 * `?canvasChrome=` exists precisely so the channel is reachable without a real
 * editor (see `dev/fixture.ts`).
 *
 * **What it does not prove.** The numbers each editor reports (36px for the
 * workbook footer, 32px for the two status bars) were measured on `dev-real`
 * during the audit and are restated as constants in `src/canvas/editorChrome.ts`;
 * this file proves the shell does the right thing *with* them, not that they are
 * still the right numbers. Nothing here has a real editor in it.
 *
 *   npm run test:e2e -- fix-w3h.spec.ts
 */

import type { Page } from "@playwright/test";
import { expectStageEdge } from "./support/stage-edge";
import { expect, openLayout, test } from "./support/v2-layout";

test.use({ viewport: { width: 1280, height: 800 } });

interface CanvasProbe {
  surface: () => { box: unknown; chrome: { insets: Record<string, number>; ownsStatusBar: boolean } | null };
  locale: () => string | null;
}

/**
 * The combination every case here starts from.
 *
 * C5 is the editor page with the audit dataset's working conversation beside it:
 * a run in progress and a document on screen, which is what lights the attention
 * border. C9 is the same content region with no conversation, used where the
 * question is only about the channel.
 */
async function open(page: Page, query: string): Promise<void> {
  await openLayout(page, `?shellFixture=1&${query}`);
  await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true");
}

function readChannels(page: Page) {
  return page.evaluate(() => {
    const probe = (window as unknown as { __officedexCanvas?: CanvasProbe }).__officedexCanvas;
    if (!probe) return null;
    return { surface: probe.surface(), locale: probe.locale() };
  });
}

/* ───────────────────────────────── silence ───────────────────────────────── */

test("with no editor mounted the channel is empty, not zero", async ({ page }) => {
  await open(page, "shell=C9");
  const channels = await readChannels(page);
  expect(channels, "the dev probe is missing — is this the fixture build?").not.toBeNull();
  // The box is reported (the host is on screen); the chrome is not, because
  // nothing is mounted in it. Those are different facts and the shell acts on
  // the pair, never on the box alone.
  expect(channels!.surface.box).not.toBeNull();
  expect(channels!.surface.chrome).toBeNull();
});

test("an open document is framed edge to edge before any chrome report", async ({ page }) => {
  await open(page, "shell=C5");
  expect((await readChannels(page))!.surface.chrome).toBeNull();
  await expectStageEdge(page);
});

test("the shell draws no status bar of its own, reporting editor or not", async ({ page }) => {
  // S4-003 / S4-010 were two status bars on screen, and under the workbook's
  // `position: fixed` footer none at all. r10 settles it once: the shell has no
  // status bar, the save state lives in the tab row, and the token is 0px for
  // good — so an editor that draws one can never be the second.
  for (const query of ["shell=C5", "shell=C5&canvasChrome=sheet", "shell=C5&canvasChrome=slides"]) {
    await open(page, query);
    expect(await page.locator(".shell-statusbar, .dx-statusbar").count(), query).toBe(0);
    const token = await page.evaluate(() =>
      getComputedStyle(document.getElementById("shell")!).getPropertyValue("--shell-statusbar-h").trim(),
    );
    expect(token, query).toBe("0px");
    // The save state is in the tab row instead, and it is still reachable.
    await expect(page.locator(".dx-source-header-actions [data-act=save]")).toHaveCount(1);
  }
});

/* ─────────────────────────── a reporting editor ──────────────────────────── */

for (const [name, file, bottom] of [
  ["sheet", "file-forecast", 36],
  ["slides", "file-deck", 32],
  ["doc", "file-plan", 32],
] as const) {
  test(`the ${name} editor reports its footer without insetting the attention frame`, async ({ page }) => {
    await open(page, `shell=C5&file=${file}&canvasChrome=${name}`);
    await expect(page.locator(".dx-editor-wrapper")).toHaveAttribute("data-file-editor", file);
    const channels = await readChannels(page);
    expect(channels?.surface.chrome).toMatchObject({
      insets: { top: 0, right: 0, bottom, left: 0 },
      ownsStatusBar: true,
    });
    await expectStageEdge(page);
  });
}

test("going to a page without a canvas withdraws the box, so nothing is reserved", async ({ page }) => {
  await open(page, "shell=C5&canvasChrome=sheet");
  expect((await readChannels(page))!.surface.box).not.toBeNull();

  // Home, with the same fixture editor still reporting.
  await openLayout(page, "?shellFixture=1&shell=C1&canvasChrome=sheet");
  await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true");
  const channels = await readChannels(page);
  // The chrome is still published — nothing unmounted — but with no box there is
  // nothing to keep out of, which is what `canvasKeepOut` returns zeros for and
  // what `AttentionBorder` reads as "no insets".
  expect(channels!.surface.chrome).not.toBeNull();
  expect(channels!.surface.box).toBeNull();
  // The document host is hidden rather than unmounted, so it is still in the
  // tree; what matters is that nothing of it is on screen over Home.
  await expect(page.locator(".dx-editor-wrapper")).toHaveAttribute("hidden", "");
  await expect(page.locator(".dx-dex")).toHaveCount(0);
});

/* ──────────────────────────────── locale ─────────────────────────────────── */

test("the locale channel carries the shell's language, not navigator's", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("officedex.locale", "zh"));
  await open(page, "shell=C9");
  const channels = await readChannels(page);
  expect(channels!.locale).toBe("zh");
  // The document says so too. `<html lang="en">` around Chinese text is half of
  // what S4-009 measured.
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
});

test("the locale channel follows a change rather than sampling once", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("officedex.locale", "en"));
  await open(page, "shell=C9");
  expect((await readChannels(page))!.locale).toBe("en");

  await page.addInitScript(() => localStorage.setItem("officedex.locale", "zh"));
  await open(page, "shell=C9");
  expect((await readChannels(page))!.locale).toBe("zh");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
});
