import { join } from "node:path";
import { expect, test } from "./support/v2-layout";

test("the composer keeps one clean action button and no grey focus halo", async ({ context, layoutBundle }) => {
  // Use the layout fixture's real shell bundle in Chromium, without the desktop host.
  const page = await context.newPage();
  const origin = "https://workspace.officedex.local";
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ path: join(layoutBundle, "index.html") });
    if (path.startsWith("/__layout/")) return route.fulfill({ path: join(layoutBundle, path.slice("/__layout/".length)) });
    return route.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem("officedex:usage-notice:v2", new Date().toISOString());
    sessionStorage.setItem("officedex.e2e.layout", location.search);
  });

  const openRun = (run: string) => page.goto(`${origin}/?shellFixture=1&seed=prototype&chat=plan&run=${run}`);
  const composer = page.locator("#dx-conversation .dx-composer");
  const button = composer.locator(".dx-send");
  const inline = page.locator(".dx-stop-inline");
  const aura = page.locator(".dx-send-aura");
  const input = page.locator('#dx-conversation [data-draft="chat"]');

  const composerChrome = () => composer.evaluate(element => {
    const style = getComputedStyle(element);
    return {
      outlineStyle: style.outlineStyle,
      borderColor: style.borderColor,
      boxShadow: style.boxShadow,
    };
  });

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openRun("working");
  await expect(button).toHaveAttribute("data-act", "task-stop");
  await expect(inline).toHaveCount(0);
  await expect(aura).toHaveCount(0);

  const bounds = await button.boundingBox();
  expect(bounds).toMatchObject({ width: 32, height: 32 });

  // Subtle press feedback without ambient idle/running animations.
  await button.hover();
  await page.mouse.down();
  await expect(button).toHaveCSS("transform", "matrix(0.93, 0, 0, 0.93, 0, 0)");
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expect(button).toHaveCSS("transform", "none");

  // Focusing the composer must not add a grey outer focus halo or darken its border.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const restingChrome = await composerChrome();
  expect(restingChrome.outlineStyle).toBe("none");

  await input.focus();
  await expect(input).toBeFocused();
  expect(await composerChrome()).toEqual(restingChrome);

  // Typing swaps the single button to Send without spawning a secondary Stop button.
  await input.fill("Keep this draft");
  await expect(button).toHaveAttribute("data-act", "send");
  await expect(inline).toHaveCount(0);
  await expect(aura).toHaveCount(0);
  expect(await button.boundingBox()).toEqual(bounds);

  await input.clear();
  await expect(button).toHaveAttribute("data-act", "task-stop");
  await expect(inline).toHaveCount(0);

  // Reduced motion disables press scale feedback as well.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button.hover();
  await page.mouse.down();
  await expect(button).toHaveCSS("transform", "none");
  await page.mouse.move(0, 0);
  await page.mouse.up();

  // Awaiting-review and paused runs keep the same static single Stop button.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const run of ["input", "paused"]) {
    await openRun(run);
    await expect(button).toHaveAttribute("data-act", "task-stop");
    await expect(inline).toHaveCount(0);
    await expect(aura).toHaveCount(0);
  }
});
