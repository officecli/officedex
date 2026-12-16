import type { Page } from "@playwright/test";
import { expect, openLayout, test } from "./support/v2-layout";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KINDS = ["slides", "doc", "sheet"] as const;
const AGENT_PHASES = ["research", "outline", "writing", "drawing", "polish"] as const;
const here = dirname(fileURLToPath(import.meta.url));
const shots = join(here, "../test-results/ui-audit/unified-generating");

async function measure(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector("[data-generating-stage='true']") as HTMLElement | null;
    const mark = document.querySelector(".shell-gen .od-mark") as HTMLElement | null;
    const paper =
      document.querySelector(".shell-gen-slide") ??
      document.querySelector(".shell-gen-doc-paper") ??
      document.querySelector(".shell-gen-sheet-paper") ??
      document.querySelector(".shell-gen-stage");
    const panel = document.querySelector(".shell-gen-panel");
    const badge = document.querySelector(".shell-gen-badge");
    const eye = document.querySelector(".shell-gen .od-mark__eye") as HTMLElement | null;
    if (!root || !mark || !paper) return { error: "missing stage root, mark, or paper" };

    const overlap = (a: DOMRect, b: DOMRect) => {
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return w > 0 && h > 0 ? w * h : 0;
    };
    const markBox = mark.getBoundingClientRect();
    let text = 0;
    const walker = document.createTreeWalker(paper, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) text += overlap(markBox, rect);
    }
    const panelArea = panel && getComputedStyle(panel).opacity !== "0" ? overlap(markBox, panel.getBoundingClientRect()) : 0;
    const badgeArea = badge && getComputedStyle(badge).opacity !== "0" ? overlap(markBox, badge.getBoundingClientRect()) : 0;
    const transform = eye ? getComputedStyle(eye).transform : "";
    const matrix = /matrix\(([^)]+)\)/.exec(transform);
    const tx = matrix ? Math.abs(Number(matrix[1].split(",")[4])) : 0;
    const ty = matrix ? Math.abs(Number(matrix[1].split(",")[5])) : 0;
    return {
      kind: root.getAttribute("data-stage-kind"),
      phase: root.getAttribute("data-phase"),
      accent: getComputedStyle(root).getPropertyValue("--shell-accent").trim(),
      text: Math.round(text),
      panel: Math.round(panelArea),
      badge: Math.round(badgeArea),
      eyeShift: Math.max(tx, ty),
      markSize: markBox.width,
      hasDocOutline: Boolean(document.querySelector(".shell-gen-doc-outline")),
      hasDocPaper: Boolean(document.querySelector(".shell-gen-doc-paper")),
      hasSheetPaper: Boolean(document.querySelector(".shell-gen-sheet-paper")),
      hasSheetTabs: Boolean(document.querySelector(".shell-gen-sheet-tabs")),
      hasSlidePaper: Boolean(document.querySelector(".shell-gen-slide")),
      hasCursorLabel: Boolean(document.querySelector(".shell-gen-cursor .label")),
      hasPillMark: Boolean(document.querySelector(".shell-gen-pill .od-mark")),
    };
  });
}

test.describe("unified pre-stream generating stage (slides / doc / sheet)", () => {
  test("E2E-T1-01/02: three document types render branded skeletons with zero OdMark overlap and readable gaze", async ({ page }) => {
    mkdirSync(shots, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });

    const accents = new Map<string, string>();
    for (const kind of KINDS) {
      for (const phase of AGENT_PHASES) {
        await openLayout(page, `?shellFixture=1&generatingStage=${kind}&phase=${phase}`);
        await page.waitForSelector(`[data-generating-stage='true'][data-stage-kind='${kind}'][data-phase='${phase}']`);
        await page.waitForTimeout(phase === "research" ? 350 : 450);
        await page.screenshot({ path: join(shots, `${kind}-${phase}-full.png`), fullPage: true });
        await page.locator(".shell-gen-stage").screenshot({ path: join(shots, `${kind}-${phase}-canvas.png`) });

        const metrics = await measure(page);
        expect(metrics.error).toBeUndefined();
        expect(metrics.kind).toBe(kind);
        expect(metrics.phase).toBe(phase);
        expect(metrics.text, `${kind}/${phase} text overlap`).toBe(0);
        expect(metrics.panel, `${kind}/${phase} panel overlap`).toBe(0);
        expect(metrics.badge, `${kind}/${phase} badge overlap`).toBe(0);
        expect(metrics.hasCursorLabel, `${kind}/${phase} no duplicate cursor label`).toBe(false);
        if (phase === "research") {
          expect(metrics.markSize ?? 0, `${kind}/${phase} mark size`).toBeGreaterThanOrEqual(88);
          expect(metrics.hasPillMark, `${kind}/${phase} pill mark hidden during research`).toBe(false);
        } else {
          expect(metrics.markSize ?? 0, `${kind}/${phase} pill mark size`).toBeGreaterThanOrEqual(18);
          expect(metrics.hasPillMark, `${kind}/${phase} inline pill mark`).toBe(true);
        }

        if (metrics.accent) accents.set(kind, metrics.accent);
        if (phase !== "research") {
          if (kind === "doc") {
            expect(metrics.hasDocOutline).toBe(true);
            expect(metrics.hasDocPaper).toBe(true);
          } else if (kind === "sheet") {
            expect(metrics.hasSheetPaper).toBe(true);
            expect(metrics.hasSheetTabs).toBe(true);
          } else {
            expect(metrics.hasSlidePaper).toBe(true);
          }
        }
      }
    }

    // All three document types must resolve to distinct theme accents.
    expect(new Set(accents.values()).size).toBe(3);

    // Verify readable gaze amplitude on doc research stage.
    await openLayout(page, "?shellFixture=1&generatingStage=doc&phase=research");
    await page.waitForSelector("[data-generating-stage='true'][data-stage-kind='doc'][data-phase='research']");
    const amplitude = await page.evaluate(() => {
      const mark = document.querySelector(".shell-gen-rider .od-mark") as HTMLElement | null;
      const eye = document.querySelector(".shell-gen-rider .od-mark__eye") as HTMLElement | null;
      if (!mark || !eye) return 0;
      mark.style.setProperty("--gaze-x", "1");
      mark.style.setProperty("--gaze-y", "0");
      eye.style.transition = "none";
      void eye.offsetWidth;
      const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(eye).transform);
      return matrix ? Math.abs(Number(matrix[1].split(",")[4])) : 0;
    });
    expect(amplitude, "eye translate at full gaze").toBeGreaterThanOrEqual(5);
  });

  test("E2E-T1-03: respects both OS prefers-reduced-motion and in-app .dx-reduced", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. OS reduced-motion fallback for doc & sheet
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openLayout(page, "?shellFixture=1&generatingStage=doc&phase=writing");
    await expect(page.locator(".shell-skeleton-paper")).toBeVisible();
    await expect(page.locator("[data-generating-stage='true']")).toHaveCount(0);

    await openLayout(page, "?shellFixture=1&generatingStage=sheet&phase=writing");
    await expect(page.locator(".shell-skeleton-grid")).toBeVisible();
    await expect(page.locator("[data-generating-stage='true']")).toHaveCount(0);

    // 2. In-app .dx-reduced toggle without OS reduced motion
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openLayout(page, "?shellFixture=1&generatingStage=sheet&phase=writing");
    await expect(page.locator("[data-generating-stage='true'][data-stage-kind='sheet']")).toBeVisible();
    await page.evaluate(() => document.getElementById("shell")?.classList.add("dx-reduced"));
    await expect(page.locator(".shell-skeleton-grid")).toBeVisible();
    await expect(page.locator("[data-generating-stage='true']")).toHaveCount(0);
  });
});
