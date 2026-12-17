import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import XLSX from "xlsx";
import type { AgentTask } from "../packages/contracts/src/uiPort";
import type { SheetRegionV2 } from "../packages/contracts/src/stream-protocol";
import { expect, test } from "./support/v2-desktop";
import { editorReady, generatedFile, partText, submitOffice } from "./support/v2-generation";
import { readLiveStageTrace } from "./support/live-stage-trace";

// Even with a loopback model, OfficeCLI otherwise contacts the platform before
// planning. Keep the fallback scenario offline in its disposable profile.
const fallbackTest = test.extend({
  desktopEnv: async ({ userData }, use) => {
    const home = join(dirname(userData), "cli");
    const root = join(home, process.platform === "darwin" ? "Library/Application Support" : ".config");
    const config = join(root, "officecli");
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "config.json"), JSON.stringify({ license: { enabled: false } }), { flag: "wx" });
    // Go's UserConfigDir uses APPDATA rather than XDG_CONFIG_HOME on Windows.
    await use(process.platform === "win32" ? { APPDATA: root } : {});
  },
});

fallbackTest("S17 live-stage keeps the workbook visible while OfficeCLI streams a staged fallback", async ({ page, hostRequest }, info) => {
  test.setTimeout(100_000);
  const blueprint = Promise.withResolvers<void>();
  const fallback = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const received: SheetRegionV2[] = [];
  const modelSteps: string[] = [];
  page.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/v1/stream") return;
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === "xlsx.region") received.push(frame.region);
    });
  });
  await page.reload();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const prompt = JSON.stringify(body.messages ?? []);
    const step = prompt.includes("Plan the structure of a professional Excel workbook") ? "plan" :
      prompt.includes("Write the data for one sheet") ? "fill" :
      prompt.includes("Generate a JSON structure for a professional Excel workbook") ? "fallback" : "other";
    modelSteps.push(`${step}:${Boolean(body.stream)}`);
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"Sales workbook"}' } }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    if (step === "plan") {
      send('{"title":"Sales workbook","sheets":[{"name":"Staged","columns":[{"label":"Original header"}],');
      await blueprint.promise;
      send('"showTotals":false}]}');
    } else if (step === "fill") {
      send('{"summary":[]}');
    } else if (step === "fallback") {
      await fallback.promise;
      send('{"title":"Sales workbook","sheets":[{"name":"Replacement","columns":[{"label":"Region"}],"rows":[["North"],');
      await finish.promise;
      send('["South"]]}]}');
    } else {
      send('{"title":"Sales workbook"}');
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      model: "fixture-workbook-fallback", apiKey: "local-only" });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", "Create a new Excel workbook that lists sales by region.");
    const stage = page.getByTestId("shell-live-sheet");
    const draft = page.locator('[data-live-stage-draft="sheet"]');
    const native = stage.locator("iframe").contentFrame().locator("html");
    await expect.poll(() => modelSteps, { timeout: 30_000 }).toContain("plan:true");
    await expect(draft).toContainText("Original header", { timeout: 30_000 });
    await expect(stage).toHaveCSS("opacity", "1");
    const frame = await stage.locator("iframe").elementHandle();
    await stage.screenshot({ path: info.outputPath("staged-header.png") });
    blueprint.resolve();
    await expect(page.getByText("Rewriting the workbook a different way", { exact: true })).toBeVisible();
    await expect(draft).toContainText("Original header");
    await expect(stage).toHaveCSS("opacity", "1");
    expect(await frame?.evaluate(node => node.isConnected)).toBe(true);
    await stage.screenshot({ path: info.outputPath("fallback-waiting.png") });
    fallback.resolve();
    await expect(draft).toContainText("North");
    await expect(draft).not.toContainText("South");
    await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"rows":1/);
    expect(await hostRequest("GET", "/v1/files")).toEqual([]);
    const reset = received.findIndex(region => region.kind === "reset" && region.reason === "fallback");
    expect(reset).toBeGreaterThan(0);
    expect(received.slice(reset + 1).map(region => region.kind)).toEqual(["workbook_meta", "header", "rows"]);
    await stage.screenshot({ path: info.outputPath("fallback-first-row.png") });
    finish.resolve();
    await generatedFile(page, hostRequest, session, "xlsx");
    expect(received.slice(reset + 3)).toEqual([
      expect.objectContaining({ kind: "rows", index: 0, start: 1, rows: [["North"]] }),
      expect.objectContaining({ kind: "rows", index: 0, start: 2, rows: [["South"]] }),
      expect.objectContaining({ kind: "sheet_done", index: 0, sheet: "Replacement" }),
    ]);
  } finally {
    blueprint.resolve();
    fallback.resolve();
    finish.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("OfficeCLI streams the first worksheet row to Electron while the provider is still writing", async ({ page, hostRequest }, info) => {
  test.setTimeout(100_000);
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let append = false;
  let fail = false;
  const modelSteps: string[] = [];
  const frameTypes = new Set<string>();
  let outcome: { outcome?: string; error?: string } | undefined;
  let session: string | undefined;
  const regions: Array<{ taskId: string; attemptId: string; seq: number; liveProtocol: number; region: SheetRegionV2 }> = [];
  page.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/v1/stream") return;
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      frameTypes.add(frame.type);
      if (frame.type === "xlsx.region" || frame.type === "xlsx.sheet_region") regions.push(frame);
    });
  });
  await page.reload();
  const notice = page.getByRole("button", { name: "Got it", exact: true });
  if (await notice.isVisible()) await notice.click();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const prompt = JSON.stringify(body.messages ?? []);
    const fill = prompt.includes("Write the data for one sheet");
    const plan = prompt.includes("Plan the structure of a professional Excel workbook");
    modelSteps.push(`${fill ? "fill" : plan ? "plan" : "other"}:${Boolean(body.stream)}`);
    const columns = [{ label: "Region" }, { label: "Revenue", type: "number" }];
    const blueprint = { sheets: [
      { name: append ? "Summary" : "Sales", columns, chart: { title: "Regional sales", categoryColumn: 1, valueColumn: fail ? 9 : 2 } },
      ...(!append ? [{name:"Overview", columns}] : []),
    ] };
    const parts = fill ? ['{"rows":[["North","125"],', '["South","78"]]}'] :
      [plan ? JSON.stringify(blueprint) : '{"title":"Sales workbook"}'];
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: parts.join("") } }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [index, content] of parts.entries()) {
      if (index === 1) await gate;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      model: "fixture-workbook", apiKey: "local-only" });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    session = await submitOffice(page, "xlsx", "Create a new Excel sales workbook with a regional sales chart.");
    const projection = () => hostRequest<AgentTask>("GET", `/v1/sessions/${session}/projection`);
    const stage = page.getByTestId("shell-live-sheet");
    const native = stage.locator("iframe").contentFrame().locator("html");
    if (await notice.isVisible()) await notice.click();
    const awaitFirstRow = async (taskId: string, sheet: string) => {
      await expect.poll(() => regions.some(frame => frame.taskId === taskId &&
        frame.region.kind === "rows" && frame.region.sheet === sheet && frame.region.rows.flat().map(String).includes("125")),
      { timeout: 35_000 }).toBe(true);
    };
    const initialTask = (await projection()).id;
    await awaitFirstRow(initialTask, "Sales");
    await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"rows":[1-9]/, { timeout: 12_000 });
    await expect(stage).toHaveCSS("opacity", "1");
    await stage.screenshot({ path: info.outputPath("live-rows.png") });
    expect(await hostRequest("GET", "/v1/files")).toEqual([]);
    // Concurrent fills can arrive in either order. Select the view explicitly
    // and verify the final editor inherits it rather than the first tab.
    await page.getByRole("button", { name: "Overview", exact: true })
      .and(page.locator('[data-act="live-sheet-focus"]')).click();
    await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"activeSheet":"Overview"/);
    release();
    const artifact = await generatedFile(page, hostRequest, session, "xlsx");
    const initialFrames = regions.filter(frame => frame.taskId === initialTask);
    expect(initialFrames.length).toBeGreaterThan(1);
    expect(new Set(initialFrames.map(frame => frame.attemptId)).size).toBe(1);
    expect(initialFrames.every(frame => frame.liveProtocol === 2)).toBe(true);
    expect(initialFrames.map(frame => frame.seq)).toEqual(initialFrames.map((_, i) => i + 1));
    expect(regions.some(frame => frame.taskId === initialTask && frame.region.kind === "chart" &&
      frame.region.sheet === "Sales" && frame.region.title === "Regional sales")).toBe(true);
    expect(await partText(artifact.file.path, /^xl\/charts\/chart\d+\.xml$/)).toContain("Regional sales");
    async function activeSheet() {
      const frame = await editorReady(page, artifact.file, "xlsx");
      const id = await frame.locator("html").evaluate(() => new URL(location.href).searchParams.get("session"));
      return page.evaluate(async id => {
        const snap = await window.documents.editor.command(id!, {id:crypto.randomUUID(),method:"agent.exec",
          callId:crypto.randomUUID(),tool:"workbook.snapshot",args:{max_rows:10,max_columns:2}}) as {
            sheets:{id:string; name:string; rows:string[][]}[]; activeSheetId:string };
        return snap.sheets.find(sheet=>sheet.id===snap.activeSheetId);
      }, id);
    }
    await expect.poll(async ()=>(await activeSheet())?.name,{timeout:12_000}).toBe("Overview");
    const before = await readFile(artifact.file.path);
    await expect(stage).toHaveCount(0);
    append = true;
    fail = true;
    gate = new Promise<void>(resolve => { release = resolve; });
    const composer = page.locator("#dx-conversation [data-draft]");
    await composer.fill("给这个工作簿新增一张月度汇总工作表，包含图表。");
    await composer.press("Enter");
    await expect.poll(async () => (await projection()).id).not.toBe(artifact.task.id);
    const appendId = (await projection()).id;
    await awaitFirstRow(appendId, "Summary");
    // The generation stage temporarily owns the canvas; the saved workbook
    // remains open in its original tab and its bytes are not yet replaced.
    await expect(page.locator(`[data-tab="${artifact.file.id}"] [role="tab"]`)).toBeVisible();
    await expect.poll(async () => {
      if (await page.locator(".dx-draft-sheet-area").getByRole("cell", { name: "125", exact: true }).isVisible()) return true;
      return (await native.count()) > 0 &&
        /"rows":[1-9]/.test(await native.getAttribute("data-live-stage-sheet-stats") ?? "");
    }, { timeout: 8_000 }).toBe(true);
    expect(await readFile(artifact.file.path)).toEqual(before);
    release();
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    expect(await readFile(artifact.file.path)).toEqual(before);
    fail = false;
    await retry.click();
    await expect.poll(() => XLSX.readFile(artifact.file.path).SheetNames, {timeout:25_000}).toEqual(["Sales","Overview","Summary"]);
    await expect(stage).toHaveCount(0, {timeout:15_000});
    await editorReady(page, artifact.file, "xlsx");
    await expect.poll(async ()=>(await activeSheet())?.name,{timeout:12_000}).toBe("Summary");
    await expect.poll(async ()=>(await activeSheet())?.rows.flat().join(" "),{timeout:8_000}).toContain("203");
    const mergedTask = (await projection()).id;
    await expect.poll(async () => (await readLiveStageTrace(page)).find(task => task.taskId === mergedTask)?.marks.map(mark => mark.name))
      .toEqual(expect.arrayContaining(["handoff.start", "handoff.done"]));
    const saved = await readFile(artifact.file.path);
    gate = new Promise<void>(resolve => { release = resolve; });
    const lastId = (await projection()).id;
    await composer.fill("再新增一张工作表用于检查取消。");
    await composer.press("Enter");
    await expect.poll(async () => (await projection()).id).not.toBe(lastId);
    await awaitFirstRow((await projection()).id, "Summary");
    await page.locator('#dx-conversation [data-act="task-stop"]:visible').first().click();
    await expect.poll(async () => (await projection()).outcome).toBe("stopped");
    await expect(stage).toHaveCount(0, {timeout:15_000});
    release();
    expect(await readFile(artifact.file.path)).toEqual(saved);
  } finally {
    if (session) {
      const task = await hostRequest<AgentTask>("GET", `/v1/sessions/${session}/projection`).catch(() => undefined);
      if (task) outcome = { outcome: task.outcome, error: task.error };
    }
    await info.attach("workbook-stream-fixture", {
      contentType: "application/json", body: JSON.stringify({ modelSteps, frameTypes: [...frameTypes], regions, outcome }),
    });
    release();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
