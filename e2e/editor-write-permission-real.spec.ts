import { readFile } from "node:fs/promises";
import { test, expect } from "./support/v2-desktop";
import { editorTool, realEditor } from "./support/v2-editing";

type Deck = {
  slideCount: number;
  nextSlideOffset?: number;
  slides: { id: string; shapeCount: number; shapes: { text: string }[] }[];
};

async function replayShapeCount(inspect: (slideOffset?: number) => Promise<Deck>) {
  const ids = new Set<string>();
  let count = 0;
  let offset = 0;
  let page = await inspect();
  for (;;) {
    expect(page.slideCount).toBe(8);
    for (const slide of page.slides) {
      expect(slide.id).toBeTruthy();
      expect(ids.has(slide.id), `Duplicate slide ${slide.id}`).toBe(false);
      ids.add(slide.id);
      count += slide.shapeCount;
    }
    const next = page.nextSlideOffset;
    if (next === undefined) break;
    expect(Number.isSafeInteger(next) && next > offset && next < page.slideCount, `Invalid slide offset ${next}`).toBe(true);
    offset = next;
    page = await inspect(offset);
  }
  expect(ids.size).toBe(8);
  return count;
}

test.describe("frame editor write permission", () => {
  test("counts paged and single-page replays and rejects repeated cursors or slides", async () => {
    const slides = [15, 15, 15, 15, 15, 18, 15, 15].map((shapeCount, index) => ({ id: `s${index}`, shapeCount, shapes: [] }));
    const first = { slideCount: 8, slides: slides.slice(0, 6), nextSlideOffset: 6 };
    const last = { slideCount: 8, slides: slides.slice(6) };
    expect(await replayShapeCount(async () => ({ slideCount: 8, slides }))).toBe(123);
    expect(await replayShapeCount(async offset => offset === 6 ? last : first)).toBe(123);
    await expect(replayShapeCount(async offset => offset === 6 ? { ...last, nextSlideOffset: 6 } : first))
      .rejects.toThrow("Invalid slide offset");
    await expect(replayShapeCount(async () => first)).rejects.toThrow("Duplicate slide");
  });

  test("reports which gate refuses a draw into the embedded editor", async ({ page, hostRequest, openFixture }, info) => {
    const file = await openFixture("qa26/original.pptx");
    const record = await hostRequest<{ path: string }>("GET", `/v1/files/${file.id}`);
    const source = await readFile(record.path);
    const editor = await realEditor(page, file.name, "presentation");
    const inspect = () => editorTool<Deck>(page, editor.id, { tool: "presentation.inspect", args: {} });
    const before = await inspect();
    expect(before.slideCount).toBeGreaterThan(0);
    const report: Record<string, unknown> = {
      editorOrigin: await editor.frame.locator("html").evaluate(() => location.origin),
      before,
    };
    const attempt = async (name: string, operation: () => Promise<unknown>) => {
      try {
        report[name] = { attempted: true, result: await operation() };
      } catch (error) {
        report[name] = { attempted: true, error: String(error) };
        throw error;
      }
    };
    try {
      expect(report.editorOrigin).toBe("https://editor.officedex.local");
      await attempt("shapeWrite", async () => {
        await editorTool(page, editor.id, {
          tool: "presentation.addTextBox", args: { slide: 0, text: "P213 permission probe" },
        });
        const added = await inspect();
        expect(added.slides[0].shapes.some(shape => shape.text === "P213 permission probe")).toBe(true);
        await editorTool(page, editor.id, { tool: "presentation.undo", args: {} });
        expect(await inspect()).toEqual(before);
        return { shapeCount: added.slides[0].shapeCount, rolledBack: true };
      });
      await attempt("slideWrite", async () => {
        const newSlide = editor.frame.getByRole("button", { name: /^(?:(?:new|add) slide|\u65b0\u5efa\u5e7b\u706f\u7247)$/i }).first();
        await newSlide.click({ timeout: 5_000 });
        await expect.poll(async () => (await inspect()).slideCount).toBe(before.slideCount + 1);
        await editorTool(page, editor.id, { tool: "presentation.undo", args: {} });
        await expect.poll(async () => (await inspect()).slideCount).toBe(before.slideCount);
        return { rolledBack: true };
      });
      expect(await readFile(record.path)).toEqual(source);
    } finally {
      await info.attach("editor-write-permission.json", { body: JSON.stringify(report), contentType: "application/json" });
    }
  });

  test("draws the bundled recording into the live editor", async ({ app, page }) => {
    await app.evaluate(async ({ BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0].loadURL("https://workspace.officedex.local/?deckDemo=1");
    });
    const stage = page.getByTestId("shell-live-deck");
    await expect(stage, "The normal Electron workspace must expose the bundled replay").toBeVisible({ timeout: 15_000 });
    const iframe = stage.locator("iframe");
    const frame = iframe.contentFrame();
    await frame.locator('html[data-ready="presentation"]').waitFor({ state: "attached", timeout: 15_000 });
    const [canvas, deck, editor] = await Promise.all([
      page.locator("[data-canvas-host]").boundingBox(), stage.boundingBox(), iframe.boundingBox(),
    ]);
    expect(canvas?.height).toBeGreaterThan(200);
    expect(deck?.height).toBeGreaterThan(canvas!.height * 0.9);
    expect(editor?.height).toBeGreaterThan(canvas!.height * 0.9);
    const id = await frame.locator("html").evaluate(() => new URL(location.href).searchParams.get("session"));
    expect(id).toBeTruthy();
    await expect(editorTool(page, id!, { tool: "presentation.addTextBox", args: { slide: 0, text: "Disallowed" } }))
      .rejects.toThrow("Invalid recording command");
    await expect(editorTool(page, id!, { tool: "presentation.snapshot", args: {} }))
      .rejects.toThrow("Invalid recording command");
    await expect(page.evaluate(id => window.documents.editor.command(id, { method: "saveIntent" }), id!))
      .rejects.toThrow("Invalid recording command");
    await expect(editorTool(page, id!, { tool: "presentation.inspect", args: { slideOffset: -1 } }))
      .rejects.toThrow("Invalid editor tool or arguments");
    const inspect = (slideOffset?: number) => editorTool<Deck>(page, id!, {
      tool: "presentation.inspect", args: slideOffset === undefined ? {} : { slideOffset },
    });
    const before = await inspect();
    await expect.poll(async () => {
      const current = await inspect();
      return current.slideCount > Math.max(1, before.slideCount) && current.slides[0].shapeCount >= 3;
    }, { timeout: 60_000 }).toBe(true);
    await expect(stage).toHaveAttribute("data-replay-complete", "true", { timeout: 60_000 });
    expect(await replayShapeCount(inspect)).toBe(123);
  });
});
