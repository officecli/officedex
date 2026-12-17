import { expect, test } from "./support/v2-layout";

import { open } from "./r10-c-helpers";

const EXPECTED_LIGHT: Record<string, string> = {
  docx: "rgb(52, 105, 204)",
  xlsx: "rgb(40, 128, 82)",
  pptx: "rgb(199, 84, 58)",
  png: "rgb(31, 130, 143)",
};

const EXPECTED_DARK: Record<string, string> = {
  docx: "rgb(125, 169, 247)",
  xlsx: "rgb(105, 201, 148)",
  pptx: "rgb(240, 145, 123)",
  png: "rgb(106, 204, 216)",
};

test.describe("Crisp pure-outline file icons", () => {
  test("Home Quick start and Recent render 24×24 pure-outline icons in Light and Dark themes", async ({ page }) => {
    await open(page, "C1");

    const readQuickStartStrokes = async () =>
      page.evaluate(() => {
        const result: Record<string, { viewBox: string | null; stroke: string; strokeWidth: string; filledRects: number }> = {};
        for (const id of ["docx", "xlsx", "pptx", "png"]) {
          const svg = document.querySelector(`.dx-quick-new [data-id="${id}"] .dx-file-icon svg`);
          const g = svg?.querySelector("g");
          const filledRects = [...(svg?.querySelectorAll("rect") ?? [])].filter((el) => {
            const fill = getComputedStyle(el).fill;
            return fill !== "none" && fill !== "rgba(0, 0, 0, 0)";
          }).length;
          result[id] = {
            viewBox: svg?.getAttribute("viewBox") ?? null,
            stroke: g ? getComputedStyle(g).stroke : "",
            strokeWidth: g ? getComputedStyle(g).strokeWidth : "",
            filledRects,
          };
        }
        return result;
      });

    const light = await readQuickStartStrokes();
    for (const [id, expectedStroke] of Object.entries(EXPECTED_LIGHT)) {
      expect(light[id]?.viewBox, `light ${id} viewBox`).toBe("0 0 24 24");
      expect(light[id]?.stroke, `light ${id} stroke`).toBe(expectedStroke);
      expect(light[id]?.strokeWidth, `light ${id} strokeWidth`).toBe("1.6px");
      expect(light[id]?.filledRects, `light ${id} has no filled background slabs`).toBe(0);
    }

    const recentIcons = await page.locator(".dx-home-recent .dx-file-icon svg").evaluateAll((nodes) =>
      nodes.map((svg) => svg.getAttribute("viewBox")),
    );
    expect(recentIcons.length).toBeGreaterThan(0);
    for (const vb of recentIcons) expect(vb).toBe("0 0 24 24");

    if (process.env.CAPTURE_FILE_ICON_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_FILE_ICON_SHOTS}/home-light.png` });
    }

    // Switch #shell to dark theme and verify CSS tokens recolour all file icons live.
    await page.evaluate(() => {
      document.getElementById("shell")?.setAttribute("data-theme", "dark");
    });

    const dark = await readQuickStartStrokes();
    for (const [id, expectedStroke] of Object.entries(EXPECTED_DARK)) {
      expect(dark[id]?.stroke, `dark ${id} stroke`).toBe(expectedStroke);
    }

    if (process.env.CAPTURE_FILE_ICON_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_FILE_ICON_SHOTS}/home-dark.png` });
    }
  });
});
