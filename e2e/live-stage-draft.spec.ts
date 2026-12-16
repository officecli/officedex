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

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`live-stage draws a five-slide burst with ${reducedMotion} motion`, async ({ userData }) => {
    const scenario = await createLiveStageScenario(userData, { steps: [
      { kind: "checkpoint", payload: { name: "before-burst" } },
      { kind: "deck.begin", payload: { slides: 5 } },
      ...Array.from({ length: 5 }, (_, index) => ({ kind: "slide.svg" as const, payload: {
        slide: index + 1,
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Burst slide ${index + 1}</text></svg>`,
      } })),
      { kind: "checkpoint", payload: { name: "after-burst" } },
      { kind: "output" }, { kind: "completed" },
    ] });
    const app = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
    });
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await page.emulateMedia({ reducedMotion });
      const host = requestDesktopHost(page);
      await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
        model: "fixture", apiKey: "fixture" });
      await host("PUT", "/v1/models/selection", { id: "custom" });
      const session = await submitOffice(page, "pptx", `Create a PowerPoint presentation ${scenario.promptFlag}`, { explicit: true });
      await scenario.atCheckpoint("before-burst", async () => {
        await expect.poll(async () => (await readLiveStageTrace(page)).at(-1)?.marks.map(mark => mark.name))
          .toContain("prewarm.ready");
      });
      await scenario.atCheckpoint("after-burst", async sentAt => {
        const deck = page.getByTestId("shell-live-deck");
        await expect(deck).toHaveAttribute("data-drawn-slides", "5", { timeout: 12_000 });
        const root = deck.locator("iframe").contentFrame().locator("html");
        const stats = Object.values(JSON.parse(await root.getAttribute("data-live-stage-slides") || "{}")) as
          Array<{ pace: string; writeMs: number; finishedAt: number; nativeShapes: number }>;
        expect(stats).toHaveLength(5);
        expect(stats.every(item => item.nativeShapes >= 1)).toBe(true);
        if (reducedMotion === "reduce") expect(stats.map(item => item.pace)).toEqual(Array(5).fill("instant"));
        else expect(stats.some(item => item.pace === "compressed")).toBe(true);
        const writeTime = stats.reduce((sum, item) => sum + item.writeMs, 0);
        expect(Math.max(...stats.map(item => item.finishedAt)) - sentAt).toBeLessThanOrEqual(5 * 300 + writeTime);
      });
      await generatedFile(page, host, session, "pptx");
    } finally { await app.close(); }
  });
}

test("live-stage workbook does not pull the camera off a manually selected sheet", async ({ userData }) => {
  const sheets = ["Alpha", "Beta", "Gamma", "Delta"];
  const rows = sheets.map((sheet, index) => ({ kind: "sheet_region" as const, payload: {
    kind: "rows", sheet, index, start: 1, rows: [[`${sheet} row`]],
  } }));
  const scenario = await createLiveStageScenario(userData, { steps: [
    { kind: "sheet_region", payload: { kind: "workbook_meta", title: "Camera test", sheetNames: sheets } },
    ...sheets.map((sheet, index) => ({ kind: "sheet_region" as const, payload: {
      kind: "header", sheet, index, start: 0, rows: [["Label"]],
    } })),
    rows[0],
    { kind: "checkpoint", payload: { name: "choose-tab" } },
    ...rows.slice(1),
    { kind: "checkpoint", payload: { name: "all-sheets" } },
    { ...rows[1], delayMs: 2100, payload: { ...rows[1].payload, start: 2 } },
    { ...rows[2], payload: { ...rows[2].payload, start: 2 } },
    { kind: "checkpoint", payload: { name: "while-paused" } },
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, {
    OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
  });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.getByRole("button", { name: "Got it", exact: true }).click({ timeout: 10_000 });
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create a new Excel workbook ${scenario.promptFlag}`, { explicit: true });
    const frame = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame();
    const stats = async () => JSON.parse(await frame.locator("html").getAttribute("data-live-stage-sheet-stats") || "{}");
    let switchesAfterClick = -1;
    // Don't start the two-second auto-follow clock for unseen sheets until
    // the real editor is ready and the user has paused the camera.
    await scenario.atCheckpoint("choose-tab", async () => {
      await expect.poll(stats).toMatchObject({ rows: 1, activeSheet: "Alpha" });
      expect((await stats()).sheetSwitches).toBeLessThanOrEqual(sheets.length - 1);
      await page.getByRole("button", { name: "Delta", exact: true }).and(page.locator('[data-act="live-sheet-focus"]')).click();
      await expect(page.locator('[data-act="live-stage-follow"]')).toBeVisible();
      await expect.poll(stats).toMatchObject({ activeSheet: "Delta" });
      switchesAfterClick = (await stats()).sheetSwitches;
    });
    await scenario.atCheckpoint("all-sheets", async () => {
      await expect.poll(stats).toMatchObject({ rows: 4, activeSheet: "Delta", sheetSwitches: switchesAfterClick });
    });
    await scenario.atCheckpoint("while-paused", async () => {
      await expect.poll(stats).toMatchObject({ rows: 6, activeSheet: "Delta", sheetSwitches: switchesAfterClick });
      await page.locator('[data-act="live-stage-follow"]').click();
      await expect(page.locator('[data-act="live-stage-follow"]')).toHaveCount(0);
      await expect.poll(stats).toMatchObject({ activeSheet: "Beta" });
    });
    await generatedFile(page, host, session, "xlsx");
  } finally { await app.close(); }
});
