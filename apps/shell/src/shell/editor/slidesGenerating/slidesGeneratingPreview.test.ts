import { describe, expect, it } from "vitest";

import { generatingStagePreview, slidesGeneratingPreview } from "./slidesGeneratingPreview";

describe("slidesGeneratingPreview", () => {
  it("reads a generating phase from the query in DEV", () => {
    expect(slidesGeneratingPreview("?slidesGenerating=writing", true)).toBe("writing");
    expect(slidesGeneratingPreview("?slidesGenerating=research", true)).toBe("research");
  });

  it("ignores unknown values and production builds", () => {
    expect(slidesGeneratingPreview("?slidesGenerating=nope", true)).toBeNull();
    expect(slidesGeneratingPreview("?slidesGenerating=writing", false)).toBeNull();
  });
});

describe("generatingStagePreview", () => {
  it("supports doc, sheet, slides, and legacy slidesGenerating params", () => {
    expect(generatingStagePreview("?generatingStage=doc&phase=writing", true)).toEqual({ kind: "doc", phase: "writing" });
    expect(generatingStagePreview("?generatingStage=sheet&phase=drawing", true)).toEqual({ kind: "sheet", phase: "drawing" });
    expect(generatingStagePreview("?generatingStage=doc", true)).toEqual({ kind: "doc", phase: "outline" });
    expect(generatingStagePreview("?slidesGenerating=polish", true)).toEqual({ kind: "slides", phase: "polish" });
  });

  it("rejects unknown kinds or disabled builds", () => {
    expect(generatingStagePreview("?generatingStage=pdf&phase=writing", true)).toBeNull();
    expect(generatingStagePreview("?generatingStage=doc&phase=writing", false)).toBeNull();
  });
});
