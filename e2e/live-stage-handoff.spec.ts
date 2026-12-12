import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { readLiveStageTrace } from "./support/live-stage-trace";
import { editorTool, realEditor } from "./support/v2-editing";
import { editorReady, generatedFile, submitOffice } from "./support/v2-generation";

const binary = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));

for (const delay of [3_000, 12_000]) {
  test(`live-stage keeps a painted workbook while final opening waits ${delay / 1_000}s`, async ({ userData }) => {
    const scenario = await createLiveStageScenario(userData, {
      workbookSheet: "Report",
      firstWorksheet: "Overview",
      workbookRows: [["Revenue"], [42]],
      steps: [
        { kind: "sheet_region", payload: { kind: "header", sheet: "Report", index: 0, start: 0, rows: [["Revenue"]] } },
        { kind: "sheet_region", payload: { kind: "rows", sheet: "Report", index: 0, start: 1, rows: [["42"]] } },
        { kind: "checkpoint", payload: { name: "before-artifact" } },
        { kind: "output" }, { kind: "completed" },
      ],
    });
    const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: binary });
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await page.addInitScript(() => {
        if (location.origin !== "https://offline.shimo-office.local" || window === window.top) return;
        const send = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (message, ...rest) {
          if (message?.method !== "reportFirstPaint") return Reflect.apply(send, this, [message, ...rest]);
          document.documentElement.setAttribute("data-fixture-holding-paint", "");
          window.addEventListener("officedex-test:release-paint", () => {
            document.documentElement.removeAttribute("data-fixture-holding-paint");
            Reflect.apply(send, this, [message, ...rest]);
          }, { once: true });
        };
      });
      const host = requestDesktopHost(page);
      await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
        model: "fixture", apiKey: "fixture" });
      await host("PUT", "/v1/models/selection", { id: "custom" });
      const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
      const sheet = page.getByTestId("shell-live-sheet");
      await scenario.atCheckpoint("before-artifact", async () => {
        await expect(sheet.locator("iframe").contentFrame().locator("html"))
          .toHaveAttribute("data-live-stage-sheet-stats", /"rows":1/, { timeout: 12_000 });
      });
      const { file } = await generatedFile(page, host, session, "xlsx");
      const finalFrame = page.locator("iframe.shell-kit-frame").and(page.getByTitle(file.name, { exact: true }));
      const paint = finalFrame.contentFrame().locator("html[data-fixture-holding-paint]");
      await expect(paint).toBeAttached({ timeout: 12_000 });
      await expect(finalFrame).toHaveAttribute("inert", "", { timeout: 4_000 });
      await expect(finalFrame).toHaveCSS("opacity", "0", { timeout: 4_000 });
      const initialTrace = await readLiveStageTrace(page);
      const sampled = await page.evaluate(async ({ delay, filename }) => {
        const samples: Array<{ visible: boolean; blocked: boolean; frames?: unknown }> = [];
        const start = performance.now();
        do {
          const live = document.querySelector('[data-testid="shell-live-sheet"] iframe');
          const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe.shell-kit-frame"));
          const target = frames.findLast(frame => frame.getAttribute("title")?.trim() === filename.trim());
          const blocked = Boolean(target?.hasAttribute("inert") && getComputedStyle(target).opacity === "0");
          samples.push({ visible: !!live?.getBoundingClientRect().width && live.checkVisibility({ opacityProperty: true }),
            blocked, ...(!blocked && { frames: frames.map(frame => ({
              title: frame.title, inert: frame.hasAttribute("inert"), opacity: getComputedStyle(frame).opacity,
            })) }) });
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (performance.now() - start < delay);
        return samples;
      }, { delay, filename: file.name });
      expect(sampled.length).toBeGreaterThan(5);
      expect(sampled.filter(sample => !sample.visible || !sample.blocked).slice(0, 3),
        `handoff trace before opening: ${JSON.stringify(initialTrace)}`).toEqual([]);
      await expect(sheet.getByRole("status")).toHaveText(
        delay >= 10_000 ? "Still opening the final file…" : "Opening final file",
      );
      await paint.evaluate(node => node.ownerDocument.defaultView!.dispatchEvent(new Event("officedex-test:release-paint")));
      const opened = await editorReady(page, file, "xlsx");
      await expect(opened.locator("#canvas > *").first()).toBeAttached();
      await expect(sheet).toHaveCount(0);
      await expect(finalFrame).not.toHaveAttribute("inert");
      const activeCell = await opened.locator("html").evaluate(async () => {
        // @ts-expect-error Browser editor origin, not a Node module.
        return (await import("/mount.mjs")).readSheetCell();
      });
      expect(activeCell).toMatchObject({ row: 1, column: 0, text: "42" });
      await expect.poll(async () => (await readLiveStageTrace(page)).at(-1)?.marks.map(mark => mark.name))
        .toEqual(expect.arrayContaining(["handoff.start", "handoff.done"]));
    } finally { await app.close(); }
  });
}

test("live-stage hands the selected PowerPoint slide to the final editor", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, {
    artifact: fileURLToPath(new URL("./fixtures/qa26/review-chart.pptx", import.meta.url)),
    steps: [
      { kind: "deck.begin", payload: { slides: 2 } },
      ...[1, 2].map(slide => ({ kind: "slide.svg" as const, payload: {
        slide, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Draft ${slide}</text></svg>`,
      } })),
      { kind: "checkpoint", payload: { name: "before-artifact" } },
      { kind: "output" }, { kind: "completed" },
    ],
  });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: binary });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "pptx", `Create a PowerPoint presentation ${scenario.promptFlag}`, { explicit: true });
    const liveDeck = page.getByTestId("shell-live-deck");
    await scenario.atCheckpoint("before-artifact", async () => {
      await expect(liveDeck).toHaveAttribute("data-drawn-slides", "2", { timeout: 12_000 });
      await expect(liveDeck).toHaveAttribute("data-live-stage-camera-slide", "2");
    });
    const { file } = await generatedFile(page, host, session, "pptx");
    await editorReady(page, file, "pptx");
    await expect(liveDeck).toHaveCount(0);
    const final = await realEditor(page, file.name, "presentation");
    const inspected = await editorTool<{ slides: { id: string }[]; selectedSlideIds: string[] }>(
      page, final.id, { tool: "presentation.inspect", args: {} },
    );
    expect(inspected.slides.length).toBeGreaterThan(1);
    expect(inspected.selectedSlideIds).toEqual([inspected.slides[1].id]);
  } finally { await app.close(); }
});
