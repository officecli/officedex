import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario, disconnectFixtureStage } from "./support/live-stage-scenario";
import { readLiveStageTrace } from "./support/live-stage-trace";
import { generatedFile, submitOffice } from "./support/v2-generation";
import type { Page } from "@playwright/test";

const fixture = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));
const rowsFrame = (start: number, text: string) => ({
  kind: "sheet_region" as const, payload: { kind: "rows", sheet: "Report", index: 0, start, rows: [[text]] },
});

async function rejectFixtureFrame(page: Page, suite: "sheet" | "slides") {
  await page.addInitScript(suite => {
    if (location.origin !== "https://editor.officedex.local" || window === window.top) return;
    window.addEventListener("message", event => {
      if (event.source !== parent || event.origin !== "https://workspace.officedex.local" ||
          event.data?.type !== "kit:port" || !event.ports[0]) return;
      const port = event.ports[0];
      port.addEventListener("message", command => {
        const { id, method, region, slide } = command.data ?? {};
        const failed = suite === "sheet"
          ? method === "stage.applySheetRegion" && region?.rows?.[0]?.[0] === "Deliberate failure"
          : method === "stage.drawSlide" && slide === 2;
        if (!failed) return;
        command.stopImmediatePropagation();
        const data = document.documentElement.dataset;
        data.fixtureFailedWrites = String(Number(data.fixtureFailedWrites ?? 0) + 1);
        port.postMessage({ id, ok: false, error: "Fixture rejects this write", errorCode: "LIVE_STAGE_SLIDE_ERROR", untouched: true });
      });
    }, true);
  }, suite);
}

test("live-stage freezes a disconnected workbook and replays once", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, { steps: [
    rowsFrame(1, "Previously painted row"),
    { kind: "checkpoint", payload: { name: "disconnect" } },
    rowsFrame(2, "Later streamed row"),
    { kind: "checkpoint", payload: { name: "disconnect-again" } },
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    const native = page.getByTestId("shell-live-sheet");
    const draft = page.locator('[data-live-stage-draft="sheet"]');
    const stats = async () => JSON.parse(await native.locator("iframe").contentFrame()
      .locator("html").getAttribute("data-live-stage-sheet-stats", { timeout: 500 }).catch(() => null) || "{}");
    await scenario.atCheckpoint("disconnect", async () => {
      await expect.poll(stats, { timeout: 12_000 }).toMatchObject({ rows: 1 });
      await disconnectFixtureStage(page, "sheet");
      await expect(draft).toBeVisible({ timeout: 8_000 });
      await expect(draft).toContainText("Previously painted row");
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
      try {
        await expect.poll(stats, { timeout: 12_000 }).toMatchObject({ rows: 1 });
      } catch (error) {
        await test.info().attach("recovery-state", { contentType: "application/json", body: JSON.stringify({
          trace: await readLiveStageTrace(page),
          nodes: await native.evaluateAll(nodes => nodes.map(node => ({
            ...node.dataset,
            iframe: node.querySelector("iframe")?.getAttribute("src"),
          }))),
        }, null, 2) });
        throw error;
      }
      await expect.poll(async () => (await readLiveStageTrace(page)).at(-1)?.marks.map(mark => mark.name))
        .toEqual(expect.arrayContaining(["stage.frozen", "stage.recovered"]));
    });
    await scenario.atCheckpoint("disconnect-again", async () => {
      await expect.poll(stats).toMatchObject({ rows: 2 });
      await disconnectFixtureStage(page, "sheet");
      await expect(draft).toBeVisible({ timeout: 8_000 });
      await expect(draft).toContainText("Previously painted row");
      await expect(draft).toContainText("Later streamed row");
      await expect(native).toHaveCount(0);
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    });
    await generatedFile(page, host, session, "xlsx");
  } finally { await app.close(); }
});

test("live-stage retries an individual failed row and carries on", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, { steps: [
    // Keep the deliberately rejected write separate from adjacent coalescible batches.
    rowsFrame(1, "First row"), { kind: "checkpoint", payload: { name: "first-painted" } },
    rowsFrame(2, "Deliberate failure"), { kind: "checkpoint", payload: { name: "retry-finished" } },
    rowsFrame(3, "Later row"),
    { kind: "checkpoint", payload: { name: "after-failure" } },
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await rejectFixtureFrame(page, "sheet");
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    const stageRoot = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame().locator("html");
    await scenario.atCheckpoint("first-painted", async () => {
      await expect(stageRoot).toHaveAttribute("data-live-stage-sheet-stats", /"rows":1\b/);
    });
    await scenario.atCheckpoint("retry-finished", async () => {
      await expect(stageRoot).toHaveAttribute("data-fixture-failed-writes", "2", { timeout: 12_000 });
    });
    await scenario.atCheckpoint("after-failure", async () => {
      const root = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame().locator("html");
      await expect(root).toHaveAttribute("data-fixture-failed-writes", "2", { timeout: 12_000 });
      await expect.poll(async () => JSON.parse(await root.getAttribute("data-live-stage-sheet-stats") || "{}"))
        .toMatchObject({ rows: 2 });
      await expect(page.locator(".dx-live-stage-notice")).toContainText("1");
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    });
    await generatedFile(page, host, session, "xlsx");
  } finally { await app.close(); }
});

test("live-stage retries an individual failed slide and carries on", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, { steps: [
    { kind: "deck.begin", payload: { slides: 3 } },
    ...[0, 1, 2].map(index => ({ kind: "slide.svg" as const, payload: {
      slide: index + 1, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Slide ${index + 1}</text></svg>`,
    } })),
    { kind: "checkpoint", payload: { name: "after-slide-failure" } },
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await rejectFixtureFrame(page, "slides");
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "pptx", `Create a presentation ${scenario.promptFlag}`, { explicit: true });
    await scenario.atCheckpoint("after-slide-failure", async () => {
      const stage = page.getByTestId("shell-live-deck");
      await expect(stage.locator("iframe").contentFrame().locator("html"))
        .toHaveAttribute("data-fixture-failed-writes", "2", { timeout: 12_000 });
      await expect(stage).toHaveAttribute("data-drawn-slides", "2");
      await expect(page.locator(".dx-live-stage-notice")).toContainText("1");
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    });
    await generatedFile(page, host, session, "pptx");
  } finally { await app.close(); }
});

test("live-stage cancel preserves the workbook draft without further writes", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, { steps: [
    rowsFrame(1, "Keep this partial row"),
    { kind: "checkpoint", payload: { name: "stop-here" } },
    rowsFrame(2, "Never apply after stop"),
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    await scenario.atCheckpoint("stop-here", async () => {
      const stage = page.getByTestId("shell-live-sheet");
      await expect(stage).toHaveCSS("opacity", "1");
      const task = await host<{ id: string }>("GET", `/v1/sessions/${session}/projection`);
      await host("POST", `/v1/sessions/${session}/turns/${task.id}/cancel`);
      await expect(stage).toHaveCount(0, { timeout: 300 });
      const draft = page.locator('[data-live-stage-draft="sheet"]');
      await expect(draft).toBeVisible();
      await expect(draft).toContainText("Keep this partial row");
      await expect(page.locator(".dx-live-stage-notice")).toHaveText("Generation stopped");
    });
    await expect(page.locator('[data-live-stage-draft="sheet"]')).not.toContainText("Never apply after stop");
  } finally { await app.close(); }
});
