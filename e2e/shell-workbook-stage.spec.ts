import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { editorReady, generatedFile, submitOffice } from "./support/v2-generation";
import XLSX from "xlsx";
import { expectStageEdge } from "./support/stage-edge";
import { attachLiveStageTrace, readLiveStageTrace } from "./support/live-stage-trace";

test("E2E-T2-X1: mounts real Kit Sheet live stage before XLSX registration, locks input, then hands off smoothly", async ({ userData }, testInfo) => {
  test.setTimeout(120_000);
  const gate = path.join(userData, "release-workbook");
  const app = await launchDesktop(userData, {
    OFFICEDEX_DEV_OFFICECLI_BINARY: fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url)),
    OFFICEDEX_LIVE_STAGE_GATE_FILE: gate,
  });
  try {
    const page = await app.firstWindow();
    const consoleTraces: string[] = [];
    page.on("console", message => {
      if (message.type() === "info" && message.text().startsWith("[live-stage-trace]")) {
        consoleTraces.push(message.text());
      }
    });
    await page.waitForURL("https://workspace.officedex.local/");
    await expect(page.locator("#dx-sidebar")).toBeVisible();
    const notice = page.getByRole("button", { name: "Got it", exact: true });
    if (await notice.isVisible()) await notice.click();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1", model: "gpt-4o", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });

    const id = await submitOffice(page, "xlsx", `Create a new Excel workbook about regional orders [gate:${gate}]`);

    // Real native Kit Sheet live stage mounts inside EditorCanvasHost (legacy DOM workbook-stage is gone).
    const liveSheet = page.getByTestId("shell-live-sheet");
    await expect(liveSheet).toBeVisible({ timeout: 30_000 });
    await expect(liveSheet).toHaveAttribute("data-stage-kind", "sheet");
    await expect(page.getByTestId("workbook-stage")).toHaveCount(0);
    await expect(liveSheet.getByTestId("shell-live-stage-lock")).toBeVisible();
    await expectStageEdge(page);

    // Real Kit Sheet iframe receives live rows BEFORE any .xlsx file exists in `/v1/files`.
    const sheetFrame = liveSheet.locator("iframe").first();
    await expect(sheetFrame).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => {
      const handle = await sheetFrame.elementHandle();
      const frame = await handle?.contentFrame();
      if (!frame) return 0;
      const raw = await frame.evaluate(() => document.documentElement.dataset.liveStageSheetStats ?? "");
      if (!raw) return 0;
      const stats = JSON.parse(raw) as { rows?: number; sheets?: number };
      return stats.rows ?? 0;
    }, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

    expect(await host("GET", "/v1/files")).toEqual([]);

    // Release gate -> smooth handoff into editable final `.xlsx` workbook.
    await writeFile(gate, "go");
    const artifact = await generatedFile(page, host, id, "xlsx");
    expect(XLSX.readFile(artifact.file.path).Sheets["Regional totals"].B2.v).toBe(125);
    await editorReady(page, artifact.file, "xlsx");
    await expect(liveSheet).toHaveCount(0, { timeout: 15_000 });

    await attachLiveStageTrace(page, testInfo);
    const trace = (await readLiveStageTrace(page)).find(item => item.taskId === artifact.task.id);
    const names = trace?.marks.map(mark => mark.name) ?? [];
    expect(names[0]).toBe("task.start");
    for (const name of ["first_real_content", "prewarm.requested", "prewarm.ready", "first_native_frame"] as const) {
      expect(names.filter(mark => mark === name)).toHaveLength(1);
    }
    expect(names.indexOf("prewarm.ready")).toBeLessThan(names.indexOf("first_native_frame"));
    if (!process.env.OFFICEDEX_PACKAGED_EXECUTABLE) {
      if (process.env.OFFICEDEX_LIVE_STAGE_TRACE === "1") {
        expect(consoleTraces.some(line => line.includes(artifact.task.id))).toBe(true);
      } else {
        expect(consoleTraces).toEqual([]);
      }
    }
  } finally {
    await app.close();
  }
});
