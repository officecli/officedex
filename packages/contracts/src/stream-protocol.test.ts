import { describe, expect, it } from "vitest";
import {
  parseDocStreamBlock,
  parseLiveFrameEnvelope,
  parseLivePresentationFrameHeader,
  parseSheetRegionV2,
  workbookPreviewFrameType,
  type LiveFrameEnvelope,
  type WorkbookPreviewFrame,
} from "./stream-protocol";

const envelope: LiveFrameEnvelope = {
  taskId: "turn-1",
  attemptId: "128fe8ab-533b-4da8-9d67-d9fc8118a94d",
  seq: 1,
  liveProtocol: 2,
};

describe("live stream v2 contract", () => {
  it("bounds closed section headings without accepting invalid outline entries", () => {
    const title = "章".repeat(241);
    const meta = parseDocStreamBlock({ kind: "meta", outline: [null, " ", 3, ...Array(42).fill(title)] });
    expect(meta).toMatchObject({ outline: Array(40).fill(title.slice(0, 240)) });
    expect(parseDocStreamBlock({ kind: "meta", outline: {} })).not.toHaveProperty("outline");
  });
  it("uses the production workbook frame name", () => {
    const frame: WorkbookPreviewFrame = {
      ...envelope, type: "xlsx.region", sessionId: "session-1",
      region: { kind: "sheet_done", sheet: "Report", index: 0 },
    };
    expect(workbookPreviewFrameType).toBe(frame.type);
    expect(parseLiveFrameEnvelope(frame)).toEqual(envelope);
    expect(parseSheetRegionV2(frame.region)).toEqual(frame.region);
  });

  it.each([
    { seq: 0 }, { seq: -1 }, { seq: 2.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 },
    { liveProtocol: 1 }, { attemptId: "" }, { taskId: " " }, { taskId: "a".repeat(129) },
  ])("rejects an invalid envelope: %j", change => {
    expect(parseLiveFrameEnvelope({ ...envelope, ...change })).toBeNull();
  });

  it("requires a bounded slide index and a positive revision", () => {
    const header = { ...envelope, slideIndex: 0, revision: 1, phase: "ready" };
    expect(parseLivePresentationFrameHeader(header)).toEqual(header);
    expect(parseLivePresentationFrameHeader({ ...header, revision: 0 })).toBeNull();
    expect(parseLivePresentationFrameHeader({ ...header, phase: "unknown" })).toBeNull();
    expect(parseLivePresentationFrameHeader({ ...header, slideIndex: 999 })).toBeNull();
  });

  it("preserves reset causes, sheet completion and an explicit final block marker", () => {
    const reset = { kind: "reset", reason: "fallback" };
    expect(parseSheetRegionV2(reset)).toEqual(reset);
    expect(parseDocStreamBlock(reset)).toEqual(reset);
    expect(parseSheetRegionV2({ ...reset, reason: "unknown" })).toBeNull();
    expect(parseSheetRegionV2({ kind: "sheet_done", sheet: "x".repeat(65), index: 0 })).toBeNull();
    const block = { kind: "block", blockId: "b0", index: 0, partial: false, block: { type: "paragraph", text: "Done" } };
    expect(parseDocStreamBlock(block)).toEqual(block);
    expect(parseDocStreamBlock({ ...block, partial: "false" })).toBeNull();
  });

  it("validates staged Word section coordinates independently of wire sequence", () => {
    const op = { kind: "block", blockId: "s39-b999", index: 39999, block: { type: "paragraph", text: "Last" } };
    expect(parseDocStreamBlock(op)).toEqual(op);
    expect(parseDocStreamBlock({ ...op, index: 39000 })).toBeNull();
    expect(parseDocStreamBlock({ ...op, blockId: "s40-b0", index: 40000 })).toBeNull();
    expect(parseDocStreamBlock({ ...op, blockId: "legacy", index: 2001 })).toBeNull();
  });

  it("rejects invalid style tokens before the frame can reach a writer", () => {
    expect(parseSheetRegionV2({
      kind: "workbook_meta", title: "Report", sheetNames: ["Report"],
      styleTokens: { version: 1, defaultFont: { family: "Test", sizePt: Infinity } },
    })).toBeNull();
    expect(parseDocStreamBlock({ kind: "meta", title: "Report", styleTokens: { version: 1, page: {} } })).toBeNull();
  });
});
