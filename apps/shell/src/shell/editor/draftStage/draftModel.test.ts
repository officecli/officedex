import { describe, expect, it } from "vitest";
import { draftModelFromTask } from "./draftModel";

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
      suite: "slides", totalSlides: 2, currentIndex: 0,
      slides: [
        { index: 0, title: "Plan", bullets: ["Budget", "Milestones"], state: "drafting" },
        { index: 1, title: "Tests", bullets: [], state: "planned" },
      ],
    });
    expect(draftModelFromTask({ documentType: "pptx" }, {})).toBeNull();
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
