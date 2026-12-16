import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";

test.describe("spinner reduced-motion, Responses CoT UX, and natural-language document routing", () => {
  test("keeps .dx-spinner rotating gently at 2.4s under reduceMotion, streams Responses CoT into 180px viewport, and expands in 1 click on completion", async ({ page, hostRequest }) => {
    test.setTimeout(90_000);
    const cotGate = Promise.withResolvers<void>();
    const finishGate = Promise.withResolvers<void>();
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      seenBodies.push({ url: req.url ?? "", body });
      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_title",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "CoT Verification Chat" }] }],
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      await cotGate.promise;
      const longCoT = `**Analyzing the request**\n${"Checking structure, sources, and key points for the briefing. ".repeat(6)}`;
      res.write(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: longCoT })}\n\n`);
      await finishGate.promise;
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "All verified." })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "All verified." }] }],
          usage: { input_tokens: 12, output_tokens: 4, output_tokens_details: { reasoning_tokens: 48 } },
        },
      })}\n\n`);
      res.end();
    });

    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };

      // Enable in-app Reduce Motion (`#shell.dx-reduced`) and reload so the preference is active.
      await page.evaluate(() => {
        localStorage.setItem("officedex.shell.settings", JSON.stringify({
          permission: "full", enterToSend: true, customInstructions: "", reduceMotion: true,
        }));
      });
      await page.reload();
      await expect(page.locator("#shell.dx-reduced")).toBeVisible();

      await hostRequest("PUT", "/v1/models", {
        type: "openai",
        protocol: "responses",
        model: "gpt-5-fixture",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: randomUUID(),
      });

      const composer = page.locator("[data-draft]:visible").first();
      await composer.fill("Explain how OfficeDex streaming works in 2 sentences.");
      await composer.press("Enter");

      await expect(page.locator(".dx-agent-run .dx-spinner")).toBeVisible();
      await expect(page.locator("#dx-sidebar .dx-spinner").first()).toBeVisible();

      // Verify both spinners rotate gently at 2.4s linear infinite under #shell.dx-reduced,
      // and the awaiting-first-token attribute is active before CoT starts.
      const preToken = await page.evaluate(async () => {
        const side = document.querySelector("#dx-sidebar .dx-spinner");
        const run = document.querySelector(".dx-agent-run .dx-spinner");
        const label = document.querySelector(".dx-agent-status-live");
        const snap = (el: Element | null) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            dur: cs.animationDuration,
            iter: cs.animationIterationCount,
            state: cs.animationPlayState,
            transform: cs.transform,
          };
        };
        const s0 = { side: snap(side), run: snap(run) };
        await new Promise(r => setTimeout(r, 350));
        const s1 = { side: snap(side), run: snap(run) };
        return { awaitingToken: label?.getAttribute("data-awaiting-token"), s0, s1 };
      });
      expect(preToken.awaitingToken).toBe("true");
      expect(preToken.s0.side?.dur).toBe("2.4s");
      expect(preToken.s0.side?.iter).toBe("infinite");
      expect(preToken.s0.side?.state).toBe("running");
      expect(preToken.s0.run?.dur).toBe("2.4s");
      expect(preToken.s0.run?.iter).toBe("infinite");
      expect(preToken.s0.run?.state).toBe("running");
      expect(preToken.s0.side?.transform).not.toBe(preToken.s1.side?.transform);
      expect(preToken.s0.run?.transform).not.toBe(preToken.s1.run?.transform);

      // Release Responses CoT summary and verify reasoning.summary="auto" + 180px live viewport.
      cotGate.resolve();
      const liveThought = page.locator('[data-agent-thought="live"]');
      await expect(liveThought).toBeVisible();
      await expect(liveThought).toContainText("Analyzing the request");
      const liveMetrics = await page.evaluate(() => {
        const el = document.querySelector('[data-agent-thought="live"]');
        const label = document.querySelector(".dx-agent-status-live");
        return {
          maxHeight: el ? getComputedStyle(el).maxHeight : null,
          awaitingToken: label?.getAttribute("data-awaiting-token"),
        };
      });
      expect(liveMetrics.maxHeight).toBe("180px");
      expect(liveMetrics.awaitingToken).toBeNull();
      const streamReq = seenBodies.find(item => item.body.stream === true);
      expect(streamReq?.body.reasoning).toEqual({ summary: "auto" });

      // Finish turn and verify 1-click CoT expansion (no double-folding on latest thought).
      finishGate.resolve();
      await expect(page.locator('.dx-agent-run[data-status="completed"]')).toBeVisible();
      await page.locator('[data-agent-progress] > summary').click();
      const folded = page.locator('[data-agent-thought="folded"]');
      await expect(folded).toBeVisible();
      await expect(folded).toHaveAttribute("open", "");
      await expect(folded.locator(".dx-agent-thought-body")).toBeVisible();
    } finally {
      cotGate.resolve();
      finishGate.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("routes natural-language Word deliverable prompt directly into Word GeneratingStage without manual format selection", async ({ userData }) => {
    test.setTimeout(90_000);
    const app = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: path.resolve("e2e/fixtures/live-stage-officecli.mjs"),
    });
    // Word first requests a draft from the model, before starting the CLI.
    const model = createServer(request => request.resume());
    try {
      await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      const hostRequest = requestDesktopHost(page);
      const { port } = model.address() as { port: number };
      await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "routing-fixture",
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "fixture" });
      await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
      await page.reload();
      await expect(page.locator(".dx-home-composer [data-act=model-picker]")).toHaveAccessibleName(/routing-fixture/);
      await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();

      const composer = page.locator("[data-draft]:visible").first();
      await composer.fill("2 总结一下俄乌战争最新进展的 word 文档，2页左右。");
      await composer.press("Enter");

      const skeleton = page.getByTestId("shell-generating-stage");
      await expect(skeleton).toBeVisible({ timeout: 20_000 });
      await expect(skeleton).toHaveAttribute("data-stage-kind", "doc");
      const prewarm = page.getByTestId("shell-live-doc");
      await expect(prewarm).toHaveAttribute("aria-hidden", "true");
      await expect(prewarm).toHaveAttribute("inert", "");

      // While split chat pane is narrow beside the live generating stage, verify:
      // 1) Every visible spinner, icon, and avatar stays 1:1 (no oval distortion).
      // 2) Long status labels + active step labels + live detail never crush text into 1-char columns.
      const layoutCheck = await page.evaluate(() => {
        const spinners = [...document.querySelectorAll<HTMLElement>(".dx-spinner")]
          .filter(el => el.offsetParent !== null)
          .map(el => {
            const r = el.getBoundingClientRect();
            return {
              parent: el.parentElement?.className ?? "",
              w: Number(r.width.toFixed(2)),
              h: Number(r.height.toFixed(2)),
              flexShrink: getComputedStyle(el).flexShrink,
            };
          });
        const icons = [...document.querySelectorAll<Element>(".dx-icon, svg.lucide, .dx-avatar")]
          .filter(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map(el => {
            const r = el.getBoundingClientRect();
            return {
              cls: el.getAttribute("class") ?? "",
              w: Number(r.width.toFixed(2)),
              h: Number(r.height.toFixed(2)),
            };
          });

        // Probe exact narrow split-pane status bar + step layout with long label and long live detail.
        const host = document.querySelector(".dx-agent-run") ?? document.querySelector("#dx-conversation");
        let probe: {
          statusSpinnerW: number;
          statusSpinnerH: number;
          stepSpinnerW: number;
          stepSpinnerH: number;
          labelW: number;
          labelH: number;
          detailW: number;
          detailTop: number;
          labelBottom: number;
        } | null = null;
        if (host) {
          const wrap = document.createElement("div");
          wrap.innerHTML = `
            <div class="dx-agent-process-summary">
              <span class="dx-agent-run-status">
                <span class="dx-spinner"></span>
                <span class="dx-agent-status-label">Expanding a short PPT brief into a fuller generation prompt</span>
              </span>
              <span class="dx-agent-process-meta">1 of 2 steps</span>
            </div>
            <ol class="dx-agent-steps">
              <li class="dx-agent-step" data-step-state="running">
                <span class="dx-step-indicator"><span class="dx-spinner"></span></span>
                <div class="dx-agent-step-row">
                  <span>Searching the web for facts to ground the presentation</span>
                  <small class="dx-step-detail">Still waiting on web research service (elapsed 25s)</small>
                </div>
              </li>
            </ol>
          `;
          host.appendChild(wrap);
          const statusSp = wrap.querySelector<HTMLElement>(".dx-agent-run-status > .dx-spinner")!.getBoundingClientRect();
          const stepSp = wrap.querySelector<HTMLElement>(".dx-step-indicator > .dx-spinner")!.getBoundingClientRect();
          const lb = wrap.querySelector<HTMLElement>(".dx-agent-step-row > span")!.getBoundingClientRect();
          const dt = wrap.querySelector<HTMLElement>(".dx-step-detail")!.getBoundingClientRect();
          probe = {
            statusSpinnerW: Number(statusSp.width.toFixed(2)),
            statusSpinnerH: Number(statusSp.height.toFixed(2)),
            stepSpinnerW: Number(stepSp.width.toFixed(2)),
            stepSpinnerH: Number(stepSp.height.toFixed(2)),
            labelW: Number(lb.width.toFixed(2)),
            labelH: Number(lb.height.toFixed(2)),
            detailW: Number(dt.width.toFixed(2)),
            detailTop: Number(dt.top.toFixed(2)),
            labelBottom: Number(lb.bottom.toFixed(2)),
          };
          wrap.remove();
        }
        return { spinners, icons, probe };
      });
      expect(layoutCheck.spinners.length).toBeGreaterThan(0);
      for (const sp of layoutCheck.spinners) {
        expect(sp.flexShrink).toBe("0");
        expect(Math.abs(sp.w - sp.h)).toBeLessThan(0.5);
        expect(sp.w).toBeGreaterThanOrEqual(12);
      }
      for (const ic of layoutCheck.icons) {
        expect(Math.abs(ic.w - ic.h)).toBeLessThan(0.5);
      }
      expect(layoutCheck.probe).not.toBeNull();
      expect(Math.abs(layoutCheck.probe!.statusSpinnerW - layoutCheck.probe!.statusSpinnerH)).toBeLessThan(0.5);
      expect(layoutCheck.probe!.statusSpinnerW).toBeCloseTo(16, 0);
      expect(Math.abs(layoutCheck.probe!.stepSpinnerW - layoutCheck.probe!.stepSpinnerH)).toBeLessThan(0.5);
      expect(layoutCheck.probe!.stepSpinnerW).toBeCloseTo(13, 0);
      expect(layoutCheck.probe!.labelW).toBeGreaterThanOrEqual(160);
      expect(layoutCheck.probe!.detailW).toBeGreaterThanOrEqual(160);
      expect(layoutCheck.probe!.detailTop).toBeGreaterThanOrEqual(layoutCheck.probe!.labelBottom - 1);

      // Also verify the host recorded a docx generation turn rather than falling back to plain chat.
      const sessions = await hostRequest<Array<{ id: string; conversationId?: string }>>("GET", "/v1/sessions");
      expect(sessions.length).toBeGreaterThan(0);
      const details = await Promise.all(
        sessions.map(item =>
          hostRequest<{ task?: { documentType?: string }; documentType?: string }>(
            "GET",
            `/v1/sessions/${encodeURIComponent(item.conversationId ?? item.id)}/projection`,
          ),
        ),
      );
      expect(details.some(item => (item.task?.documentType ?? item.documentType) === "docx")).toBe(true);
    } finally {
      model.closeAllConnections();
      model.close();
      await app.close();
    }
  });
});
