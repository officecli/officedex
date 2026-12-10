// Run against npm run dev:browser; set PLAYWRIGHT_BASE_URL if port 3100 is occupied.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const base = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100";
const output = "test-results/focus-editing";
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => localStorage.setItem("officedex:usage-notice:v2", new Date().toISOString()));
  const open = async (params = "") => {
    await page.goto(`${base}/?shellFixture=1&seed=prototype&chat=plan&file=doc&${params}`);
    await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true", { timeout: 8000 });
  };
  const save = async (name) => {
    await page.screenshot({ path: `${output}/${name}.png`, animations: "disabled" });
  };
  const content = page.locator("#dx-content");
  const dock = page.locator("#dx-conversation");
  const entry = page.getByRole("button", { name: "Focus editing" });
  const launcher = page.locator(".dx-focus-launcher");
  const panel = page.locator("#dx-focus-panel");
  const input = panel.locator("textarea[data-draft]");
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  await open("chatTurns=failed-earlier&focusSelection=1");
  await expect(entry).toBeVisible();
  const originalWidth = (await content.boundingBox()).width;
  await entry.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Focus editing");
  await save("01-docked");
  await entry.click();
  await page.mouse.move(650, 200);
  await expect(dock).toHaveCount(0);
  await expect(page.locator("#dx-workspace")).toHaveClass(/\bdx-compact\b.*\bdx-focus\b/);
  await expect(panel).toHaveCount(0);
  assert.ok((await content.boundingBox()).width > originalWidth);
  const controls = await page.locator("#dx-global-controls .dx-window-controls").boundingBox();
  const tab = await page.getByRole("tab", { name: "MO launch plan" }).boundingBox();
  assert.ok(tab.x >= controls.x + controls.width, "the first document tab is clear of window controls");
  await save("02-focus-launcher");

  await page.keyboard.press(`${mod}+j`);
  await expect(input).toBeFocused();
  await expect(panel.getByText("Each milestone should have a named owner.")).toBeVisible();
  await expect(panel.locator("[data-turn-id]")).toHaveCount(1);
  await save("03-focus-peek-selection");
  await panel.getByRole("button", { name: "Show history" }).click();
  await expect(panel.locator("[data-turn-id]")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(launcher).toBeFocused();
  await expect(panel).toHaveCount(0);
  await launcher.click();
  await page.mouse.click(650, 200);
  await expect(panel).toHaveCount(0);
  // The isolated desktop editor is also an iframe. Exercise the shell's
  // blur fallback with a cross-origin (sandboxed) stand-in.
  await page.locator(".dx-editor-wrapper").evaluate(element => {
    const frame = document.createElement("iframe");
    frame.id = "focus-editor-check";
    frame.setAttribute("sandbox", "");
    frame.style.cssText = "position:absolute;top:100px;left:100px;width:240px;height:80px";
    frame.srcdoc = '<textarea aria-label="Document body"></textarea>';
    element.append(frame);
  });
  await launcher.click();
  const editorInput = page.frameLocator("#focus-editor-check").getByRole("textbox");
  await editorInput.click();
  await expect(panel).toHaveCount(0);
  await page.keyboard.type("Still editing");
  await expect(editorInput).toHaveValue("Still editing");
  await page.locator("#focus-editor-check").evaluate(element => element.remove());
  await page.keyboard.press(`${mod}+Backslash`);
  await expect(entry).toBeVisible();
  assert.equal((await content.boundingBox()).width, originalWidth);

  for (const [index, status] of ["running", "unread", "attention"].entries()) {
    await open(`focus=1&focusStatus=${status}`);
    await expect(launcher).toHaveAttribute("data-status", status);
    await save(`0${index + 4}-status-${status}`);
    if (status === "unread") {
      await launcher.click();
      await expect(launcher).toHaveAttribute("data-status", "idle");
    }
  }

  await open("focus=1&focusPeek=1&chatTurns=success");
  await panel.getByRole("button", { name: "Move to bottom left" }).click();
  assert.ok((await launcher.boundingBox()).x < 30);
  assert.ok((await panel.boundingBox()).x < 30);
  await save("07-bottom-left");
  await page.setViewportSize({ width: 620, height: 500 });
  const box = await panel.boundingBox();
  assert.ok(box.x >= 0 && box.y >= 40 && box.x + box.width <= 620 && box.y + box.height <= 500);
  await expect(input).toBeInViewport();
  await panel.getByRole("button", { name: "Expand" }).click();
  await expect(entry).toBeVisible();
  console.log(`Focus editing: browser interactions passed; 7 captures in ${output}/`);
} finally {
  await browser.close();
}
