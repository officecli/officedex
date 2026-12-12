import { readdir } from "node:fs/promises";
import { expect, launchDesktop, test } from "./support/v2-desktop";

/**
 * E2E-T3-01 & E2E-T3-05: Direct multi-suite native Kit live stage verification
 * exercising real Electron preload, Main single-slot controller, Offline Kit
 * iframes (`presentation`, `sheet`, `document`), MessagePort handoff, rich
 * sheet/doc commands, XSS sanitization, and scratch directory cleanup.
 */
test.describe("unified multi-suite native Kit live stage smoke", () => {
  test("E2E-T3-01 & E2E-T3-05: cycles presentation -> sheet -> document live stages and sanitizes XSS in real Kit Writer", async ({ userData }) => {
    test.setTimeout(120_000);
    const app = await launchDesktop(userData);
    try {
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await page.addInitScript(() => {
        const frames = new Map<string, HTMLIFrameElement>();
        (globalThis as Record<string, unknown>).__odxUnifiedRegister = (id: string, frame: HTMLIFrameElement) => {
          frames.set(id, frame);
        };
        window.addEventListener("message", event => {
          const id = event.data?.id;
          if (typeof id !== "string") return;
          const frame = frames.get(id);
          if (!frame) return;
          if (event.origin === "https://offline.shimo-office.local" && event.data?.type === "kit:connect") {
            event.stopImmediatePropagation();
            (window as unknown as { documents: { connect(sessionId: string): void } }).documents.connect(id);
            return;
          }
          if (event.origin === location.origin && event.data?.type === "host:port" && event.ports[0]) {
            event.stopImmediatePropagation();
            frames.delete(id);
            frame.contentWindow?.postMessage({ type: "kit:port", sessionId: id }, "https://offline.shimo-office.local", event.ports);
          }
        });
      });
      await page.reload();
      await expect(page.locator("#dx-sidebar")).toBeVisible();
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();

      async function mountLiveSuite(suite: "presentation" | "sheet" | "document") {
        const sess = await page.evaluate(
          s => window.documents.editor.openLiveStage!({ requestId: crypto.randomUUID(), suite: s }),
          suite,
        );
        expect(sess.suite).toBe(suite);
        await page.evaluate(async info => {
          document.getElementById("odx-unified-smoke")?.remove();
          const container = document.createElement("div");
          container.id = "odx-unified-smoke";
          container.style.cssText = "position:fixed;inset:0;z-index:9999;background:#fff";
          document.body.append(container);
          const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out mounting ${info.suite}`)), 25_000);
            const unsub = window.documents.editor.onEvent(evt => {
              if (evt.sessionId !== info.sessionId) return;
              if (evt.type === "state") { clearTimeout(timer); unsub(); resolve(); }
              else if (evt.type === "failure") { clearTimeout(timer); unsub(); reject(new Error(evt.detail)); }
            });
          });
          const frame = document.createElement("iframe");
          frame.id = "odx-unified-frame";
          frame.src = `https://offline.shimo-office.local/index.html?suite=${info.suite}&session=${encodeURIComponent(info.sessionId)}&locale=en`;
          frame.style.cssText = "width:100%;height:100%;border:0";
          (globalThis as unknown as { __odxUnifiedRegister(id: string, el: HTMLIFrameElement): void })
            .__odxUnifiedRegister(info.sessionId, frame);
          container.append(frame);
          await ready;
        }, sess);
        return sess;
      }

      // 1. Presentation -> cleanly close
      const pptSess = await mountLiveSuite("presentation");
      await page.evaluate(id => window.documents.editor.close(id), pptSess.sessionId);

      // 2. Sheet -> apply workbook_meta + rich header + rows + chart -> verify real Kit Sheet stats -> cleanly close
      const sheetSess = await mountLiveSuite("sheet");
      const sheetResults = await page.evaluate(async id => {
        const r1 = await window.documents.editor.command(id, {
          id: crypto.randomUUID(),
          method: "stage.applySheetRegion",
          region: {
            kind: "workbook_meta",
            title: "Unified Smoke",
            sheetNames: ["Summary", "Detail"],
            theme: { primaryHex: "#2F5E4E", headerBgHex: "#2F5E4E", headerFgHex: "#FFFFFF", zebraBgHex: "#F5F8F6" },
          },
        });
        const r2 = await window.documents.editor.command(id, {
          id: crypto.randomUUID(),
          method: "stage.applySheetRegion",
          region: {
            kind: "header",
            sheet: "Summary",
            index: 0,
            start: 0,
            title: "Summary",
            summary: [{ label: "Total", value: "$300" }],
            columns: [{ label: "Item", width: 16 }, { label: "Amount", width: 12, format: "currency", align: "right" }],
            rows: [["Item", "Amount"]],
            freezeRow: 4,
          },
        });
        const r3 = await window.documents.editor.command(id, {
          id: crypto.randomUUID(),
          method: "stage.applySheetRegion",
          region: {
            kind: "rows",
            sheet: "Summary",
            index: 0,
            start: 1,
            rows: [["Alpha", "100"], ["Beta", "200"], ["Total", "=SUM(B5:B6)"]],
            isTotalsRow: true,
          },
        });
        return { r1, r2, r3 };
      }, sheetSess.sessionId);
      expect((sheetResults.r3 as { ok?: boolean; result?: { rows?: number; sheets?: number } }).ok).toBe(true);
      expect((sheetResults.r3 as { result?: { rows?: number; sheets?: number } }).result?.rows).toBe(3);
      expect((sheetResults.r3 as { result?: { rows?: number; sheets?: number } }).result?.sheets).toBe(2);
      await page.evaluate(id => window.documents.editor.close(id), sheetSess.sessionId);

      // 3. Document -> apply meta + heading + XSS paragraph + bullets + callout + table -> verify zero XSS + stats -> close
      const docSess = await mountLiveSuite("document");
      const docResults = await page.evaluate(async id => {
        const ops = [
          { kind: "meta", title: "Security & Architecture", subtitle: "Unified Word Live Stage", themePreset: "executive" },
          { kind: "block", blockId: "b1", index: 0, block: { type: "heading", level: 1, text: "Overview" } },
          {
            kind: "block",
            blockId: "b2",
            index: 1,
            block: {
              type: "paragraph",
              text: '**Validated** prose <script>window.__xss=1</script> <img src=x onerror="window.__xss=2">',
            },
          },
          { kind: "block", blockId: "b3", index: 2, block: { type: "bullets", items: ["First point", "Second point"] } },
          { kind: "block", blockId: "b4", index: 3, block: { type: "callout", title: "Note", text: "Strict sanitization active", tone: "accent" } },
          { kind: "block", blockId: "b5", index: 4, block: { type: "table", title: "Matrix", columns: ["Suite", "Mode"], rows: [["Word", "Kit"], ["Excel", "Kit"]] } },
        ];
        let last;
        for (const op of ops) {
          last = await window.documents.editor.command(id, {
            id: crypto.randomUUID(),
            method: "stage.applyDocBlock",
            op,
          } as Parameters<typeof window.documents.editor.command>[1]);
        }
        return last;
      }, docSess.sessionId);
      expect((docResults as { ok?: boolean }).ok).toBe(true);
      expect((docResults as { result?: { blocks?: number; headings?: number; tables?: number } }).result?.blocks).toBe(5);
      expect((docResults as { result?: { headings?: number } }).result?.headings).toBe(1);
      expect((docResults as { result?: { tables?: number } }).result?.tables).toBe(1);

      // Assert zero XSS in both host window and real Kit Writer iframe.
      const hostXss = await page.evaluate(() => (window as unknown as Record<string, unknown>).__xss);
      expect(hostXss).toBeUndefined();
      const frameHandle = await page.locator("#odx-unified-frame").elementHandle();
      const writerFrame = await frameHandle?.contentFrame();
      const iframeXss = await writerFrame?.evaluate(() => (window as unknown as Record<string, unknown>).__xss);
      expect(iframeXss).toBeUndefined();

      await page.evaluate(id => window.documents.editor.close(id), docSess.sessionId);

      // 4. Verify all scratch live-stage directories were cleaned up cleanly.
      const entries = await readdir(userData);
      const leftover = entries.filter(name => /^(?:deck-live-stage-|live-stage-(?:sheet|document)-)/.test(name));
      expect(leftover).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
