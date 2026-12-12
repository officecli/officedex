import { describe, expect, it } from "vitest";
import { wordDraftToDocBlocks } from "./wordDraftBlocks";

describe("wordDraftToDocBlocks", () => {
  it("keeps content keys stable when the title arrives or another paragraph changes", () => {
    const p = { id: "p1", section: "", text: "One", revision: 1, edited: false };
    const [before] = wordDraftToDocBlocks({ paragraphs: [p] });
    const [title, unchanged] = wordDraftToDocBlocks({ title: "Late", paragraphs: [p] });
    expect(unchanged.key).toBe(before.key);
    expect(wordDraftToDocBlocks({ title: "New", paragraphs: [p] })[0].key).toBe(title.key);
    expect(wordDraftToDocBlocks({ paragraphs: [{ ...p, text: "Changed" }] })[0].key).not.toBe(before.key);
  });
  it("converts WordDraft title, section headings, and paragraphs into ordered DocStreamBlock frames", () => {
    const frames = wordDraftToDocBlocks({
      title: "Launch Review",
      paragraphs: [
        { id: "p1", section: "Schedule", text: "Ship on Tuesday.", revision: 1, edited: false, source: "https://example.com" },
        { id: "p2", section: "Schedule", text: "Freeze on Monday.", revision: 2, edited: false },
        { id: "p3", section: "Risks", text: "Monitor latency.", revision: 3, edited: false },
      ],
    });
    expect(frames.map(f => f.op.kind)).toEqual(["meta", "block", "block", "block", "block", "block"]);
    expect(frames[0].op).toEqual({ kind: "meta", title: "Launch Review" });
    expect(frames[1].op).toMatchObject({ kind: "block", block: { type: "heading", level: 1, text: "Schedule" } });
    expect(frames[2].op).toMatchObject({ kind: "block", blockId: "p1", block: { type: "paragraph", text: "Ship on Tuesday.", source: "https://example.com" } });
    expect(frames[3].op).toMatchObject({ kind: "block", blockId: "p2", block: { type: "paragraph", text: "Freeze on Monday." } });
    expect(frames[4].op).toMatchObject({ kind: "block", block: { type: "heading", level: 1, text: "Risks" } });
    expect(frames[5].op).toMatchObject({ kind: "block", blockId: "p3", block: { type: "paragraph", text: "Monitor latency." } });
  });
});
