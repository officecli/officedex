import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { attachLiveStageTrace, readLiveStageTrace } from "./support/live-stage-trace";
import { editorReady, generatedFile, partText, submitOffice } from "./support/v2-generation";

const binary = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));
const boundary = (name: string) => ({ kind: "checkpoint" as const, payload: { name } });
const slide = (index: number, delayMs = 0) => ({ kind: "slide.svg" as const, delayMs, payload: {
  slide: index,
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="80">Draft ${index}</text></svg>`,
} });
const sheets = ["Overview", "North", "South", "West"];
const row = (index: number, start: number) => ({ kind: "sheet_region" as const, payload: {
  kind: "rows", sheet: sheets[index], index, start, rows: [[`${sheets[index]} ${start}`]],
} });

const cases = [
  { format: "pptx", suite: "slides", native: "deck", prompt: "PowerPoint presentation",
    first: { kind: "vibe_outline", payload: { outline: { slides: [
      { slide: 1, title: "Review plan", bullets: ["Known milestone"] },
      { slide: 2, title: "Risks" }, { slide: 3, title: "Owners" },
    ] } } }, text: "Known milestone",
    rest: [slide(1, 3_000), boundary("first-native"), slide(2), slide(3)] },
  { format: "xlsx", suite: "sheet", native: "sheet", prompt: "Excel workbook",
    first: { kind: "sheet_region", payload: {
      kind: "header", sheet: "Overview", index: 0, start: 0, rows: [["Quarter"]],
    } }, text: "Quarter",
    rest: [
      { kind: "sheet_region", payload: { kind: "workbook_meta", sheetNames: sheets } },
      ...[0, 2, 1, 3, 2, 0, 3, 1].map((index, at) => row(index, at < 4 ? 1 : 2)),
    ] },
] as const;

for (const example of cases) {
  test(`live-stage ttfc ${example.format}: preview, native writes, and final artifact`, async ({ userData }, info) => {
    const scenario = await createLiveStageScenario(userData, { steps: [
      boundary("prewarm"), example.first, boundary("first-content"),
      ...example.rest, boundary("preview-complete"), { kind: "output" }, { kind: "completed" },
    ] });
    const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: binary });
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      const host = requestDesktopHost(page);
      await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
        model: "fixture", apiKey: "fixture" });
      await host("PUT", "/v1/models/selection", { id: "custom" });
      const session = await submitOffice(page, example.format, `Create a ${example.prompt} ${scenario.promptFlag}`, { explicit: true });
      const native = page.getByTestId(`shell-live-${example.native}`);
      const inner = native.locator("iframe").contentFrame().locator("html");
      const draft = page.locator(`[data-live-stage-draft="${example.suite}"]`);
      const trace = async () => (await readLiveStageTrace(page)).at(-1);
      const moment = async (mark: string) => {
        const latest = await trace();
        const receipt = latest?.marks.find(item => item.name === mark);
        return latest && receipt ? latest.startedAt + receipt.ms : undefined;
      };
      const timing = async (mark: string, sentAt: number, upper: number) => {
        await expect.poll(() => moment(mark), { timeout: 10_000 }).toBeDefined();
        expect((await moment(mark))! - sentAt, mark).toBeLessThanOrEqual(upper);
      };
      await scenario.atCheckpoint("prewarm", async () => {
        await expect.poll(() => moment("prewarm.ready"), { timeout: 12_000 }).toBeDefined();
        await expect(native).toHaveCSS("opacity", "0");
        await expect(page.locator("[data-generating-stage]")).toBeVisible();
      });
      await scenario.atCheckpoint("first-content", async sentAt => {
        await expect(draft).toContainText(example.text, { timeout: 10_000 });
        await timing("first_real_content", sentAt, 500);
        await timing("skeleton.hidden", (await moment("first_real_content"))!, 50);
        if (example.format === "pptx") {
          await expect(draft.locator("[data-draft-slide]")).toHaveCount(3);
          expect(await moment("first_native_frame")).toBeUndefined();
        } else {
          await timing("first_native_frame", sentAt, 300);
        }
        await page.evaluate(() => {
          const root = document.querySelector("[data-canvas-host]");
          if (!root) throw new Error("Missing canvas host");
          const matches = (node: Node) => node instanceof Element &&
            (node.matches("[data-generating-stage]") || Boolean(node.querySelector("[data-generating-stage]")));
          new MutationObserver(changes => {
            if (changes.some(change => [...change.addedNodes].some(matches))) {
              root.setAttribute("data-fixture-skeleton-remounted", "");
            }
          }).observe(root, { childList: true, subtree: true });
        });
      });
      if (example.format === "pptx") {
        await scenario.atCheckpoint("first-native", async sentAt => timing("first_native_frame", sentAt, 300));
      }
      await scenario.atCheckpoint("preview-complete", async () => {
        if (example.format === "pptx") await expect(native).toHaveAttribute("data-drawn-slides", "3");
        if (example.format === "xlsx") {
          await expect(inner).toHaveAttribute("data-live-stage-sheet-stats", /"rows":8/);
          const stats = JSON.parse((await inner.getAttribute("data-live-stage-sheet-stats"))!);
          expect(stats.sheets).toBe(4);
          expect(stats.sheetSwitches).toBeLessThanOrEqual(3);
        }
        await expect(page.locator("[data-generating-stage], [data-fixture-skeleton-remounted]")).toHaveCount(0);
      });
      const { file } = await generatedFile(page, host, session, example.format);
      await editorReady(page, file, example.format);
      await expect(native).toHaveCount(0);
      await expect(page.locator("[data-fixture-skeleton-remounted]")).toHaveCount(0);
      await attachLiveStageTrace(page, info);
    } finally { await app.close(); }
  });
}

test("live-stage ttfc docx: late title and repeated blocks keep their anchors", async ({ page, hostRequest }, info) => {
  await page.addInitScript(() => {
    if (location.origin !== "https://editor.officedex.local" || window === window.top) return;
    const pending = new Map<string, number>();
    window.addEventListener("message", event => {
      if (event.source !== parent || event.origin !== "https://workspace.officedex.local" ||
          event.data?.type !== "kit:port" || !event.ports[0]) return;
      event.ports[0].addEventListener("message", ({ data }) => {
        if (data?.method === "view.restoreCamera" && data.position?.suite === "document" &&
            Number.isSafeInteger(data.position.paragraph)) pending.set(data.id, data.position.paragraph);
      });
    }, true);
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (data, ...rest) {
      const paragraph = pending.get(data?.id);
      if (paragraph !== undefined) {
        pending.delete(data.id);
        if (data.ok === true && data.result === true) {
          document.documentElement.dataset.fixtureRestoredParagraph = String(paragraph);
        }
      }
      return Reflect.apply(send, this, [data, ...rest]);
    };
  });
  const first = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const revisions = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const paragraph = (index: number, text = `Paragraph ${index + 1} was written as part of the review.`,
    title = "Twenty-block report") => ({ title, id: `p-${index}`, text });
  const finalText = "The fifth paragraph now contains the final revision.";
  const batches = [
    [paragraph(0, undefined, "Working title")],
    Array.from({ length: 9 }, (_, index) => paragraph(index + 1)),
    Array.from({ length: 10 }, (_, index) => paragraph(index + 10)),
    [paragraph(4, "First revision of the fifth paragraph.")],
    [paragraph(4, "Second revision of the fifth paragraph.")],
    [paragraph(4, finalText)],
  ];
  let index = 0;
  let sentAt = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (!JSON.parse(Buffer.concat(chunks).toString()).stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Word review" } }] }));
      return;
    }
    const step = index++;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step === 0) {
      response.flushHeaders();
      listening.resolve();
      await first.promise;
    }
    if (step === 1) await rest.promise;
    if (step === 3) await revisions.promise;
    if (step >= batches.length) await finish.promise;
    if (response.destroyed) return;
    const batch = batches[step];
    const delta = batch ? { tool_calls: batch.map((args, call) => ({
      index: call, id: `word-${step}-${call}`, type: "function",
      function: { name: "write_draft_paragraph", arguments: JSON.stringify(args) },
    })) } : { content: "Ready" };
    if (step === 0) sentAt = Date.now();
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: batch ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", {
      type: "openai", protocol: "chat", model: "stage-fixture", apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    await page.reload();
    await expect(page.locator(".dx-home-composer [data-act=model-picker]")).toHaveAccessibleName(/stage-fixture/);
    const session = await submitOffice(page, "docx", "Create a Word document about the project review.", { explicit: true });
    const draft = page.locator('[data-live-stage-draft="doc"]');
    const native = page.getByTestId("shell-live-doc");
    const stats = native.locator("iframe").contentFrame().locator("html");
    await expect(native).toHaveCSS("opacity", "0");
    await expect.poll(async () => (await readLiveStageTrace(page)).at(-1)?.marks.map(mark => mark.name)).toContain("prewarm.ready");
    await listening.promise;
    first.resolve();
    await expect(draft).toContainText("Paragraph 1 was written");
    await expect(native).toHaveCSS("opacity", "1");
    const trace = (await readLiveStageTrace(page)).at(-1)!;
    const mark = (name: string) => trace.startedAt + trace.marks.find(item => item.name === name)!.ms;
    expect(sentAt).toBeGreaterThan(0);
    expect(mark("first_real_content") - sentAt).toBeLessThanOrEqual(500);
    expect(mark("first_native_frame") - sentAt).toBeLessThanOrEqual(300);
    expect(mark("skeleton.hidden") - mark("first_real_content")).toBeLessThanOrEqual(50);
    rest.resolve();
    await expect(stats).toHaveAttribute("data-live-stage-doc-stats", /"blocks":20/);
    await expect(draft.locator("h1")).toHaveText("Twenty-block report");
    revisions.resolve();
    const paragraphs = draft.locator(".dx-draft-doc p");
    await expect(paragraphs).toHaveCount(20);
    await expect(paragraphs.nth(4)).toHaveText(finalText);
    await expect(paragraphs.nth(5)).toContainText("Paragraph 6");
    await expect(stats).toHaveAttribute("data-live-stage-doc-stats", /"blocks":20/);
    await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    finish.resolve();
    const { file } = await generatedFile(page, hostRequest, session, "docx");
    const savedText = await partText(file.path, /^word\/document\.xml$/);
    expect(savedText.split(finalText)).toHaveLength(2);
    expect(savedText).not.toContain("Working title");
    expect(savedText).toContain("Twenty-block report");
    expect(savedText.indexOf("Twenty-block report")).toBeLessThan(savedText.indexOf("Paragraph 1 was written"));
    const final = await editorReady(page, file, "docx");
    await expect(final.locator("html")).toHaveAttribute("data-fixture-restored-paragraph", "5");
    await expect(native).toHaveCount(0);
    await attachLiveStageTrace(page, info);
  } finally {
    first.resolve();
    rest.resolve();
    revisions.resolve();
    finish.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
