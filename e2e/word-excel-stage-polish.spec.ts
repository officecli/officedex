import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import * as XLSX from "xlsx";
import { expect, test, launchDesktop, requestDesktopHost } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { editorReady, generatedFile, submitOffice } from "./support/v2-generation";

const fixture = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));
const generator = fileURLToPath(new URL("../apps/editor/test/live-stage-parity.mjs", import.meta.url));
type Scenario = Parameters<typeof createLiveStageScenario>[1];
type Suite = "docx" | "xlsx";
type Frame = { kind: string; blockId?: string; index: number; start: number; rows: string[][]; styleTokens?: unknown };
const checkpoint = (name: string) => ({ kind: "checkpoint" as const, payload: { name } });
const doc = (payload: unknown) => ({ kind: "doc_block" as const, payload });
const sheet = (payload: unknown) => ({ kind: "sheet_region" as const, payload });
const finish = [{ kind: "output" }, { kind: "completed", delayMs: 150 }] as const;

async function generate(userData: string, suite: Suite, spec: unknown) {
  const dir = await mkdtemp(join(userData, "polish-"));
  await writeFile(join(dir, "input.json"), JSON.stringify({ suite, spec }));
  await promisify(execFile)(process.execPath, [generator, "--generate-fixture", dir], { timeout: 70_000 });
  return JSON.parse(await readFile(join(dir, "generated.json"), "utf8")) as { frames: Frame[]; filePath: string };
}

async function start(userData: string, suite: Suite, input: Scenario) {
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, ...input });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await expect(page.locator("#dx-sidebar")).toBeVisible();
    const notice = page.getByRole("button", { name: "Got it", exact: true });
    if (await notice.isVisible()) await notice.click();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: "https://offline-smoke.invalid/v1", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    await page.evaluate(() => localStorage.setItem("officedex.planMode", "1"));
    const session = await submitOffice(page, suite,
      `Create ${suite === "docx" ? "a Word report" : "an Excel workbook"} ${scenario.promptFlag}`, { plan: true });
    const stage = page.getByTestId(suite === "docx" ? "shell-live-doc" : "shell-live-sheet");
    const lock = stage.getByTestId("shell-live-stage-lock");
    const native = stage.locator("iframe").first().contentFrame().locator("html");
    const follow = page.locator('[data-act="live-stage-follow"]');
    const clickLock = async () => {
      await expect(lock).toBeVisible();
      const box = await lock.boundingBox();
      if (!box) throw new Error("Missing lock geometry");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const attempts = () => readFile(`${scenario.promptFlag.slice("[live-stage-scenario:".length, -1)}.attempts`, "utf8");
    return { app, page, host, session, stage, lock, native, follow, clickLock, at: scenario.atCheckpoint, attempts };
  } catch (error) { await app.close(); throw error; }
}

test("word-excel-stage S-WE1 S-WE2 S-WE3 outline, focus, wheel and styled Word handoff", async ({ userData }, info) => {
  test.setTimeout(180_000);
  const heading = (text: string) => ({ type: "heading", level: 1, text });
  const generated = await generate(userData, "docx", { title: "Review", blocks: [
    heading("Overview"), { type: "paragraph", text: "Read **加粗** with `code`." },
    ...["info", "accent", "warning"].map(tone => ({ type: "callout", title: tone, text: "Action required", tone })),
    { type: "table", columns: ["Owner", "Status"], rows: [["Toni", "Ready"]] },
    heading("Details"), ...Array.from({ length: 24 }, (_, i) => ({ type: "paragraph", text: `Item ${i} ` + "Detailed notes. ".repeat(12) })),
    heading("Conclusion"), { type: "paragraph", text: "Last section" },
  ] });
  const section = (i: number) => generated.frames.filter(f => f.kind === "block" && Math.floor(f.index / 1000) === i)
    .sort((a, b) => a.index - b.index);
  const partial = (text: string) => doc({ ...section(0)[1], partial: true, block: { type: "paragraph", text } });
  const run = await start(userData, "docx", { artifact: generated.filePath, steps: [
    doc(generated.frames[0]), checkpoint("outline"), doc(section(0)[0]), partial("Read"), checkpoint("typing"),
    partial("Read **加粗**"), ...section(2).map(doc), checkpoint("background"),
    ...section(0).slice(1).map(doc), ...section(1).slice(0, -1).map(doc), checkpoint("paginated"),
    doc(section(1).at(-1)), checkpoint("long"), ...finish,
  ] });
  const { app, page, stage, lock, native, follow, at } = run;
  const pills = page.locator('[data-act="live-section-focus"]');
  const scroll = (settle = false) => native.evaluate(async (root, settle) => {
    const elements = [...root.querySelectorAll<HTMLElement>("#canvas, #canvas div")].filter(el =>
      el.clientHeight > 100 && el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY));
    const viewport = elements.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (!viewport) return 0;
    // The first >300 reading can be mid-glide. Compare the wheel against the
    // settled position, not a sample taken while Writer is still scrolling.
    if (settle) {
      let previous = viewport.scrollTop;
      for (let stable = 0; stable < 3;) {
        await new Promise(requestAnimationFrame);
        stable = previous === viewport.scrollTop ? stable + 1 : 0;
        previous = viewport.scrollTop;
      }
    }
    return viewport.scrollTop;
  }, settle);
  try {
    await at("outline", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"metaApplied":true/, { timeout: 25_000 });
      await page.screenshot({ path: info.outputPath("word-outline-shell.png") });
      await expect(page.locator(".dx-draft-doc [data-pending-section]")).toHaveCount(3, { timeout: 5000 });
      await expect(pills).toHaveCount(3, { timeout: 25_000 });
      await expect(stage.getByRole("status")).toContainText("0/3");
      await expect(lock).not.toHaveCSS("cursor", "not-allowed");
      await run.clickLock();
      await expect(follow).toHaveCount(0);
      await stage.screenshot({ path: info.outputPath("outline.png") });
    });
    await at("typing", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":2/);
      await expect(page.locator(".dx-draft-doc")).toContainText("Read");
    });
    await at("background", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":4/);
      await expect(page.locator(".dx-draft-doc strong")).toContainText("加粗");
      await expect(page.locator(".dx-draft-doc h2").filter({ hasText: "Overview" })).toHaveCount(1);
      expect(await scroll()).toBeLessThan(100);
    });
    await at("paginated", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", new RegExp(`"blocks":${generated.frames.length - 2}\\b`));
      await expect.poll(() => native.evaluate(root => [...root.querySelectorAll("#canvas div")]
        .some(el => el.clientHeight > 100 && el.scrollHeight - el.clientHeight > 600 && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)))).toBe(true);
    });
    await at("long", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", new RegExp(`"blocks":${generated.frames.length - 1}\\b`), { timeout: 30_000 });
      await expect(page.locator(".dx-draft-doc")).not.toContainText("**");
      await expect(page.locator(".dx-draft-callout")).toHaveCount(3);
      await expect.poll(scroll).toBeGreaterThan(300);
      const before = await scroll(true);
      await run.clickLock();
      await page.mouse.wheel(0, -480);
      await expect(follow).toBeVisible();
      await expect.poll(scroll).toBeLessThan(before);
      await pills.first().click();
      await expect.poll(scroll).toBeLessThan(180);
      await stage.screenshot({ path: info.outputPath("word-inspect.png") });
      await follow.click();
      await expect.poll(scroll).toBeGreaterThan(300);
    });
    const { file } = await generatedFile(page, run.host, run.session, "docx");
    const xml = strFromU8(unzipSync(await readFile(file.path))["word/document.xml"]!);
    expect(xml).not.toContain("**");
    for (const token of ["加粗", "Consolas", "CalloutInfo", "CalloutAccent", "CalloutWarning", "<w:tbl>"]) expect(xml).toContain(token);
    await editorReady(page, file, "docx");
    await page.screenshot({ path: info.outputPath("word-final.png") });
  } finally { await app.close(); }
});

test("word-excel-stage S-WE4 S-WE5 S-WE6 microbatches, worksheet pills and zero-shift results", async ({ userData }, info) => {
  test.setTimeout(150_000);
  const columns = [{ label: "Area", type: "text" }, { label: "Owner", type: "text" }];
  const long = "华东地区运营支持团队";
  const generated = await generate(userData, "xlsx", { title: "Sales", sheets: [
    { name: "Sales", columns, rows: [["A", "Toni"], [long, "Sam"], ["C", "Kim"]], lateSummary: [{ label: "Lead", value: "Toni" }] },
    { name: "Delta", columns, rows: [["D", "Chris"]] },
  ] });
  const selection = (kind: string, index: number) => generated.frames.filter(f => f.kind === kind && f.index === index);
  const batches = selection("rows", 0);
  expect(batches.map(item => item.rows.length)).toEqual([1, 2]);
  expect(selection("result", 0)[0].rows).toEqual([["Lead", "Toni"]]);
  const run = await start(userData, "xlsx", { artifact: generated.filePath, steps: [
    ...generated.frames.filter(f => ["workbook_meta", "header"].includes(f.kind)).map(sheet),
    checkpoint("headers"),
    sheet(batches[0]), checkpoint("first"),
    ...selection("rows", 1).map(sheet), ...selection("sheet_done", 1).map(sheet),
    sheet(batches[1]), ...selection("result", 0).map(sheet), checkpoint("sales"),
    ...selection("sheet_done", 0).map(sheet), ...finish,
  ] });
  const { app, page, stage, lock, native, follow, at } = run;
  try {
    const note = stage.getByRole("status");
    const pills = page.locator('.dx-live-stage-camera[data-stage-suite="sheet"]');
    const delta = pills.getByRole("button", { name: "Delta", exact: true });
    const sales = pills.getByRole("button", { name: "Sales", exact: true });
    await at("headers", async () => {
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"sheets":2/, { timeout: 25_000 });
    });
    await at("first", async () => {
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"rows":1/, { timeout: 25_000 });
      await expect(note).toContainText("Sales");
      await expect(sales).toHaveAttribute("data-sheet-state", "writing");
      await expect(sales.locator('[aria-hidden="true"]')).toBeVisible();
      await stage.screenshot({ path: info.outputPath("header.png") });
    });
    await at("sales", async () => {
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"rows":4/);
      await expect(note).toContainText(/Sales.*4/);
      await expect(delta).toHaveAttribute("data-sheet-state", "done");
      await expect(delta.locator("span")).toHaveText("✓");
      await run.clickLock();
      await page.mouse.wheel(0, 300);
      await expect(follow).toHaveCount(0);
      await stage.screenshot({ path: info.outputPath("metrics.png") });
      await delta.click();
      await expect(follow).toBeVisible();
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"activeSheet":"Delta"/);
      await follow.click();
      await expect(follow).toHaveCount(0);
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"activeSheet":"Sales"/);
    });
    const { file } = await generatedFile(page, run.host, run.session, "xlsx");
    const workbook = XLSX.read(await readFile(file.path));
    const tab = workbook.Sheets.Sales!;
    expect([tab.A3.v, tab.A5.v, tab.A9.v, tab.B9.v]).toEqual(["Area", long, "Lead", "Toni"]);
    await editorReady(page, file, "xlsx");
    await page.screenshot({ path: info.outputPath("sheet-final.png") });
  } finally { await app.close(); }
});

for (const suite of ["docx", "xlsx"] as const) {
  test(`word-excel-stage S-WE7 ${suite} error actions accept real clicks`, async ({ userData }) => {
    const run = await start(userData, suite, { steps: [
      suite === "docx" ? doc({ kind: "meta", title: "Report", outline: ["A", "B"] })
        : sheet({ kind: "workbook_meta", title: "Report", sheetNames: ["A", "B"] }),
      checkpoint("before-error"), checkpoint("fixture-failure"), ...finish,
    ] });
    try {
      await run.at("before-error", async () => {
        await expect(run.page.locator(".dx-live-stage-camera[data-stage-suite]")).toBeVisible({ timeout: 25000 });
      });
      const error = run.stage.locator(".shell-live-stage-note--error");
      await expect(error).toBeVisible();
      await expect(run.page.locator(".dx-live-stage-camera")).toHaveCount(0);
      const retry = error.getByRole("button", { name: "Retry" });
      const close = error.getByRole("button", { name: "Close" });
      expect(await run.attempts()).toBe("failure\n");
      await retry.click();
      await expect.poll(run.attempts, { timeout: 15000 }).toBe("failure\nfailure\n");
      await expect(error).toBeVisible();
      await close.click();
      await expect(error).toBeHidden();
    } finally { await run.app.close(); }
  });
}
