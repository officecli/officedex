import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import XLSX from "xlsx";
import { expect, test } from "./support/v2-desktop";
import { editorReady, generatedFile, submitOffice } from "./support/v2-generation";

test("OfficeCLI streams the first worksheet row to Electron while the provider is still writing", async ({ page, hostRequest }, info) => {
  test.setTimeout(100_000);
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let append = false;
  let fail = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const prompt = JSON.stringify(body.messages ?? []);
    const fill = prompt.includes("Write the data for one sheet");
    const plan = prompt.includes("Plan the structure of a professional Excel workbook");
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
    const session = await submitOffice(page, "xlsx", "Create a new Excel sales workbook with a regional sales chart.");
    await expect(page.getByTestId("workbook-stage").getByRole("cell", { name: "125" })).toBeVisible({ timeout: 35_000 });
    await page.getByTestId("workbook-stage").screenshot({path:info.outputPath("live-rows.png")});
    expect(await hostRequest("GET", "/v1/files")).toEqual([]);
    release();
    await expect(page.getByTestId("workbook-stage").locator("figure")).toContainText("Regional sales", {timeout:15_000});
    const artifact = await generatedFile(page, hostRequest, session, "xlsx");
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
    await expect(page.getByTestId("workbook-stage")).toHaveCount(0);
    append = true;
    fail = true;
    gate = new Promise<void>(resolve => { release = resolve; });
    const composer = page.locator("#dx-conversation textarea[data-draft]");
    await composer.fill("给这个工作簿新增一张月度汇总工作表，包含图表。");
    await composer.press("Enter");
    const stage = page.getByTestId("workbook-stage");
    await expect(stage.getByRole("cell", { name: "125" })).toBeVisible({ timeout: 20_000 });
    expect(await readFile(artifact.file.path)).toEqual(before);
    release();
    const retry = stage.locator('[data-act="regenerate-workbook"]');
    await expect(retry).toBeVisible({ timeout: 20_000 });
    expect(await readFile(artifact.file.path)).toEqual(before);
    fail = false;
    await retry.click();
    await expect.poll(() => XLSX.readFile(artifact.file.path).SheetNames, {timeout:25_000}).toEqual(["Sales","Overview","Summary"]);
    await expect(stage).toHaveCount(0, {timeout:15_000});
    await editorReady(page, artifact.file, "xlsx");
    await expect.poll(async ()=>(await activeSheet())?.name,{timeout:12_000}).toBe("Summary");
    await expect.poll(async ()=>(await activeSheet())?.rows.flat().join(" "),{timeout:8_000}).toContain("203");
    const saved = await readFile(artifact.file.path);
    gate = new Promise<void>(resolve => { release = resolve; });
    await composer.fill("再新增一张工作表用于检查取消。");
    await composer.press("Enter");
    await expect(stage.getByRole("cell", { name: "125" })).toBeVisible({timeout:20_000});
    await page.locator('#dx-conversation [data-act="task-stop"]:visible').first().click();
    await expect(stage).toHaveCount(0, {timeout:15_000});
    release();
    expect(await readFile(artifact.file.path)).toEqual(saved);
  } finally {
    release();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
