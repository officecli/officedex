import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { readLiveStageTrace } from "./support/live-stage-trace";
import { generatedFile, submitOffice } from "./support/v2-generation";

const cases = [
  { format: "pptx", task: "PowerPoint presentation", suite: "slides", text: "Actual outline point", steps: [
    { kind: "vibe_outline", payload: { outline: { slides: [
      { slide: 1, title: "First real slide", bullets: ["Actual outline point"] },
      { slide: 2, title: "Second real slide" },
    ] } } },
  ] },
  { format: "pptx", task: "PowerPoint presentation", suite: "slides", text: null, steps: [
    { kind: "deck.begin", payload: { slides: 3 } },
    { kind: "slide.svg", payload: {
      slide: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Actual SVG page</text></svg>',
    } },
  ] },
  { format: "xlsx", task: "Excel workbook", suite: "sheet", text: "Actual column", steps: [
    { kind: "sheet_region", payload: {
      kind: "header", sheet: "Real tab", index: 0, start: 0, rows: [["Actual column"]],
    } },
  ] },
] as const;

for (const example of cases) {
  test(`live-stage draft shows real ${example.suite} ${example.text ? "content" : "SVG without an outline"} within 500ms`, async ({ userData }) => {
    const scenario = await createLiveStageScenario(userData, { steps: [
      ...(example.suite === "sheet" ? [{ kind: "checkpoint", payload: { name: "before-content" } } as const] : []),
      ...example.steps,
      { kind: "checkpoint", payload: { name: "first-content" } },
      { kind: "output" }, { kind: "completed" },
    ] });
    const app = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
    });
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();
      const host = requestDesktopHost(page);
      await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
        model: "fixture", apiKey: "fixture" });
      await host("PUT", "/v1/models/selection", { id: "custom" });
      const session = await submitOffice(page, example.format, `Create a new ${example.task} ${scenario.promptFlag}`, { explicit: true });
      if (example.suite === "sheet") {
        await scenario.atCheckpoint("before-content", async () => {
          await expect.poll(async () => (await readLiveStageTrace(page)).at(-1)?.marks.map(mark => mark.name))
            .toContain("prewarm.ready");
          await expect(page.getByTestId("shell-live-sheet")).toHaveCSS("opacity", "0");
          await expect(page.locator("[data-generating-stage='true']")).toBeVisible();
        });
      }
      await scenario.atCheckpoint("first-content", async sentAt => {
        const draft = page.locator(`[data-live-stage-draft="${example.suite}"]`);
        if (example.text) {
          await expect(draft).toContainText(example.text, { timeout: 10_000 });
          if (example.suite === "slides") await expect(draft.locator("[data-draft-slide]")).toHaveCount(2);
        } else {
          await expect(draft.locator("img.dx-draft-slide-image").first()).toHaveAttribute("src", /Actual%20SVG%20page/);
          await expect(draft.locator("[data-draft-slide]")).toHaveCount(3);
        }
        const trace = (await readLiveStageTrace(page)).at(-1)!;
        expect(trace.marks.find(mark => mark.name === "first_real_content")!.ms + trace.startedAt - sentAt).toBeLessThanOrEqual(500);
        await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
        if (example.suite === "sheet") {
          expect(trace.marks.find(mark => mark.name === "prewarm.ready")!.ms + trace.startedAt).toBeLessThanOrEqual(sentAt);
          await expect(page.getByTestId("shell-live-sheet")).toHaveCSS("opacity", "1");
        }
      });
      await generatedFile(page, host, session, example.format);
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    } finally { await app.close(); }
  });
}
