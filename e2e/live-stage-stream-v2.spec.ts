import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { generatedFile, submitOffice } from "./support/v2-generation";

const fixture = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));

for (const suite of ["xlsx", "docx"] as const) {
  test(`S13 live-stage reconnects and replays ${suite} content through Host`, async ({ userData }) => {
    const spreadsheet = suite === "xlsx";
    const stage = spreadsheet ? "sheet" : "doc";
    const format = spreadsheet ? "xlsx.region" : "docx.doc_block";
    const kind = spreadsheet ? "sheet_region" : "doc_block";
    const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
      { kind, payload: spreadsheet ? { kind: "workbook_meta", title: "Report", sheetNames: ["Report"] } :
        { kind: "meta", title: "Report" } },
      { kind: "checkpoint", payload: { name: "painted" } },
      ...["Replayed item", "Tail item"].map((text, index) => ({
        kind, payload: spreadsheet ? { kind: "rows", sheet: "Report", index: 0, start: index + 1, rows: [[text]] } :
          { kind: "block", blockId: `p${index}`, index, block: { type: "paragraph", text } },
      })),
      { kind: "checkpoint", payload: { name: "reconnected" } },
      { kind: "output" }, { kind: "completed" },
    ] });
    const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      let disconnected = false;
      const receipts: number[] = [];
      let resumedFrom: number | undefined;
      await page.routeWebSocket(url => url.pathname === "/v1/stream", route => {
        const socket = route.connectToServer();
        route.onMessage(message => {
          const frame = JSON.parse(message.toString());
          if (frame.type === "session.subscribe" && frame.previewCursor?.suite === stage) {
            resumedFrom = frame.previewCursor.lastSeq;
          }
          socket.send(message);
        });
        socket.onMessage(message => {
          const frame = JSON.parse(message.toString());
          if (!disconnected && frame.type === format && frame.seq === 2 && !frame.replayed) {
            disconnected = true;
            void route.close({ code: 1012 });
            return;
          }
          if (frame.type === format && frame.replayed) receipts.push(frame.seq);
          route.send(message);
        });
      });
      await page.reload();
      const host = requestDesktopHost(page);
      await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
        model: "fixture", apiKey: "fixture" });
      await host("PUT", "/v1/models/selection", { id: "custom" });
      const { id } = await host<{ id: string }>("POST", "/v1/sessions", { title: "Replay report", folderId: "folder:default" });
      await page.reload();
      await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click();
      await host("POST", `/v1/sessions/${id}/turns`, { messageId: randomUUID(),
        text: `Create a report ${scenario.promptFlag}`,
        generation: { kind: "document", documentType: suite, ...(!spreadsheet && { generationMode: "plan" }) },
      });
      const frame = page.getByTestId(`shell-live-${stage}`).locator("iframe").contentFrame().locator("html");
      await scenario.atCheckpoint("painted", async () => {
        await expect(frame).toHaveAttribute(`data-live-stage-${stage}-stats`, spreadsheet ? /"sheets":1/ : /"metaApplied":true/,
          { timeout: 12_000 });
      });
      await scenario.atCheckpoint("reconnected", async () => {
        await expect.poll(() => disconnected && resumedFrom === 1 && receipts.includes(2)).toBe(true);
        await expect(frame).toHaveAttribute(`data-live-stage-${stage}-stats`, spreadsheet ? /"rows":2/ : /"blocks":2/,
          { timeout: 12_000 });
        const draft = page.locator(`[data-live-stage-draft="${stage}"]`);
        await expect(draft).toContainText("Replayed item");
        await expect(draft).toContainText("Tail item");
      });
      await generatedFile(page, host, id, suite);
    } finally { await app.close(); }
  });
}

test("S14 live-stage sends a replay request and writes the missing worksheet row", async ({ userData }) => {
  const row = (start: number, value: string) => ({
    kind: "sheet_region" as const, payload: { kind: "rows", sheet: "Report", index: 0, start, rows: [[value]] },
  });
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    { kind: "sheet_region", payload: { kind: "workbook_meta", title: "Orders", sheetNames: ["Report"] } },
    row(1, "First row"), row(2, "Dropped in proxy"), row(3, "Last row"),
    { kind: "checkpoint", payload: { name: "check-replay" } }, { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    let dropped = false;
    const replayRequests: unknown[] = [];
    await page.routeWebSocket(url => url.pathname === "/v1/stream", route => {
      const server = route.connectToServer();
      route.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (frame.type === "preview.replay") replayRequests.push(frame.fromSeq);
        server.send(message);
      });
      server.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!dropped && frame.type === "xlsx.region" && frame.seq === 3 && !frame.replayed) {
          dropped = true;
          return;
        }
        route.send(message);
      });
    });
    await page.reload();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const session = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    await scenario.atCheckpoint("check-replay", async () => {
      expect(dropped).toBe(true);
      await expect.poll(() => replayRequests).toEqual([3]);
      const editor = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame().locator("html");
      await expect(editor).toHaveAttribute("data-live-stage-sheet-stats", /"rows":3/, { timeout: 12_000 });
      await expect(page.locator('[data-live-stage-draft="sheet"]')).toContainText("Dropped in proxy");
    });
    await generatedFile(page, host, session, "xlsx");
  } finally { await app.close(); }
});

test("S15 live-stage retains metadata and headers after more than 512 frames", async ({ userData }) => {
  test.setTimeout(120_000);
  const count = 520;
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    { kind: "sheet_region", payload: { kind: "workbook_meta", title: "Full catalog", sheetNames: ["Orders"] } },
    { kind: "sheet_region", payload: { kind: "header", sheet: "Orders", index: 0, start: 0, rows: [["Early header"]] } },
    ...Array.from({ length: count }, (_, i) => ({
      kind: "sheet_region" as const, payload: { kind: "rows", sheet: "Orders", index: 0, start: i + 1, rows: [[`Entry ${i + 1}`]] },
    })),
    { kind: "checkpoint", payload: { name: "reopen" } }, { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const id = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    await scenario.atCheckpoint("reopen", async () => {
      const replayed: number[] = [];
      page.on("websocket", socket => {
        if (new URL(socket.url()).pathname !== "/v1/stream") return;
        socket.on("framereceived", ({ payload }) => {
          const frame = JSON.parse(payload.toString());
          if (frame.type === "xlsx.region" && frame.replayed) replayed.push(frame.seq);
        });
      });
      await page.reload();
      await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click();
      await expect.poll(() => replayed.length, { timeout: 20_000 }).toBe(count + 2);
      expect(replayed.slice(0, 2)).toEqual([1, 2]);
      const draft = page.locator('[data-live-stage-draft="sheet"]');
      await expect(draft).toContainText("Full catalog");
      await expect(draft).toContainText("Early header");
      const editor = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame().locator("html");
      await expect(editor).toHaveAttribute("data-live-stage-sheet-stats", /"rows":520/, { timeout: 30_000 });
    });
    await generatedFile(page, host, id, "xlsx");
  } finally { await app.close(); }
});
