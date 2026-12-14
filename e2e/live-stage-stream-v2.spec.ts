import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { generatedFile, partText, submitOffice, waitForRun } from "./support/v2-generation";

const fixture = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));

test("S21 live-stage shows a PPT SVG draft, retains it during repair, then draws only the accepted page", async ({ userData }, info) => {
  const svg = (text: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#edf2f6"/><text x="80" y="230" font-size="72" fill="#283946">${text}</text></svg>`;
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    { kind: "deck.begin", payload: { slides: 1 } },
    { kind: "slide.svg.draft", payload: { slide: 1, round: 0, svg: svg("Quarterly draft") } },
    { kind: "checkpoint", payload: { name: "first-draft" } },
    { kind: "slide.repairing", payload: { slide: 1, round: 1 } },
    { kind: "slide.svg.draft", payload: { slide: 1, round: 1, svg: "<svg><g>" } },
    { kind: "slide.svg.draft", payload: { slide: 1, round: 1, svg: svg("X".repeat(1024 * 1024)) } },
    { kind: "checkpoint", payload: { name: "repairing" } },
    { kind: "slide.svg", payload: { slide: 1, svg: svg("Quarterly accepted") } },
    { kind: "slide.svg.draft", payload: { slide: 1, round: 1, svg: svg("Obsolete") } },
    { kind: "checkpoint", payload: { name: "accepted" } },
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
    const id = await submitOffice(page, "pptx", `Create a PowerPoint ${scenario.promptFlag}`, { explicit: true });
    const overlay = page.locator("[data-live-stage-svg-draft]");
    const native = page.getByTestId("shell-live-deck");
    const image = overlay.locator("img");
    let draftSrc: string | null = null;
    await scenario.atCheckpoint("first-draft", async sentAt => {
      await expect(overlay).toBeVisible({ timeout: 2_000 });
      await expect(image).toHaveAttribute("src", /Quarterly%20draft/, { timeout: 2_000 });
      expect(Date.now() - sentAt).toBeLessThanOrEqual(2_000);
      draftSrc = await image.getAttribute("src");
      await expect(overlay).toHaveAttribute("data-phase", "draft");
      await expect(overlay.getByRole("img", { name: "Quarterly draft", exact: true })).toBeVisible();
      await expect(overlay.locator(".dx-draft-svg-art")).toHaveCSS("opacity", "0.88");
      await expect(native).not.toHaveAttribute("data-drawn-slides", "1");
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("p4-draft.png") });
    });
    await scenario.atCheckpoint("repairing", async () => {
      await expect(overlay).toHaveAttribute("data-phase", "repairing");
      await expect(overlay).toContainText(/Checking layout|正在校对版式/);
      await expect(page.locator(".dx-live-stage-announcement")).toHaveText(/Checking layout|正在校对版式/);
      expect(await image.getAttribute("src")).toBe(draftSrc);
      await expect(native).not.toHaveAttribute("data-drawn-slides", "1");
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("p4-repairing.png") });
    });
    await scenario.atCheckpoint("accepted", async () => {
      await expect(native).toHaveAttribute("data-drawn-slides", "1", { timeout: 12_000 });
      await expect(overlay).toHaveCount(0);
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("p4-accepted.png") });
    });
    await generatedFile(page, host, id, "pptx");
  } finally {
    await app.close();
  }
});

test("S18 live-stage streams Word partials into the same paragraph before completion", async ({ page, hostRequest }, info) => {
  test.setTimeout(100_000);
  const extend = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let streaming = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Writing update" } }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    if (JSON.stringify(body.messages ?? []).includes("Generate a JSON structure for a high-quality Word document.")) {
      streaming = true;
      send('```json\n{"title":"Writing update","blocks":[{"type":"paragraph","text":"Launch review');
      await extend.promise;
      send(' is in progress');
      await finish.promise;
      send(' and ready for approval."}],"subtitle":"Operations"}\n```');
    } else {
      send("Writing update");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture-word-partial",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "local-only" });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Writing update", folderId: "folder:default" });
    await page.reload();
    await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click();
    await hostRequest("POST", `/v1/sessions/${id}/turns`, { messageId: randomUUID(), text: "Create a Word launch review",
      generation: { kind: "document", documentType: "docx", generationMode: "plan" } });
    await waitForRun(page, hostRequest, id, async () => streaming);

    const body = page.locator('[data-live-stage-draft="doc"] article p').filter({ hasText: "Launch review" });
    const stage = page.getByTestId("shell-live-doc");
    const native = stage.locator("iframe").contentFrame().locator("html");
    await expect(body).toHaveText("Launch review", { timeout: 30_000 });
    await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":1/);
    await stage.screenshot({ path: info.outputPath("first-partial.png") });
    extend.resolve();
    await expect(body).toHaveText("Launch review is in progress");
    await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":1/);
    expect(await hostRequest("GET", "/v1/files")).toEqual([]);
    await stage.screenshot({ path: info.outputPath("next-partial.png") });
    finish.resolve();
    const { file } = await generatedFile(page, hostRequest, id, "docx");
    const text = await partText(file.path, /^word\/document\.xml$/);
    expect(text.match(/Launch review is in progress and ready for approval\./g)).toHaveLength(1);
  } finally {
    extend.resolve();
    finish.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("S12 live-stage renders out-of-order PPT pages and follows unseen pages in order", async ({ userData }) => {
  const slide = (slide: number) => ({ kind: "slide.svg" as const, payload: {
    slide, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Page ${slide}</text></svg>`,
  } });
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    { kind: "deck.begin", payload: { slides: 3 } },
    slide(3), { kind: "checkpoint", payload: { name: "first-page" } },
    slide(1), slide(2), { kind: "checkpoint", payload: { name: "all-pages" } },
    { kind: "output" }, { kind: "completed" },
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
    const id = await submitOffice(page, "pptx", `Create a PowerPoint ${scenario.promptFlag}`, { explicit: true });
    const stage = page.locator('[data-live-stage-task][data-drawn-slides]');
    const seen = await page.evaluateHandle(() => {
      const history: Array<[number, number]> = [];
      const observer = new MutationObserver(() => {
        const number = Number(document.querySelector("[data-live-stage-camera-slide]")?.getAttribute("data-live-stage-camera-slide"));
        if (number > 0 && history.at(-1)?.[0] !== number) history.push([number, performance.now()]);
      });
      observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["data-live-stage-camera-slide"] });
      return history;
    });
    await scenario.atCheckpoint("first-page", async () => {
      await expect(stage).toHaveAttribute("data-live-stage-camera-slide", "3", { timeout: 12_000 });
    });
    await scenario.atCheckpoint("all-pages", async () => {
      await expect(stage).toHaveAttribute("data-drawn-slides", "3", { timeout: 12_000 });
      const thumbs = page.locator('[data-live-stage-draft="slides"] [data-draft-slide]');
      await expect(thumbs).toHaveCount(3);
      for (let i = 0; i < 3; i++) {
        await expect(thumbs.nth(i).locator("img")).toHaveAttribute("src", new RegExp(`Page%20${i + 1}`));
      }
      await expect.poll(async () => (await seen.jsonValue()).map(([number]) => number)).toEqual([3, 1, 2]);
      const history = await seen.jsonValue();
      expect(history[1]![1] - history[0]![1]).toBeGreaterThanOrEqual(1150);
      expect(history[2]![1] - history[1]![1]).toBeGreaterThanOrEqual(1150);
    });
    await generatedFile(page, host, id, "pptx");
  } finally { await app.close(); }
});

test("S16 live-stage retains all 40 native slides after preview cache eviction", async ({ userData }) => {
  test.setTimeout(180_000);
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 400;
      const ctx = canvas.getContext("2d")!;
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      let state = 98123;
      for (let i = 0; i < pixels.data.length; i += 4) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        pixels.data[i] = state & 255;
        pixels.data[i + 1] = (state >>> 8) & 255;
        pixels.data[i + 2] = (state >>> 16) & 255;
        pixels.data[i + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      return canvas.toDataURL("image/png");
    });
    expect(image.length * 40).toBeGreaterThan(16 * 1024 * 1024);
    const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
      { kind: "deck.begin", payload: { slides: 40 } },
      ...Array.from({ length: 40 }, (_, i) => [
        { kind: "slide.svg" as const, payload: { slide: i + 1,
          svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="30" y="60">Slide ${i + 1}</text><image x="50" y="90" width="400" height="400" href="${image}"/></svg>`,
        } },
        { kind: "checkpoint" as const, payload: { name: `slide-${i + 1}` } },
      ]).flat(),
      { kind: "output" }, { kind: "completed" },
    ] });
    let evictions = 0;
    page.on("websocket", ws => {
      if (new URL(ws.url()).pathname !== "/v1/stream") return;
      ws.on("framereceived", ({ payload }) => {
        if (JSON.parse(payload.toString()).evictedFromCache === true) evictions++;
      });
    });
    await page.reload();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const id = await submitOffice(page, "pptx", `Create a PowerPoint ${scenario.promptFlag}`, { explicit: true });
    const stage = page.locator('[data-live-stage-task][data-drawn-slides]');
    for (let slide = 1; slide <= 40; slide++) {
      await scenario.atCheckpoint(`slide-${slide}`, async () => {
        await expect(stage).toHaveAttribute("data-drawn-slides", String(slide), { timeout: 15_000 });
        if (slide === 40) {
          expect(evictions).toBeGreaterThan(0);
          await expect(stage).toBeVisible();
          await expect(page.getByText(/will appear in the finished/i)).toHaveCount(0);
        }
      });
    }
    await generatedFile(page, host, id, "pptx");
  } finally { await app.close(); }
});

test("S19 live-stage resets the workbook in the same editor session", async ({ userData }) => {
  const region = (payload: unknown) => ({ kind: "sheet_region" as const, payload });
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    region({ kind: "workbook_meta", title: "Old workbook", sheetNames: ["Old data", "Extra sheet"] }),
    region({ kind: "header", sheet: "Old data", index: 0, start: 0, rows: [["Category", "Amount"]], freezeRow: 1 }),
    region({ kind: "rows", sheet: "Old data", index: 0, start: 1, rows: [["Old row", "42"]] }),
    region({ kind: "chart", sheet: "Old data", index: 0, start: 1, chartType: "column", title: "Old chart", rangeA1: "A1:B2", rows: [["Old row", "42"]] }),
    { kind: "checkpoint", payload: { name: "before-reset" } },
    region({ kind: "reset", reason: "retry" }),
    { kind: "checkpoint", payload: { name: "after-reset" } },
    region({ kind: "workbook_meta", title: "Replacement", sheetNames: ["New data"] }),
    region({ kind: "header", sheet: "New data", index: 0, start: 0, rows: [["New header"]] }),
    region({ kind: "rows", sheet: "New data", index: 0, start: 1, rows: [["New row"]] }),
    { kind: "checkpoint", payload: { name: "fresh-content" } },
    { kind: "output" }, { kind: "completed" },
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
    const owner = page.getByTestId("shell-live-sheet").locator("iframe");
    const frame = owner.contentFrame();
    const draft = page.locator('[data-live-stage-draft="sheet"]');
    let session = "";
    await scenario.atCheckpoint("before-reset", async () => {
      await expect(frame.locator("html")).toHaveAttribute("data-live-stage-sheet-stats", /"sheets":2,"rows":1,"charts":1/);
      await expect(frame.locator(".sm-sheet-tab-container")).toContainText("Extra sheet");
      session = new URL((await owner.getAttribute("src"))!).searchParams.get("session")!;
      expect(session).toBeTruthy();
    });
    await scenario.atCheckpoint("after-reset", async () => {
      await expect(frame.locator("html")).toHaveAttribute("data-live-stage-reset", "sheet");
      expect(new URL((await owner.getAttribute("src"))!).searchParams.get("session")).toBe(session);
      const blankSurface = frame.locator("iframe").contentFrame();
      const tabs = blankSurface.locator(".sm-sheet-tab-container");
      await expect(tabs).toContainText("Sheet1");
      await expect(tabs).not.toContainText(/Old data|Extra sheet/);
      await expect(blankSurface.getByText("Old chart", { exact: true })).toHaveCount(0);
    });
    await scenario.atCheckpoint("fresh-content", async () => {
      await expect(frame.locator("html")).toHaveAttribute("data-live-stage-sheet-stats", /"sheets":1,"rows":1,"charts":0/);
      await expect(draft).toContainText("New row");
      await expect(draft).not.toContainText("Old row");
      expect(new URL((await owner.getAttribute("src"))!).searchParams.get("session")).toBe(session);
    });
    await generatedFile(page, host, id, "xlsx");
  } finally { await app.close(); }
});

test("S20 live-stage warns about an oversized row and writes the next row", async ({ userData }) => {
  const region = (payload: unknown) => ({ kind: "sheet_region" as const, payload });
  const scenario = await createLiveStageScenario(userData, { steps: [
    region({ kind: "workbook_meta", title: "Oversize report", sheetNames: ["Orders"] }),
    region({ kind: "header", sheet: "Orders", index: 0, start: 0, rows: [["Description"]] }),
    region({ kind: "rows", sheet: "Orders", index: 0, start: 1, rows: [["x".repeat(140_000)]] }),
    region({ kind: "rows", sheet: "Orders", index: 0, start: 2, rows: [["Next valid row"]] }),
    { kind: "checkpoint", payload: { name: "warning" } }, { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixture });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const seen: Array<[string, number]> = [];
    page.on("websocket", ws => {
      if (new URL(ws.url()).pathname !== "/v1/stream") return;
      ws.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(payload.toString());
        if (frame.liveProtocol === 2 && (frame.type === "xlsx.region" || frame.type === "preview.warning")) {
          seen.push([frame.type, frame.seq]);
        }
      });
    });
    await page.reload();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const id = await submitOffice(page, "xlsx", `Create an Excel workbook ${scenario.promptFlag}`, { explicit: true });
    await scenario.atCheckpoint("warning", async () => {
      await expect(page.getByText("1 items will appear in the final file", { exact: true })).toBeVisible();
      await expect(page.locator('[data-live-stage-draft="sheet"]')).toContainText("Next valid row");
      const native = page.getByTestId("shell-live-sheet").locator("iframe").contentFrame().locator("html");
      await expect(native).toHaveAttribute("data-live-stage-sheet-stats", /"rows":1/);
      expect(seen).toEqual([["xlsx.region", 1], ["xlsx.region", 2], ["preview.warning", 3], ["xlsx.region", 4]]);
    });
    await generatedFile(page, host, id, "xlsx");
  } finally { await app.close(); }
});

test("S22 live-stage orders staged Word sections and keeps the same native session through fallback", async ({ userData }, info) => {
  const doc = (payload: unknown) => ({ kind: "doc_block" as const, payload });
  const block = (section: number, offset: number, text: string) => doc({
    kind: "block", blockId: `s${section}-b${offset}`, index: section * 1000 + offset, block: { type: "paragraph", text },
  });
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    doc({ kind: "meta", title: "Staged report", outline: ["Start", "Finish"] }),
    block(3, 1, "Last paragraph"), block(3, 0, "Last section"),
    { kind: "checkpoint", payload: { name: "late-section" } },
    block(0, 0, "First section"),
    { kind: "checkpoint", payload: { name: "ordered" } },
    doc({ kind: "reset", reason: "fallback" }),
    { kind: "checkpoint", payload: { name: "rewriting" } },
    doc({ kind: "meta", title: "Replacement report" }),
    block(0, 0, "Replacement paragraph"),
    { kind: "checkpoint", payload: { name: "replacement" } },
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
    const { id } = await host<{ id: string }>("POST", "/v1/sessions", { title: "Staged Word report", folderId: "folder:default" });
    await page.reload();
    await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click();
    await host("POST", `/v1/sessions/${id}/turns`, { messageId: randomUUID(),
      text: `Create a Word report ${scenario.promptFlag}`,
      generation: { kind: "document", documentType: "docx", generationMode: "plan" },
    });
    const draft = page.locator('[data-live-stage-draft="doc"]');
    const stage = page.getByTestId("shell-live-doc");
    const owner = stage.locator("iframe");
    const native = owner.contentFrame().locator("html");
    let session: string | null;
    await scenario.atCheckpoint("late-section", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":2/);
      await expect(draft.locator("article p")).toHaveText(["Last section", "Last paragraph"]);
      session = await owner.getAttribute("src");
      expect(session).toContain("session=");
    });
    await scenario.atCheckpoint("ordered", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":3/);
      await expect(draft.locator("article p")).toHaveText(["First section", "Last section", "Last paragraph"]);
      await stage.screenshot({ path: info.outputPath("staged-order.png") });
    });
    await scenario.atCheckpoint("rewriting", async () => {
      await expect(stage.getByRole("status").filter({ hasText: /Rewriting another way|正在换一种方式重写/ })).toBeVisible();
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":3/);
      expect(await owner.getAttribute("src")).toBe(session);
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("staged-rewriting.png") });
    });
    await scenario.atCheckpoint("replacement", async () => {
      await expect(native).toHaveAttribute("data-live-stage-doc-stats", /"blocks":1/);
      await expect(draft.locator("article p")).toHaveText(["Replacement paragraph"]);
      await expect(draft).toHaveAttribute("data-draft-concealed", "true");
      expect(await owner.getAttribute("src")).toBe(session);
      await stage.screenshot({ path: info.outputPath("staged-replacement.png") });
    });
    await generatedFile(page, host, id, "docx");
  } finally {
    await app.close();
  }
});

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
