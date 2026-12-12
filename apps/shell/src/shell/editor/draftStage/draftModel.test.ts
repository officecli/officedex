import { describe, expect, it } from "vitest";
import { contrastRatio, draftModelFromTask, resolveDraftTheme } from "./draftModel";

describe("draftModelFromTask", () => {
  it("uses the actual numbered outline, and never invents SVG or copy", () => {
    const slides = draftModelFromTask({
      documentType: "pptx",
      outline: [
        { slide: 1, title: "Plan", state: "generating", bullets: ["Budget", "Milestones"] },
        { slide: 2, title: "Tests", state: "queued" },
      ],
    }, {});
    expect(slides).toMatchObject({
      suite: "slides", totalSlides: 2, currentIndex: 0, readyCount: 0,
      slides: [
        { index: 0, title: "Plan", bullets: ["Budget", "Milestones"], layout: "cover", state: "drafting" },
        { index: 1, title: "Tests", bullets: [], layout: "content", state: "planned" },
      ],
    });
    expect(draftModelFromTask({ documentType: "pptx" }, {})).toBeNull();
  });

  it("derives role-aware slide layouts, rich fields, and contrast-safe theme tokens", () => {
    const slides = draftModelFromTask({
      documentType: "pptx",
      title: "Dota 2 7.42a",
      statusText: "正在制定视觉规范",
      outlineTheme: {
        background: "#0F172A",
        primary: "#E63946",
        accent: "#F4A261",
        text: "#111111", // intentionally unreadable against dark background -> guardrail must override
      },
      outline: [
        { slide: 1, title: "Dota 2 7.42a", role: "cover", takeaway: "40 英雄同步微调", state: "generating" },
        { slide: 2, title: "改动规模", role: "metrics", metrics: [{ label: "英雄", value: "40", note: "同步微调" }], state: "queued" },
        { slide: 3, title: "胜率趋势", role: "chart", chartTitle: "热门英雄胜率", chartKind: "bar", state: "queued" },
        { slide: 4, title: "机制变化", sections: [{ heading: "矢量技能", detail: "反弹方向修正" }], state: "queued" },
        { slide: 5, title: "英雄示例", image: "evidence", bullets: ["变体精灵神杖调整"], state: "queued" },
        { slide: 6, title: "总结", role: "closing", bullets: ["吃透细节"], state: "queued" },
      ],
    }, {});
    expect(slides?.suite).toBe("slides");
    if (slides?.suite !== "slides") return;
    expect(slides.statusText).toBe("正在制定视觉规范");
    expect(slides.slides.map(s => s.layout)).toEqual(["cover", "metrics", "chart", "sections", "image", "closing"]);
    expect(slides.theme?.isDark).toBe(true);
    expect(contrastRatio(slides.theme!.text, slides.theme!.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("returns undefined theme when no valid hex color is provided", () => {
    expect(resolveDraftTheme({ background: "not-a-hex" })).toBeUndefined();
    const light = resolveDraftTheme({ primary: "#1E3A5F", accent: "#C2410C" });
    expect(light?.isDark).toBe(false);
    expect(light?.primary).toBe("#1E3A5F");
  });

  it("combines workbook plans, real headers and rows in order", () => {
    const sheet = draftModelFromTask({
      documentType: "xlsx",
      outline: [{ slide: 1, title: "Actual", state: "generating" }, { slide: 2, title: "Plan", state: "queued" }],
    }, { regions: [
      { kind: "workbook_meta", title: "Budget", sheetNames: ["Actual", "Plan"] },
      { kind: "header", sheet: "Actual", index: 0, start: 0, rows: [["Name", "Cost"]] },
      { kind: "rows", sheet: "Actual", index: 0, start: 2, rows: [["Design", "24"]] },
      { kind: "rows", sheet: "Actual", index: 0, start: 1, rows: [["Kit", "12"]] },
    ] });
    expect(sheet).toMatchObject({
      suite: "sheet", title: "Budget", activeSheet: 0,
      sheets: [
        { name: "Actual", columns: ["Name", "Cost"], rows: [["Kit", "12"], ["Design", "24"]], state: "writing" },
        { name: "Plan", columns: [], rows: [], state: "planned" },
      ],
    });
  });

  it("sorts Word blocks by index and keeps the latest version of a block", () => {
    const a = { kind: "block", blockId: "a", index: 0, block: { type: "paragraph", text: "First" } } as const;
    const b = { kind: "block", blockId: "b", index: 1, block: { type: "paragraph", text: "After" } } as const;
    expect(draftModelFromTask({ documentType: "docx" }, { blocks: [
      { kind: "reset" }, b, a, { kind: "meta", title: "Real title" },
      { ...b, block: { type: "paragraph", text: "Updated" } },
    ] })).toEqual({
      suite: "doc", title: "Real title",
      blocks: [a, { ...b, block: { type: "paragraph", text: "Updated" } }],
    });
  });
});
