import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import path from "node:path";
import type { FrameLocator, Page } from "@playwright/test";
import type { ElectronApplication } from "playwright";
import { strFromU8, unzipSync } from "fflate";
import xlsx from "xlsx";
import type { EditorClientTool, PresentationInspection } from "../../packages/contracts/src/editor-bridge";
import { generateStress } from "../../test/fixtures/v2/stress.mjs";
import { test, expect } from "../support/v2-desktop";

const suites = { docx: "document", pptx: "presentation", xlsx: "sheet" } as const;
const sizes = { docx: { pages: 100 }, pptx: { slides: 50 }, xlsx: { populatedCells: 50_000 } };
const resolutionMs = 10;
const limitMs = 200;
const marker = "OfficeDex P3-08 persisted edit";
const wordOriginal = "Record 100.12. The sample log";

type Format = keyof typeof suites;
type Selection = { hasSelection: boolean; summary: string; text?: string; slideIds?: string[] };
type WorkbookSelection = {
  sheetName: string;
  range: { row: number; column: number; rowCount: number; columnCount: number };
  values: string[][];
};
type Command = { method: "resolveSelection" | "saveIntent" } | ({ method: "agent.exec" } & EditorClientTool);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const expectedBatchTotal = (row: number) =>
  Array.from({ length: 8 }, (_, i) => (row * (i + 4) + (i + 1) * 17) % 1000).reduce((a, b) => a + b, 0);

async function startSampling(app: ElectronApplication) {
  return app.evaluate(async (_, resolution) => {
    if (process.type !== "browser") throw new Error("Expected the Electron main process");
    const { monitorEventLoopDelay, performance } = process.getBuiltinModule("node:perf_hooks")!;
    const histogram = monitorEventLoopDelay({ resolution });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const key = Symbol.for("officedex.p308.largeDocument.stopSampling");
    const globals = globalThis as unknown as Record<symbol, unknown>;
    if (globals[key]) throw new Error("A main-process event loop measurement is already running");
    histogram.enable();
    globals[key] = async () => {
      // Give the timer a turn to record pending delay from the final operation.
      await new Promise(resolve => setTimeout(resolve, resolution * 2));
      histogram.disable();
      delete globals[key];
      return { endedAt: new Date().toISOString(), durationMs: performance.now() - started,
        samples: histogram.count, maxDelayMs: histogram.max / 1e6, p99DelayMs: histogram.percentile(99) / 1e6 };
    };
    await new Promise(resolve => setTimeout(resolve, resolution * 2));
    return { pid: process.pid, electron: process.versions.electron, node: process.versions.node,
      platform: process.platform, arch: process.arch, startedAt };
  }, resolutionMs);
}

async function stopSampling(app: ElectronApplication) {
  return app.evaluate(async () => {
    const globals = globalThis as unknown as Record<symbol, unknown>;
    const stop = globals[Symbol.for("officedex.p308.largeDocument.stopSampling")] as
      (() => Promise<{ endedAt: string; durationMs: number; samples: number; maxDelayMs: number; p99DelayMs: number }>);
    return stop();
  });
}

async function selectForEdit(
  format: Format,
  page: Page,
  frame: FrameLocator,
  command: <T>(request: Command) => Promise<T>,
) {
  if (format === "docx") {
    await frame.locator("#canvas").click({ position: { x: 240, y: 260 } });
    await page.keyboard.press("ControlOrMeta+a");
    const selection = await command<Selection>({ method: "resolveSelection" });
    expect(selection.hasSelection).toBe(true);
    expect(selection.text).toContain("Stress test page 1");
    expect(selection.text).toContain("Stress test page 100");
    return {
      selection: { characters: selection.text!.length },
      operation: { tool: "word.replaceExact", args: { find: wordOriginal, text: `Record 100.12. ${marker}` } },
    } satisfies { selection: object; operation: EditorClientTool };
  }
  if (format === "pptx") {
    const inspect = (args: { slideOffset?: number; slideId?: string } = {}) =>
      command<PresentationInspection>({ method: "agent.exec", tool: "presentation.inspect", args });
    const tail = await inspect({ slideOffset: 49 });
    expect(tail.slideCount).toBe(50);
    expect(tail.slides[0].shapes).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Stress test slide 50" })]));
    await frame.getByText("2", { exact: true }).click({ timeout: 5_000 });
    const selection = await command<Selection>({ method: "resolveSelection" });
    expect(selection.hasSelection).toBe(true);
    expect(selection.slideIds).toHaveLength(1);
    const slide = (await inspect({ slideId: selection.slideIds![0] })).slides[0];
    const title = slide.shapes.find(shape => shape.name === "Title");
    expect(title).toMatchObject({ textEditable: true, text: "Stress test slide 2" });
    return {
      selection: { slideId: slide.id, shapeId: title!.id, oldTitle: title!.text },
      operation: { tool: "presentation.runScript", args: { operations: [{
        op: "replaceShapeText", slideId: slide.id, shapeId: title!.id, expectedText: title!.text, text: marker,
      }] } },
    } satisfies { selection: object; operation: EditorClientTool };
  }
  const nameBox = frame.locator('input[value="A1"]');
  await nameBox.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("A5000");
  await page.keyboard.press("Enter");
  const selection = await command<WorkbookSelection>({ method: "agent.exec", tool: "workbook.read_selection", args: {} });
  expect(selection).toMatchObject({
    sheetName: "Stress",
    range: { row: 4999, column: 0, rowCount: 1, columnCount: 1 },
    values: [["4999"]],
  });
  const { row, column } = selection.range;
  const tail = await command<{ data: Array<Array<{ text: string; formula: string }>> }>({
    method: "agent.exec", tool: "sheet.snapshot", args: { range: { row: 4999, column: 9, rowCount: 1, columnCount: 1 } },
  });
  expect(tail.data[0][0]).toMatchObject({
    text: String(expectedBatchTotal(5000)),
    formula: expect.stringMatching(/^=?SUM\(B5000:I5000\)$/),
  });
  return {
    selection: { row, column, value: selection.values[0][0] },
    operation: { tool: "sheet.setData", args: { row, column, data: [[{ value: marker }]] } },
  } satisfies { selection: object; operation: EditorClientTool };
}

function verifySaved(format: Format, saved: Buffer, target: Awaited<ReturnType<typeof selectForEdit>>) {
  const archive = unzipSync(saved);
  if (format === "docx") {
    const document = strFromU8(archive["word/document.xml"]);
    expect(document).toContain(`Record 100.12. ${marker}`);
    expect(document).not.toContain(wordOriginal);
    expect(document).toContain("Stress test page 1");
    expect(document).toContain("Stress test page 100");
    return;
  }
  if (target.operation.tool === "presentation.runScript") {
    const slides = Object.entries(archive).filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(50);
    expect(slides.filter(([, data]) => strFromU8(data).includes(marker))).toHaveLength(1);
    const originalTitle = target.operation.args.operations[0];
    expect(originalTitle.op).toBe("replaceShapeText");
    if (originalTitle.op === "replaceShapeText") {
      expect(slides.some(([, data]) => strFromU8(data).includes(`<a:t>${originalTitle.expectedText}</a:t>`))).toBe(false);
    }
    return;
  }
  if (target.operation.tool !== "sheet.setData") throw new Error("Unexpected workbook edit");
  const sheet = xlsx.read(saved, { type: "buffer", cellFormula: true }).Sheets.Stress;
  expect(sheet[xlsx.utils.encode_cell({ r: target.operation.args.row, c: target.operation.args.column })].v).toBe(marker);
  expect(Object.keys(sheet).filter(cell => !cell.startsWith("!"))).toHaveLength(50_000);
  expect(sheet.J5000.f).toBe("SUM(B5000:I5000)");
  expect(Object.keys(archive).some(part => /^xl\/charts\/chart\d+\.xml$/.test(part))).toBe(true);
}

for (const format of Object.keys(suites) as Format[]) {
  test(`P3-08 ${format} opens, selects and saves the stress document in place`, async ({ app, page, userData, hostRequest }, info) => {
    const fixtures = await generateStress(path.dirname(userData));
    const file = await realpath(fixtures[format]);
    const name = path.basename(file);
    const original = await readFile(file);
    const stages: Record<string, number> = {};
    const hostErrors = new Set<string>();
    page.on("response", response => {
      if (response.status() < 400) return;
      const { hostname, pathname } = new URL(response.url());
      if (hostname === "127.0.0.1" && pathname.startsWith("/v1/")) {
        hostErrors.add(`${response.status()} ${response.request().method()} ${pathname}`);
      }
    });
    async function time<T>(name: string, operation: () => Promise<T>) {
      const start = performance.now();
      try { return await operation(); }
      finally { stages[name] = performance.now() - start; }
    }
    const sample = await startSampling(app);
    let delay: Awaited<ReturnType<typeof stopSampling>> | undefined;
    let target: Awaited<ReturnType<typeof selectForEdit>> | undefined;
    let after: { bytes: number; sha256: string } | undefined;
    let failure: string | undefined;
    try {
      expect(sample.pid).toBe(app.process().pid);
      expect(sample.electron).toBe("44.12.0");
      const frame = page.frameLocator(`iframe[title="${name}"]`);
      const sessionId = await time("open", async () => {
        await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), file);
        const html = frame.locator("html[data-ready], html[data-error]");
        await html.waitFor({ state: "attached", timeout: 60_000 });
        expect(await html.getAttribute("data-ready"), await html.getAttribute("data-error") ?? undefined).toBe(suites[format]);
        await expect(frame.owner()).toBeVisible();
        const session = await html.evaluate(() => new URL(location.href).searchParams.get("session"));
        if (!session) throw new Error("No Kit editor session");
        return session;
      });
      const command = <T>(request: Command) => page.evaluate(({ sessionId, request }) => {
        const message = request.method === "agent.exec" ? { ...request, callId: crypto.randomUUID() } : request;
        return window.documents.editor.command(sessionId, message);
      }, { sessionId, request }) as Promise<T>;
      const files = await hostRequest<Array<{ id: string; name: string }>>("GET", "/v1/files");
      const registered = files.find(item => item.name === name);
      if (!registered) throw new Error("Stress file is not in the Host library");
      expect(await hostRequest("GET", `/v1/files/${encodeURIComponent(registered.id)}/path`)).toBe(file);

      target = await time("selectAndVerify", () => selectForEdit(format, page, frame, command));
      await time("edit", async () => {
        expect(await command({ method: "agent.exec", ...target!.operation })).toMatchObject({ noChanges: false });
      });
      await time("save", async () => {
        expect(await command({ method: "saveIntent" })).toMatchObject({ complete: true });
      });
      delay = await stopSampling(app);
      const saved = await readFile(file);
      after = { bytes: saved.length, sha256: sha256(saved) };
      expect(after.sha256).not.toBe(sha256(original));
      verifySaved(format, saved, target);
      expect(delay.samples).toBeGreaterThan(0);
      expect(delay.maxDelayMs, `${format} Electron main-process event loop delay in ms`).toBeLessThan(limitMs);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      delay ??= await stopSampling(app).catch(() => undefined);
      await info.attach("large-document-measurement", {
        contentType: "application/json",
        body: JSON.stringify({
          format, size: sizes[format],
          stageClock: "Playwright worker wall time per operation",
          scope: "Electron main process after Shell startup, including sampling padding, file open, Host library checks, editor commands, and save acknowledgement",
          original: { bytes: original.length, sha256: sha256(original) }, saved: after,
          selection: target?.selection, stagesMs: stages,
          mainProcess: { ...sample, ...delay, resolutionMs, thresholdMs: limitMs },
          hostErrors: [...hostErrors], failure,
        }, null, 2),
      });
    }
  });
}
