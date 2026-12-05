import path from "node:path";
import { test, expect } from "./support/v2-desktop";
import { editorTool, realEditor } from "./support/v2-editing";

for (const suspended of [false, true]) for (const [name, file, suite, text] of [
  ["PPT", "known-good.pptx", "presentation", "Shortcut save body."],
  ["Word", "OD24-local.docx", "document", "Local text before save."],
] as const) {
  test(`N24-01 ${name} main canvas paints with ${suspended ? "suspended" : "normal"} native frames`, async ({
    app, hostRequest, page, openFixture,
  }, info) => {
    if (suspended) await page.addInitScript(() => {
      if (location.origin !== "https://editor.officedex.local") return;
      window.requestAnimationFrame = () => 999;
      window.cancelAnimationFrame = () => {};
    });
    const failedFonts: string[] = [];
    let binaryFonts = 0;
    page.on("response", response => {
      const url = new URL(response.url());
      if (url.origin === "https://editor.officedex.local" &&
          (url.pathname === "/host/font" || /\/font[^/]*\/|\.(?:woff2?|ttf|bin)$/i.test(url.pathname))) {
        if (response.ok()) binaryFonts++;
        else failedFonts.push(`${response.status()} ${url.pathname}`);
      }
    });
    const record = await openFixture(`qa24/${file}`);
    const source = await hostRequest<{ path: string }>("GET", `/v1/files/${record.id}`);
    async function assertPainted() {
      const editor = await realEditor(page, record.name, suite).catch(async error => {
        const editorFrame = page.frame({ url: /^https:\/\/editor\.officedex\.local\/index\.html/ });
        if (editorFrame) {
          const boot = await editorFrame.evaluate(() => ({
            ready: document.documentElement.dataset.ready ?? null,
            canvasRendered: Boolean(document.querySelector("#canvas")?.childElementCount),
            error: document.documentElement.dataset.error ?? null,
          })).catch(() => null);
          await info.attach("editor-boot.json", { body: JSON.stringify(boot), contentType: "application/json" });
        }
        throw error;
      });
      const canvas = editor.frame.locator(suite === "presentation" ? "#canvas main" : "#canvas");
      const bounds = await canvas.boundingBox();
      expect(bounds?.width).toBeGreaterThan(300);
      expect(bounds?.height).toBeGreaterThan(250);
      if (suite === "presentation") {
        const content = await editorTool(page, editor.id, { tool: "presentation.inspect", args: {} });
        expect(JSON.stringify(content)).toContain(text);
      } else {
        await canvas.click({ position: { x: 240, y: 260 } });
        await page.keyboard.press("ControlOrMeta+a");
        const content = await editorTool(page, editor.id, { tool: "word.readSelection", args: {} });
        expect(JSON.stringify(content)).toContain(text);
        await page.keyboard.press("ArrowRight");
      }
      await expect.poll(async () => {
        const png = await canvas.screenshot({ timeout: 3000 });
        return app.evaluate(({ nativeImage }, base64) => {
          const image = nativeImage.createFromBuffer(Buffer.from(base64, "base64"));
          const { width, height } = image.getSize();
          const pixels = image.toBitmap();
          let dark = 0;
          // Sample the interior of the editor, away from its ribbon and file chrome.
          for (let y = Math.floor(height * 0.18); y < height * 0.9; y += 2) {
            for (let x = Math.floor(width * 0.32); x < width * 0.88; x += 2) {
              const offset = (y * width + x) * 4;
              if (pixels[offset] < 100 && pixels[offset + 1] < 100 && pixels[offset + 2] < 100) dark++;
            }
          }
          return dark;
        }, png.toString("base64"));
      }, { timeout: 10_000 }).toBeGreaterThan(20);
    }
    await assertPainted();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 760));
    await assertPainted();
    const other = await openFixture(`qa24/${name === "Word" ? "known-good.pptx" : "OD24-local.docx"}`);
    const tab = (id: string) => page.locator(`[data-act="open-tab"][data-id="${id}"]`);
    await expect(tab(other.id)).toHaveAttribute("aria-selected", "true");
    await tab(record.id).click();
    await assertPainted();
    await page.locator(`[data-act="close-file"][data-id="${record.id}"]`).click();
    await app.evaluate(({ app }, filePath) => app.emit("open-file", { preventDefault() {} }, filePath), source.path);
    await assertPainted();
    expect(failedFonts).toEqual([]);
    if (suite === "document") expect(binaryFonts).toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath(`${path.parse(file).name}-main-canvas.png`) });
  });
}
