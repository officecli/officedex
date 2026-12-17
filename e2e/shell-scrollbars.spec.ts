import { expect, test } from "./support/v2-layout";
import { open } from "./r10-b-helpers";

function alphaOf(color: string): number {
  const rgba = color.match(/rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!rgba) return -1;
  return rgba[1] === undefined ? 1 : Number(rgba[1]);
}

test.describe("Shell auto-fading scrollbars & document tab strip", () => {
  test("hides scrollbars at rest, smoothly interpolates on hover/scroll, holds in hotzone, and fades on leave/blur", async ({
    page,
  }, info) => {
    await open(page, "C4");

    // Ensure sidebar overflows so it has a real scrollbar to verify.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(".dx-sidebar-scroll");
      if (!scroller) return;
      const spacer = document.createElement("div");
      spacer.dataset.testSpacer = "true";
      spacer.style.height = "1200px";
      scroller.appendChild(spacer);
    });

    const sidebar = page.locator(".dx-sidebar-scroll");
    const box = (await sidebar.boundingBox())!;

    /** Measure the maximum RGB channel delta from sidebar background inside the 8px right scrollbar gutter. */
    const sampleThumbContrast = async () => {
      const strip = await page.screenshot({
        clip: {
          x: Math.floor(box.x + box.width - 7),
          y: Math.floor(box.y + 8),
          width: 6,
          height: Math.min(200, Math.floor(box.height - 16)),
        },
        scale: "css",
      });
      return page.evaluate(async (base64) => {
        const bg = getComputedStyle(document.querySelector("#dx-sidebar")!).backgroundColor;
        const m = bg.match(/\d+/g)?.map(Number) ?? [247, 247, 246];
        const img = new Image();
        img.src = `data:image/png;base64,${base64}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        const { data } = ctx.getImageData(0, 0, img.width, img.height);
        let maxDiff = 0;
        for (let i = 0; i < data.length; i += 4) {
          const diff =
            Math.abs(data[i] - m[0]) + Math.abs(data[i + 1] - m[1]) + Math.abs(data[i + 2] - m[2]);
          if (diff > maxDiff) maxDiff = diff;
        }
        return maxDiff;
      }, strip.toString("base64"));
    };

    // Move pointer completely outside sidebar so resting state is quiet.
    await page.mouse.move(box.x + box.width + 160, box.y + 100);
    await page.waitForTimeout(350);

    const restThumb = await sidebar.evaluate((el) => ({
      attr: el.dataset.scrollbar ?? null,
      color: getComputedStyle(el).getPropertyValue("--dx-scrollbar-thumb-current").trim(),
      gutter: getComputedStyle(el).scrollbarGutter,
    }));
    expect(restThumb.attr).toBeNull();
    expect(alphaOf(restThumb.color)).toBe(0);
    expect(restThumb.gutter).toBe("stable");
    expect(await sampleThumbContrast()).toBeLessThanOrEqual(4);
    await page.screenshot({ path: info.outputPath("scrollbars-rest.png") });

    // Hovering inside sidebar reveals the scrollbar, then fades smoothly after 1s stillness.
    await page.mouse.move(box.x + 60, box.y + 80);
    await expect(sidebar).toHaveAttribute("data-scrollbar", "visible");
    await page.waitForTimeout(160);
    const activeColor = await sidebar.evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--dx-scrollbar-thumb-current").trim(),
    );
    expect(alphaOf(activeColor)).toBeGreaterThan(0.18);
    expect(await sampleThumbContrast()).toBeGreaterThan(40);
    await page.screenshot({ path: info.outputPath("scrollbars-active.png") });

    // Wait just past the 1s idle threshold into the 280ms fade window to verify smooth @property interpolation.
    await page.waitForTimeout(1050);
    const midFade = await sidebar.evaluate((el) => ({
      attr: el.dataset.scrollbar ?? null,
      color: getComputedStyle(el).getPropertyValue("--dx-scrollbar-thumb-current").trim(),
    }));
    expect(midFade.attr).toBe("fading");
    expect(alphaOf(midFade.color)).toBeLessThan(alphaOf(activeColor));

    // After fade finishes, attribute is removed and thumb pixels return to invisible.
    await expect(sidebar).not.toHaveAttribute("data-scrollbar", /.+/);
    const afterFade = await sidebar.evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--dx-scrollbar-thumb-current").trim(),
    );
    expect(alphaOf(afterFade)).toBe(0);
    expect(await sampleThumbContrast()).toBeLessThanOrEqual(4);

    // Hotzone hold: hovering near the right edge keeps scrollbar visible past 1.2s.
    await page.mouse.move(box.x + box.width - 4, box.y + 80);
    await expect(sidebar).toHaveAttribute("data-scrollbar", "visible");
    await page.waitForTimeout(1250);
    await expect(sidebar).toHaveAttribute("data-scrollbar", "visible");

    // Moving pointer outside sidebar triggers immediate fade.
    await page.mouse.move(box.x + box.width + 120, box.y + 80);
    await expect(sidebar).toHaveAttribute("data-scrollbar", "fading");
    await expect(sidebar).not.toHaveAttribute("data-scrollbar", /.+/);

    // Scrolling wakes scrollbar up; window blur triggers immediate fade.
    await sidebar.evaluate((el) => {
      el.scrollTop = 200;
    });
    await expect(sidebar).toHaveAttribute("data-scrollbar", "visible");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(sidebar).toHaveAttribute("data-scrollbar", "fading");
    await expect(sidebar).not.toHaveAttribute("data-scrollbar", /.+/);
  });

  test("hides document tab scrollbar, shows dynamic edge fades, and translates vertical wheel to horizontal scroll", async ({
    page,
  }, info) => {
    await open(page, "C6");
    const strip = page.locator(".dx-document-tabs");
    const stripBox = (await strip.boundingBox())!;

    const initial = await strip.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        overflow: el.scrollWidth - el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollbarWidth: style.scrollbarWidth,
        overflowLeft: el.dataset.overflowLeft ?? null,
        overflowRight: el.dataset.overflowRight ?? null,
        maskImage: style.maskImage || style.webkitMaskImage,
      };
    });
    expect(initial.overflow).toBeGreaterThan(0);
    expect(initial.scrollHeight).toBe(initial.clientHeight);
    expect(initial.scrollbarWidth).toBe("none");
    expect(initial.overflowLeft).toBeNull();
    expect(initial.overflowRight).toBe("true");
    expect(initial.maskImage).toContain("linear-gradient");

    await page.locator(".dx-tabs-strip").screenshot({ path: info.outputPath("tabs-start.png") });

    // Standard vertical mouse wheel scrolls tabs horizontally and reveals left fade too.
    await page.mouse.move(stripBox.x + stripBox.width / 2, stripBox.y + stripBox.height / 2);
    await page.mouse.wheel(0, 220);
    await expect(strip).toHaveAttribute("data-overflow-left", "true");
    const scrolled = await strip.evaluate((el) => el.scrollLeft);
    expect(scrolled).toBeGreaterThan(0);

    // Tab strip never receives auto-fade scrollbar attribute.
    await expect(strip).not.toHaveAttribute("data-scrollbar", /.+/);
    await page.locator(".dx-tabs-strip").screenshot({ path: info.outputPath("tabs-scrolled.png") });
  });
});
