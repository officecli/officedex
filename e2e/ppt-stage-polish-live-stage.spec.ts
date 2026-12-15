import { fileURLToPath } from "node:url";
import type { Frame, Locator, Page } from "@playwright/test";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { createLiveStageScenario } from "./support/live-stage-scenario";
import { generatedFile, submitOffice } from "./support/v2-generation";

const fixtureBinary = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));
const svg = (title: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
  <rect x="0" y="0" width="1280" height="720" fill="#243B53"/>
  <text x="88" y="168" font-family="Arial" font-size="54" fill="#FFFFFF">${title}</text>
</svg>`;
const ready = (slide: number, title = `Finished page ${slide}`, fallback = false) => ({
  kind: "slide.svg" as const,
  payload: { slide, revision: 1, svg: svg(title), objects: 2, assets: [], ...(fallback && { fallback: true }) },
});
const checkpoint = (name: string) => ({ kind: "checkpoint" as const, payload: { name } });
type SlideSnapshot = { slideCount: number; shapes: Array<{ id: string; name: string; type: string }> };

async function inspectSlide(frame: Frame, slide: number) {
  return frame.evaluate(async n => {
    const editor = await import("/mount.mjs") as { inspectPresentationSlide(n: number): Promise<SlideSnapshot> };
    return editor.inspectPresentationSlide(n);
  }, slide);
}

async function editorFrame(page: Page, stage: Locator) {
  const src = await stage.locator("iframe").getAttribute("src");
  const session = new URL(src!).searchParams.get("session");
  return page.frames().find(frame => frame.url().includes(`session=${encodeURIComponent(session!)}`))!;
}

test("ppt-stage S-P1–S-P6: draws out of order, inspects placeholders, and replaces a fallback before export", async ({ userData }, info) => {
  test.setTimeout(100_000);
  const scenario = await createLiveStageScenario(userData, { liveProtocol: 2, steps: [
    { kind: "vibe_outline", payload: { fixtureProgress: "ppt-stage-polish", outline: {
      slides: Array.from({ length: 8 }, (_, i) => ({ slide: i + 1, title: `Topic ${i + 1}`, bullets: ["Key point"] })),
    } } },
    { kind: "deck.begin", payload: { slides: 8 } },
    ready(1), ready(8), checkpoint("out-of-order"),
    { kind: "slide.svg.draft", payload: { slide: 3, round: 0, svg: svg("Draft in progress") } },
    { kind: "slide.repairing", payload: { slide: 3, round: 1 } },
    checkpoint("draft"),
    ready(3, "Live drawer fallback", true), checkpoint("fallback-ready"),
    ...[2, 4, 5, 6, 7].map(n => ready(n)), checkpoint("all-ready"),
    { kind: "output" }, { kind: "completed" },
  ] });
  const app = await launchDesktop(userData, { OFFICEDEX_DEV_OFFICECLI_BINARY: fixtureBinary, OFFICEDEX_LIVE_STAGE_TRACE: "1" });
  try {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const notice = page.getByRole("button", { name: "Got it", exact: true });
    if (await notice.isVisible()) await notice.click();
    const host = requestDesktopHost(page);
    await host("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl: "https://offline-smoke.invalid/v1",
      model: "fixture", apiKey: "fixture" });
    await host("PUT", "/v1/models/selection", { id: "custom" });
    const id = await submitOffice(page, "pptx", `Create a PowerPoint ${scenario.promptFlag}`, { explicit: true });
    const stage = page.getByTestId("shell-live-deck");
    const stageTab = page.locator('.dx-file-tab.dx-active[data-stage-tab="true"]');
    const bar = page.locator('[data-live-stage-slide-bar="true"]');
    const pill = (slide: number) => bar.locator(`[data-slide="${slide}"]`);
    const follow = page.locator('[data-act="live-stage-follow"]');
    const draft = page.locator('[data-live-stage-draft="slides"]');
    const pip = page.locator('[data-live-stage-draft-pip="true"]');
    let placeholderIDs: string[] = [];
    await scenario.atCheckpoint("out-of-order", async () => {
      await expect(stage).toHaveAttribute("data-drawn-slides", "2", { timeout: 15_000 });
      await expect(stageTab).toBeVisible();
      await expect(stageTab.locator(".dx-tab-title")).toHaveAttribute("aria-selected", "true");
      await expect(stageTab.locator(".dx-ellipsis")).toHaveText("Topic 1");
      await page.locator("#dx-content").screenshot({ path: info.outputPath("s-p1-live-stage-tab.png") });
      await expect(stage.locator(".shell-live-deck-note[role=status]")).toContainText("2/8");
      await expect(bar.getByRole("button")).toHaveCount(8);
      await expect(pill(1)).toHaveAttribute("data-slide-state", "ready");
      await expect(pill(8)).toHaveAttribute("data-slide-state", "ready");
      await expect(pill(3)).toHaveAttribute("title", "Topic 3");
      const frame = await editorFrame(page, stage);
      await expect(frame.locator("html")).toHaveAttribute("data-live-stage-placeholder-slides", "[2,3,4,5,6,7]");
      for (let n = 2; n < 8; n++) {
        await expect(pill(n)).toHaveAttribute("data-slide-state", /^(queued|generating)$/);
        const slide = await inspectSlide(frame, n);
        expect(slide.slideCount).toBe(8);
        expect(slide.shapes.length).toBeGreaterThanOrEqual(4);
        if (n === 3) placeholderIDs = slide.shapes.map(shape => shape.id);
      }
      const lock = stage.getByTestId("shell-live-deck-lock");
      const box = await lock.boundingBox();
      expect(box).not.toBeNull();
      if (await notice.isVisible()) await notice.click();
      await page.mouse.click(box!.x + box!.width * .65, box!.y + box!.height * .5);
      await page.mouse.wheel(0, 160);
      await expect(follow).toHaveCount(0);
      await pill(8).click();
      await expect(follow).toBeVisible();
      await expect(stage).toHaveAttribute("data-live-stage-camera-slide", "8");
      await pill(3).click();
      await expect(stage).toHaveAttribute("data-live-stage-camera-slide", "3");
      await expect(pill(3)).toHaveAttribute("aria-current", "true");
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("s-p1-placeholder.png") });
      await follow.click();
      await expect(follow).toHaveCount(0);
      await expect(stage).toHaveAttribute("data-live-stage-camera-slide", /^(1|8)$/);
    });
    await scenario.atCheckpoint("draft", async () => {
      await expect(draft).toHaveAttribute("data-draft-concealed", "true");
      await expect(pip).toBeVisible();
      await expect(pip).toContainText(/Reviewing slide 3 layout|正在校对第 3 页版式/);
      await expect(pip.locator("img")).toHaveAttribute("src", /Draft%20in%20progress/);
      await expect(page.getByText(/2\/8.*(?:Reviewing|校对)/i).first()).toBeVisible();
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("s-p3-draft-pip.png") });
    });
    await scenario.atCheckpoint("fallback-ready", async () => {
      await expect(stage).toHaveAttribute("data-drawn-slides", "3");
      await expect(pip).toHaveCount(0);
      await expect(pill(3)).toHaveAttribute("data-slide-state", "ready");
      const frame = await editorFrame(page, stage);
      await expect(frame.locator("html")).toHaveAttribute("data-live-stage-placeholder-slides", "[2,4,5,6,7]");
      const replacement = await inspectSlide(frame, 3);
      expect(replacement.shapes.length).toBeGreaterThan(0);
      expect(replacement.shapes.every(shape => !placeholderIDs.includes(shape.id))).toBe(true);
      await pill(3).click();
      await expect(stage).toHaveAttribute("data-live-stage-camera-slide", "3");
      await expect(frame.getByText("Live drawer fallback", { exact: true }).last()).toBeVisible();
      expect(await host("GET", "/v1/files")).toEqual([]);
      await page.locator("[data-canvas-host]").screenshot({ path: info.outputPath("s-p6-native-fallback.png") });
    });
    await scenario.atCheckpoint("all-ready", async () => {
      await expect(stage).toHaveAttribute("data-drawn-slides", "8");
      await expect(stage.locator(".shell-live-deck-note[role=status]")).toContainText("8/8");
      const genericRows = page.locator('.dx-agent-step[data-step-state="completed"]')
        .filter({ hasText: /Creating the file|正在生成文件/i });
      await expect(genericRows).toHaveCount(0);
    });
    await generatedFile(page, host, id, "pptx");
    await expect(stageTab).toHaveCount(0);
    await expect(page.locator(".dx-file-tab.dx-active")).toHaveCount(1);
    const conversation = page.locator("#dx-conversation");
    await conversation.locator("summary.dx-agent-process-summary").click();
    await expect(conversation.locator(".dx-agent-step").filter({ hasText: /Presentation exported|演示文稿导出完成/i })).toBeVisible();
  } finally {
    await app.close();
  }
});
