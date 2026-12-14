import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { expect, test } from "./support/v2-desktop";
import { expectStageEdge } from "./support/stage-edge";
import { readLiveStageTrace } from "./support/live-stage-trace";

type Output = { id: string; path: string; artifactTaskId?: string };

test.describe("E2E-T2-W: unified native Kit Writer live stage", () => {
  test("E2E-T2-W1: shows pre-stream doc GeneratingStage, streams paragraphs into real Kit Writer, then auto-opens final .docx", async ({ page, hostRequest }) => {
    test.setTimeout(120_000);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const reachedFinal = Promise.withResolvers<void>();
    let step = 0;
    let firstParagraphSentAt = 0;

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (!JSON.parse(Buffer.concat(chunks).toString()).stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "资料整理" } }] }));
        return;
      }
      const n = ++step;
      if (n === 1) await first.promise;
      else if (n === 2) await second.promise;
      else { reachedFinal.resolve(); await finish.promise; }
      if (res.destroyed) return;
      const delta = n > 2 ? { content: "Ready" } : {
        tool_calls: [{
          index: 0,
          id: `write${n}`,
          type: "function",
          function: {
            name: "write_draft_paragraph",
            arguments: JSON.stringify({
              id: `p${n}`,
              title: n === 1 ? "俄乌战争现状总结" : "主要资料来源",
              section: n === 1 ? "概述" : "主要资料来源",
              text: n === 1 ? "本节汇总报告所覆盖的议题。" : "本节列出报告引用的公开资料。",
            }),
          },
        }],
      };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (n === 1) firstParagraphSentAt = Date.now();
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: n > 2 ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });

    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      await hostRequest("PUT", "/v1/models", {
        type: "openai", protocol: "chat", model: "stage-fixture",
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID(),
      });

      const composer = page.locator("textarea[data-draft]:visible").first();
      await composer.fill("生成一份名为《俄乌战争现状总结》的 Word 文档。");
      await composer.press("Enter");

      // Phase 1 pre-stream branded GeneratingStage appears immediately (workspace is NOT collapsed).
      await expect(page.locator("[data-generating-stage='true'][data-stage-kind='doc']")).toBeVisible({ timeout: 20_000 });
      await expect(page.locator("[data-word-draft]")).toHaveCount(0);
      await expectStageEdge(page);
      await page.screenshot({ path: test.info().outputPath("document-stage-edge.png") });

      // Stream first paragraph -> real native Kit Writer live stage mounts.
      first.resolve();
      await expect(page.locator('[data-live-stage-draft="doc"]')).toContainText("本节汇总报告所覆盖的议题。");
      const trace = (await readLiveStageTrace(page)).at(-1)!;
      const firstContent = trace.marks.find(mark => mark.name === "first_real_content")!;
      expect(firstParagraphSentAt).toBeGreaterThan(0);
      expect(trace.startedAt + firstContent.ms - firstParagraphSentAt).toBeLessThanOrEqual(500);
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
      const liveDoc = page.getByTestId("shell-live-doc");
      await expect(liveDoc).toBeVisible({ timeout: 30_000 });
      await expect(liveDoc).toHaveAttribute("data-stage-kind", "doc");
      await expect(liveDoc.getByTestId("shell-live-stage-lock")).toBeVisible();
      await expectStageEdge(page);

      const writerFrame = liveDoc.locator("iframe").first();
      await expect(writerFrame).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => {
        const handle = await writerFrame.elementHandle();
        const frame = await handle?.contentFrame();
        if (!frame) return 0;
        const raw = await frame.evaluate(() => document.documentElement.dataset.liveStageDocStats ?? "");
        if (!raw) return 0;
        return (JSON.parse(raw) as { blocks?: number }).blocks ?? 0;
      }, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

      // Stream second paragraph and finish -> smooth auto-handoff to final editable `.docx`.
      second.resolve();
      await reachedFinal.promise;
      await expect.poll(async () => {
        const handle = await writerFrame.elementHandle();
        const frame = await handle?.contentFrame();
        if (!frame) return 0;
        const raw = await frame.evaluate(() => document.documentElement.dataset.liveStageDocStats ?? "");
        if (!raw) return 0;
        return (JSON.parse(raw) as { blocks?: number }).blocks ?? 0;
      }, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);

      finish.resolve();
      const files = () => hostRequest<Output[]>("GET", "/v1/files");
      await expect.poll(async () => (await files()).filter(f => f.path.endsWith(".docx")).length, { timeout: 30_000 }).toBe(1);
      const file = (await files()).find(f => f.path.endsWith(".docx"))!;
      expect(basename(file.path)).toBe("俄乌战争现状总结.docx");
      const xml = strFromU8(unzipSync(await readFile(file.path))["word/document.xml"]);
      expect(xml).toContain("主要资料来源");
      expect(xml).toContain("俄乌战争现状总结");
      expect(xml).toContain("本节汇总报告所覆盖的议题。");
      expect(xml).toContain("本节列出报告引用的公开资料。");
      await expect(page.locator("[data-file-editor]")).toHaveAttribute("data-file-editor", file.id, { timeout: 20_000 });
      await expect(liveDoc).toHaveCount(0, { timeout: 15_000 });
      await expect(page.locator("[data-generating-stage]")).toHaveCount(0);
    } finally {
      first.resolve(); second.resolve(); finish.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("E2E-T3-03: preserves partial content in real Kit Writer on failure with Retry and Close actions", async ({ page, hostRequest }) => {
    test.setTimeout(120_000);
    const first = Promise.withResolvers<void>();
    const failTurn = Promise.withResolvers<void>();
    let step = 0;

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (!JSON.parse(Buffer.concat(chunks).toString()).stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Failure test" } }] }));
        return;
      }
      const n = ++step;
      if (n === 1 || n === 3) {
        await first.promise;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: `write${n}`,
                type: "function",
                function: {
                  name: "write_draft_paragraph",
                  arguments: JSON.stringify({ id: "p1", title: "Incident Report", section: "Summary", text: "Initial partial summary." }),
                },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\ndata: [DONE]\n\n`);
        return;
      }
      await failTurn.promise;
      res.writeHead(400);
      res.end("Fixture mid-run failure");
    });

    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      await hostRequest("PUT", "/v1/models", {
        type: "openai", protocol: "chat", model: "stage-fixture",
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID(),
      });

      const composer = page.locator("textarea[data-draft]:visible").first();
      await composer.fill("Create a Word document for incident report.");
      await composer.press("Enter");

      first.resolve();
      const liveDoc = page.getByTestId("shell-live-doc");
      await expect(liveDoc).toBeVisible({ timeout: 30_000 });
      const writerFrame = liveDoc.locator("iframe").first();
      await expect.poll(async () => {
        const handle = await writerFrame.elementHandle();
        const frame = await handle?.contentFrame();
        if (!frame) return 0;
        const raw = await frame.evaluate(() => document.documentElement.dataset.liveStageDocStats ?? "");
        return raw ? (JSON.parse(raw) as { blocks?: number }).blocks ?? 0 : 0;
      }, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

      // Trigger mid-run failure -> partial Kit Writer content stays visible with Retry & Close buttons.
      failTurn.resolve();
      const errorBanner = liveDoc.locator(".shell-live-stage-note--error[role='alert']");
      await expect(errorBanner).toBeVisible({ timeout: 20_000 });
      await expect(errorBanner.locator("[data-act='live-stage-retry']")).toBeVisible();
      const closeBtn = errorBanner.locator("[data-act='live-stage-close']");
      await expect(closeBtn).toBeVisible();

      // Retry must reach the model again. Fail that attempt too so we can exercise Close.
      await errorBanner.locator("[data-act='live-stage-retry']").click();
      await expect.poll(() => step).toBe(4);
      await expect(errorBanner).toBeVisible({ timeout: 20_000 });

      // Click Close -> cleanly unmounts live stage.
      await closeBtn.click();
      await expect(liveDoc).toHaveCount(0, { timeout: 15_000 });
    } finally {
      first.resolve(); failTurn.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
