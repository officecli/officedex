import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario, holdFixtureArtifactOpen } from "./support/live-stage-scenario";
import { editorReady, generatedFile, submitOffice } from "./support/v2-generation";

test("live-stage scenario streams JSON rows before releasing its delayed artifact", async ({ userData }) => {
  const scenario = await createLiveStageScenario(userData, {
    workbookSheet: "Fixture",
    workbookRows: [["Metric", "Value"], ["Trial", 42]],
    steps: [
      { kind: "sheet_region", payload: { kind: "workbook_meta", title: "Scripted fixture", sheetNames: ["Fixture"] } },
      { kind: "sheet_region", delayMs: 50, payload: {
        kind: "header", sheet: "Fixture", index: 0, start: 0, rows: [["Metric", "Value"]],
      } },
      { kind: "sheet_region", payload: { kind: "rows", sheet: "Fixture", index: 0, start: 1, rows: [["Trial", "42"]] } },
      { kind: "checkpoint", payload: { name: "before-output" } },
      { kind: "output", delayMs: 50 },
      { kind: "completed", delayMs: 100 },
    ],
  });
  const app = await launchDesktop(userData, {
    OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
  });
  let artifactOpen: Awaited<ReturnType<typeof holdFixtureArtifactOpen>> | undefined;
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await expect(page.locator("#dx-sidebar")).toBeVisible();
    const notice = page.getByRole("button", { name: "Got it", exact: true });
    if (await notice.isVisible()) await notice.click();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat",
      baseUrl: "https://offline-smoke.invalid/v1", model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`);
    await scenario.atCheckpoint("before-output", async () => {
      const liveFrame = page.getByTestId("shell-live-sheet").frameLocator("iframe").first();
      await expect(liveFrame.locator("html")).toHaveAttribute("data-live-stage-sheet-stats", /"rows":1/, { timeout: 20_000 });
      expect(await host("GET", "/v1/files")).toEqual([]);
      artifactOpen = await holdFixtureArtifactOpen(page);
    });
    const { file } = await generatedFile(page, host, session, "xlsx");
    expect(file.path).toMatch(/LiveStageFixture\.xlsx$/);
    await artifactOpen!.waitUntilHeld();
    await artifactOpen!.release();
    await editorReady(page, file, "xlsx");
  } finally {
    try { await artifactOpen?.release(); }
    finally { await app.close(); }
  }
});
