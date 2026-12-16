import type { Page } from "@playwright/test";
import { expect, test } from "./support/v2-desktop";
import { editingModel, journal, realEditor, sendEditorPrompt } from "./support/v2-editing";
import { expectStageEdge } from "./support/stage-edge";

const EDITORS = [
  { name: "presentation", fixture: "qa26/original.pptx", suite: "presentation" as const },
  { name: "document", fixture: "qa26/original.docx", suite: "document" as const },
  { name: "sheet", fixture: "qa26/original.xlsx", suite: "sheet" as const },
];

async function expectFlushAttentionGeometry(page: Page) {
  await expectStageEdge(page);

  const attention = page.locator(".dx-editor-wrapper:visible > .shell-attention");
  await expect(attention).toHaveCSS("overflow", "hidden");
  await expect(attention).toHaveCSS("pointer-events", "none");

  const geometry = await attention.evaluate(host => {
    const rects = Array.from(host.querySelectorAll<SVGRectElement>("svg > g rect"));
    const box = host.getBoundingClientRect();
    return {
      hostWidth: box.width,
      hostHeight: box.height,
      rects: rects.map(rect => ({
        x: Number.parseFloat(rect.getAttribute("x") ?? "NaN"),
        y: Number.parseFloat(rect.getAttribute("y") ?? "NaN"),
        width: Number.parseFloat(rect.getAttribute("width") ?? "NaN"),
        height: Number.parseFloat(rect.getAttribute("height") ?? "NaN"),
        rx: Number.parseFloat(rect.getAttribute("rx") ?? "NaN"),
      })),
    };
  });

  expect(geometry.rects.length).toBeGreaterThan(5);
  for (const rect of geometry.rects) {
    expect(Math.abs(rect.x)).toBeLessThan(0.5);
    expect(Math.abs(rect.y)).toBeLessThan(0.5);
    expect(Math.abs(rect.width - geometry.hostWidth)).toBeLessThan(0.5);
    expect(Math.abs(rect.height - (geometry.hostHeight - 2))).toBeLessThan(0.5);
    expect(rect.rx).toBe(0);
  }
}

async function expectAttentionHidden(page: Page) {
  const svg = page.locator(".dx-editor-wrapper:visible > .shell-attention svg[data-shell-attention]");
  await expect.poll(async () =>
    svg.evaluate(el => getComputedStyle(el).display),
  ).toBe("none");
}

function createGate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test.describe("issue #81: flush editor-edge attention border on real opened files", () => {
  for (const editor of EDITORS) {
    test(`frames an opened ${editor.name} editor flush to all four edges with square corners while running`, async ({
      page,
      hostRequest,
      openFixture,
      userData,
    }, info) => {
      const file = await openFixture(editor.fixture);
      await realEditor(page, file.name, editor.suite);

      let gate = createGate();
      let requestCount = 0;
      const model = await editingModel(hostRequest, async () => {
        requestCount += 1;
        await gate.promise;
        return undefined;
      });

      try {
        await sendEditorPrompt(page, `Summarize this ${editor.name} without editing it.`);
        await expect.poll(() => requestCount, { timeout: 15_000 }).toBe(1);

        await expectFlushAttentionGeometry(page);
        if (editor.suite === "presentation") {
          await info.attach("pptx-dex-attention-edge.png", {
            body: await page.screenshot(),
            contentType: "image/png",
          });

          // Collapsing the sidebar resizes the editor pane while the run is still active;
          // the flush border must track the new viewport bounds without inset or corner drift.
          const wrapper = page.locator(".dx-editor-wrapper:visible");
          const beforeBox = await wrapper.boundingBox();
          expect(beforeBox).not.toBeNull();
          await page.locator('#dx-global-controls [data-act="toggle-sidebar"]').click();
          await expect.poll(async () => (await wrapper.boundingBox())?.width ?? 0)
            .toBeGreaterThan((beforeBox?.width ?? 0) + 40);
          await expectFlushAttentionGeometry(page);
        }

        gate.release();
        await expect.poll(async () =>
          (await journal(userData)).filter(event => event.type === "turn.end" && event.payload.outcome === "completed").length,
        ).toBe(1);
        await expectAttentionHidden(page);
        expect(model.errors).toEqual([]);
      } finally {
        gate.release();
        await model.close();
      }
    });
  }

  test("frames an opened presentation flush beside a docked conversation pane", async ({
    page,
    hostRequest,
    openFixture,
    userData,
  }, info) => {
    const file = await openFixture("qa26/original.pptx");
    await realEditor(page, file.name, "presentation");

    let gate = createGate();
    let requestCount = 0;
    const model = await editingModel(hostRequest, async () => {
      requestCount += 1;
      if (requestCount >= 2) await gate.promise;
      return undefined;
    });

    try {
      // Seed a conversation tied to this presentation, then open it docked on the left.
      await sendEditorPrompt(page, "Initial review of this presentation.");
      await expect.poll(async () =>
        (await journal(userData)).filter(event => event.type === "turn.end" && event.payload.outcome === "completed").length,
      ).toBe(1);
      await expectAttentionHidden(page);

      const chatRow = page.locator('#dx-sidebar [data-act="open-chat"]').first();
      await expect(chatRow).toBeVisible({ timeout: 10_000 });
      await chatRow.click();

      const conversation = page.locator("#dx-conversation");
      await expect(conversation).toBeVisible({ timeout: 10_000 });

      const assetsToggle = page.locator('[data-act="toggle-assets"]');
      if (await assetsToggle.getAttribute("aria-pressed") !== "true") {
        await assetsToggle.click();
      }
      const assetItem = page.locator(`.dx-compact-assets [data-act="open-file"][data-id="${file.id}"]`);
      if (!await assetItem.isVisible()) {
        await page.locator('[data-act="add-assets"]').click();
        const addDialog = page.getByRole("dialog");
        await expect(addDialog).toBeVisible({ timeout: 5_000 });
        await addDialog.getByRole("checkbox", { name: file.name, exact: true }).check();
        await addDialog.locator('[data-act="confirm-add-assets"]').click();
        await expect(addDialog).toBeHidden();
      }
      await assetItem.click();
      await realEditor(page, file.name, "presentation");

      if (await assetsToggle.getAttribute("aria-pressed") === "true") {
        await assetsToggle.click();
      }
      const dockedComposer = conversation.locator('textarea[data-draft="chat"]');
      await expect(dockedComposer).toBeVisible({ timeout: 10_000 });
      await dockedComposer.fill("Check slide details while docked.");
      await dockedComposer.press("Enter");
      await expect.poll(() => requestCount, { timeout: 15_000 }).toBe(2);

      await expectFlushAttentionGeometry(page);
      const screenshotPath = info.outputPath("pptx-docked-attention-edge.png");
      await page.screenshot({ path: screenshotPath });
      await info.attach("pptx-docked-attention-edge.png", {
        path: screenshotPath,
        contentType: "image/png",
      });

      gate.release();
      await expect.poll(async () =>
        (await journal(userData)).filter(event => event.type === "turn.end" && event.payload.outcome === "completed").length,
      ).toBe(2);
      await expectAttentionHidden(page);
      expect(model.errors).toEqual([]);
    } finally {
      gate.release();
      await model.close();
    }
  });
});
