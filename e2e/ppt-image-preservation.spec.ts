import { copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { editorTool, journal, realEditor } from "./support/v2-editing";
import { generatedFile, openNativeFile, submitOffice } from "./support/v2-generation";
import type { PresentationInspection } from "../packages/contracts/src/editor-bridge";

test("guest image exhaustion keeps the file and explains missing pictures in chat", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, {
    steps: [
      { kind: "output", payload: { warnings: [
        "Anonymous image credits exhausted. Sign in to use account credits.", "private provider details",
      ] } },
      { kind: "completed" },
    ],
  });
  const app = await launchDesktop(userData, {
    OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
  });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "pptx", `\u521b\u5efa\u914d\u56fe PPT ${scenario.promptFlag}`, { explicit: true });
    const { file } = await generatedFile(page, host, session, "pptx");
    const reply = (await journal(userData)).findLast(e => e.sessionId === session && e.type === "assistant.message");
    expect(reply?.payload.text).toContain(file.name);
    expect(reply?.payload.text).not.toContain("private provider details");
    await expect(page.getByText("\u6e38\u5ba2\u914d\u56fe\u989d\u5ea6\u5df2\u7528\u5b8c").first()).toBeVisible();
  } finally {
    await app.close();
  }
});

// Reopen the exact package exported by TestSVGDesignPictureFallbackE2E.
test("picture fallback preserves original proportions in the real editor", async ({ app, page, hostRequest, userData }) => {
  const source = process.env.OFFICEDEX_PICTURE_FALLBACK_TEST_PPTX;
  test.skip(!source, "Requires the exported SVG fallback fixture");
  const copy = path.join(path.dirname(userData), "PictureFallback.pptx");
  await copyFile(source!, copy);
  const file = await openNativeFile(app, hostRequest, copy);
  const editor = await realEditor(page, file.name, "presentation");
  const deck = await editorTool<PresentationInspection>(page, editor.id, { tool: "presentation.inspect", args: {} });
  expect(deck.slideCount).toBe(4);
  const images = deck.slides.map(s => s.shapes.filter(shape => shape.type === "Image"));
  expect(images.map(list => list.length)).toEqual([1, 1, 1, 0]);
  for (const [index, aspect] of [16/9, 2/3, 4/3].entries()) {
    const { width, height } = images[index][0];
    expect(width! / height!).toBeCloseTo(aspect, 2);
  }
  expect(deck.slides[0].shapes.some(s => s.textEditable && s.text.includes("Cover & title"))).toBe(true);
});
