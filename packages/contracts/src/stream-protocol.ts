import type { EditorClientToolName } from "./editor-bridge";
import type { SessionEvent } from "./session-events";
import type { AgentOutlinePage, AgentOutlineTheme } from "./uiPort";
import { isDocxStyleTokens, isXlsxStyleTokens, type DocxStyleTokens, type XlsxStyleTokens } from "./live-style-tokens.ts";
export type { BorderToken, CellStyleToken, DocxStyleTokens, TextStyleToken, XlsxStyleTokens } from "./live-style-tokens.ts";
import {
  decodeStrictBase64,
  detectImageMimeFromBytes,
  isPreviewImageMime,
  isStrictBase64,
  maxPresentationPreviewAnimationFrames,
  maxPresentationPreviewAssetBytes,
  maxPresentationPreviewAssetCount,
  maxPresentationPreviewFrameChars,
  maxPresentationPreviewImagePixels,
  maxPresentationPreviewImageRefs,
  maxPresentationPreviewSlidePixels,
  maxPresentationPreviewSlides,
  maxPresentationPreviewSvgBytes,
  maxPresentationPreviewTaskBytes,
  maxPresentationPreviewWireBytes,
  normalizePreviewSvg,
  parseImageBytesInfo,
  parseImageHeaderDimensions,
  parsePreviewAssets,
  previewImageMimeTypes,
  validateDataImageUrl,
  validateEncodedImage,
  validateImageBytes,
  validateSlidePreviewImages,
  validateSvgCssResources,
  validateSvgInlineImages,
  type ImageValidationFailure,
  type ImageValidationResult,
  type ImageValidationSuccess,
  type PreviewImageAsset,
  type PreviewImageMime,
} from "./preview-image-validator.mjs";

export {
  decodeStrictBase64,
  detectImageMimeFromBytes,
  isPreviewImageMime,
  isStrictBase64,
  maxPresentationPreviewAnimationFrames,
  maxPresentationPreviewAssetBytes,
  maxPresentationPreviewAssetCount,
  maxPresentationPreviewFrameChars,
  maxPresentationPreviewImagePixels,
  maxPresentationPreviewImageRefs,
  maxPresentationPreviewSlidePixels,
  maxPresentationPreviewSlides,
  maxPresentationPreviewSvgBytes,
  maxPresentationPreviewTaskBytes,
  maxPresentationPreviewWireBytes,
  normalizePreviewSvg,
  parseImageBytesInfo,
  parseImageHeaderDimensions,
  parsePreviewAssets,
  previewImageMimeTypes,
  validateDataImageUrl,
  validateEncodedImage,
  validateImageBytes,
  validateSlidePreviewImages,
  validateSvgCssResources,
  validateSvgInlineImages,
  type ImageValidationFailure,
  type ImageValidationResult,
  type ImageValidationSuccess,
  type PreviewImageAsset,
  type PreviewImageMime,
};

export type ClientToolResult = {
  type: "client_tool.result";
  /** Echoes the request ID, which the Host assigns uniquely across its sessions. */
  callId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
};

/** Offer this protocol followed by the bootstrap token; the Host selects only this protocol. */
export const hostStreamProtocol = "officedex";
export const liveContentFrameBytes = 128 * 1024;

export type LiveFrameEnvelope = {
  taskId: string;
  attemptId: string;
  seq: number;
  liveProtocol: 2;
};

// Until all publishers and fixtures use v2, existing consumers still accept v1.
type TransitionalLiveMetadata = Partial<Pick<LiveFrameEnvelope, "seq" | "liveProtocol">>;

export function parseLiveFrameEnvelope(value: unknown): LiveFrameEnvelope | null {
  if (!isRecord(value)) return null;
  const { taskId, attemptId, seq, liveProtocol } = value;
  if (!liveId(taskId) || !liveId(attemptId) || typeof seq !== "number" || !isNonNegativeInt(seq) ||
      seq === 0 || liveProtocol !== 2) return null;
  return { taskId, attemptId, seq, liveProtocol };
}

function liveId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && value.length > 0 && value === value.trim();
}

export type LegacyPreviewReplayCursor = {
  taskId: string;
  epoch: number;
  revision: number;
};

export type PreviewSuite = "slides" | "sheet" | "doc";
export type LivePreviewCursor = { taskId: string; attemptId: string; suite: PreviewSuite; lastSeq: number };
export type PreviewReplayCursor = LegacyPreviewReplayCursor | LivePreviewCursor;
export type PreviewReplayRequest = {
  type: "preview.replay"; sessionId: string; taskId: string; attemptId: string; fromSeq: number;
};

export type ClientStreamMsg =
  | {
      type: "session.subscribe";
      sessionId: string;
      afterSeq?: number;
      afterPreviewRevision?: number;
      previewCursor?: PreviewReplayCursor;
    }
  | { type: "session.unsubscribe"; sessionId: string }
  | PreviewReplayRequest
  | ClientToolResult;

export function isValidPreviewSlideIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < maxPresentationPreviewSlides;
}

export function isLivePreviewCursor(value: unknown): value is LivePreviewCursor {
  return isRecord(value) && liveId(value.taskId) && liveId(value.attemptId) &&
    (value.suite === "slides" || value.suite === "sheet" || value.suite === "doc") && isNonNegativeInt(value.lastSeq);
}

export function isValidPreviewReplayRequest(value: unknown): value is PreviewReplayRequest {
  return isRecord(value) && value.type === "preview.replay" && liveId(value.sessionId) && liveId(value.taskId) &&
    liveId(value.attemptId) && isNonNegativeInt(value.fromSeq) && value.fromSeq !== 0;
}

export function isValidPreviewCursor(value: unknown): value is PreviewReplayCursor {
  if (isLivePreviewCursor(value)) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.taskId === "string" &&
    record.taskId.trim().length > 0 &&
    record.taskId.length <= 128 &&
    typeof record.epoch === "number" &&
    Number.isSafeInteger(record.epoch) &&
    record.epoch > 0 &&
    typeof record.revision === "number" &&
    Number.isSafeInteger(record.revision) &&
    record.revision >= 0
  );
}

export type PresentationPreviewResetFrame = {
  type: "pptx.vibe_ops";
  sessionId: string;
  taskId: string;
  attemptId?: string;
  epoch?: number;
  revision?: number;
  reset: true;
};

export type PresentationPreviewFrame = TransitionalLiveMetadata & {
  type: "pptx.vibe_ops";
  sessionId: string;
  taskId: string;
  attemptId?: string;
  slideIndex: number;
  totalSlides?: number;
  phase: "draft" | "ready" | "repairing";
  round?: number;
  evictedFromCache?: true;
  epoch?: number;
  revision?: number;
} & (
  | { svg: string; assets?: Record<string, PreviewImageAsset> }
  | { reason: "svg-too-large" | "preview-budget-exceeded" | "invalid-assets" }
  | { phase: "repairing"; round: number }
);

export function parseLivePresentationFrameHeader(value: unknown) {
  if (!isRecord(value)) return null;
  const envelope = parseLiveFrameEnvelope(value);
  const { slideIndex, revision, phase, totalSlides, round } = value;
  if (!envelope || !isValidPreviewSlideIndex(slideIndex) ||
      (phase !== "ready" && phase !== "draft" && phase !== "repairing") ||
      (phase === "ready" ? typeof revision !== "number" || !isNonNegativeInt(revision) || revision === 0 || round !== undefined
        : typeof round !== "number" || !isNonNegativeInt(round) || round > 4 ||
          (phase === "repairing" && round === 0) || revision !== undefined) ||
      (totalSlides !== undefined && (typeof totalSlides !== "number" || !isNonNegativeInt(totalSlides) ||
        totalSlides <= slideIndex || totalSlides > maxPresentationPreviewSlides))) return null;
  return { ...envelope, slideIndex, phase,
    ...(typeof revision === "number" ? { revision } : {}),
    ...(typeof round === "number" ? { round } : {}),
    ...(totalSlides === undefined ? {} : { totalSlides }) };
}

export type SheetColumnMeta = {
  label: string;
  width?: number;
  format?: "text" | "number" | "currency" | "percent" | "date";
  align?: "left" | "center" | "right";
};

export type SheetSummaryItem = {
  label: string;
  value: string;
};

export type SheetThemeMeta = {
  primaryHex: string;
  headerBgHex: string;
  headerFgHex: string;
  zebraBgHex?: string;
};

type LiveReset = { kind: "reset"; reason?: "fallback" | "retry" };

export type SheetRegionV2 =
  | LiveReset
  | {
      kind: "workbook_meta";
      title: string;
      subtitle?: string;
      theme?: SheetThemeMeta;
      sheetNames: string[];
      styleTokens?: XlsxStyleTokens;
    }
  | {
      kind: "header";
      sheet: string;
      index: number;
      start: number;
      title?: string;
      subtitle?: string;
      summary?: SheetSummaryItem[];
      columns?: SheetColumnMeta[];
      rows: string[][];
      freezeRow?: number;
    }
  | {
      kind: "rows";
      sheet: string;
      index: number;
      start: number;
      rows: string[][];
      isTotalsRow?: boolean;
    }
  | {
      kind: "result";
      sheet: string;
      index: number;
      start: number;
      rows: string[][];
      title?: string;
    }
  | {
      kind: "chart";
      sheet: string;
      index: number;
      start: number;
      rows: string[][];
      title?: string;
      chartType?: "column" | "bar" | "line" | "pie" | "area";
      rangeA1?: string;
    }
  | { kind: "sheet_done"; sheet: string; index: number };

export const workbookPreviewFrameType = "xlsx.region";
export type WorkbookPreviewFrame = TransitionalLiveMetadata & {
  type: typeof workbookPreviewFrameType;
  sessionId: string;
  taskId: string;
  attemptId: string;
  region: SheetRegionV2;
};

export type DocBlockPayload =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string; source?: string }
  | { type: "bullets"; ordered?: boolean; items: string[] }
  | { type: "callout"; title?: string; text: string; tone?: "info" | "accent" | "warning" }
  | { type: "table"; title?: string; columns: string[]; rows: string[][] };

export type DocStreamBlock =
  | LiveReset
  | {
      kind: "meta";
      title: string;
      subtitle?: string;
      themePreset?: string;
      outline?: string[];
      styleTokens?: DocxStyleTokens;
    }
  | {
      kind: "block";
      blockId: string;
      index: number;
      section?: string;
      block: DocBlockPayload;
      partial?: boolean;
      fragment?: number;
    };

export type DocumentPreviewFrame = TransitionalLiveMetadata & {
  type: "docx.doc_block";
  sessionId: string;
  taskId: string;
  attemptId?: string;
  epoch?: number;
  revision?: number;
  op: DocStreamBlock;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringMatrix(value: unknown, maxRows = 64, maxCols = 64): value is string[][] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= maxRows &&
    value.every(
      row =>
        Array.isArray(row) &&
        row.length <= maxCols &&
        row.every(cell => typeof cell === "string" && cell.length <= 4_000),
    )
  );
}

const VALID_COL_FORMATS = new Set(["text", "number", "currency", "percent", "date"]);
const VALID_COL_ALIGNS = new Set(["left", "center", "right"]);
const VALID_CHART_TYPES = new Set(["column", "bar", "line", "pie", "area"]);
const VALID_HEX = /^#[0-9a-fA-F]{6}$/;

function parseLiveReset(raw: Record<string, unknown>): LiveReset | null {
  const { reason } = raw;
  return reason === undefined ? { kind: "reset" } : reason === "fallback" || reason === "retry" ?
    { kind: "reset", reason } : null;
}

export function parseSheetRegionV2(raw: unknown): SheetRegionV2 | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === "reset") return parseLiveReset(raw);
  if (raw.kind === "workbook_meta") {
    const { styleTokens } = raw;
    if (styleTokens !== undefined && !isXlsxStyleTokens(styleTokens)) return null;
    const title = typeof raw.title === "string" ? raw.title.slice(0, 240) : "";
    const subtitle = typeof raw.subtitle === "string" ? raw.subtitle.slice(0, 400) : undefined;
    const sheetNames = Array.isArray(raw.sheetNames)
      ? raw.sheetNames.filter((s): s is string => typeof s === "string" && s.trim().length > 0 && s.length <= 64).slice(0, 32)
      : [];
    if (!sheetNames.length) return null;
    let theme: SheetThemeMeta | undefined;
    if (isRecord(raw.theme) &&
        typeof raw.theme.primaryHex === "string" && VALID_HEX.test(raw.theme.primaryHex) &&
        typeof raw.theme.headerBgHex === "string" && VALID_HEX.test(raw.theme.headerBgHex) &&
        typeof raw.theme.headerFgHex === "string" && VALID_HEX.test(raw.theme.headerFgHex)) {
      theme = {
        primaryHex: raw.theme.primaryHex,
        headerBgHex: raw.theme.headerBgHex,
        headerFgHex: raw.theme.headerFgHex,
        ...(typeof raw.theme.zebraBgHex === "string" && VALID_HEX.test(raw.theme.zebraBgHex)
          ? { zebraBgHex: raw.theme.zebraBgHex }
          : {}),
      };
    }
    return {
      kind: "workbook_meta",
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(theme ? { theme } : {}),
      sheetNames,
      ...(styleTokens === undefined ? {} : { styleTokens }),
    };
  }
  const { kind, sheet, index, start, rows } = raw;
  if (kind === "sheet_done") {
    return typeof sheet === "string" && sheet.trim() && sheet.length <= 64 &&
      typeof index === "number" && isNonNegativeInt(index) && index <= 64 ? { kind, sheet, index } : null;
  }
  if (
    (kind !== "header" && kind !== "rows" && kind !== "result" && kind !== "chart") ||
    typeof sheet !== "string" || !sheet || sheet.length > 64 ||
    !isNonNegativeInt(index) || index > 64 ||
    !isNonNegativeInt(start) || start > 100_000 ||
    !isStringMatrix(rows)
  ) {
    return null;
  }
  if (kind === "header") {
    const columns = Array.isArray(raw.columns)
      ? raw.columns
          .filter(isRecord)
          .map((col): SheetColumnMeta | null => {
            if (typeof col.label !== "string" || col.label.length > 200) return null;
            return {
              label: col.label,
              ...(typeof col.width === "number" && Number.isFinite(col.width) && col.width >= 4 && col.width <= 120
                ? { width: col.width }
                : {}),
              ...(typeof col.format === "string" && VALID_COL_FORMATS.has(col.format)
                ? { format: col.format as SheetColumnMeta["format"] }
                : {}),
              ...(typeof col.align === "string" && VALID_COL_ALIGNS.has(col.align)
                ? { align: col.align as SheetColumnMeta["align"] }
                : {}),
            };
          })
          .filter((col): col is SheetColumnMeta => col !== null)
          .slice(0, 64)
      : undefined;
    const summary = Array.isArray(raw.summary)
      ? raw.summary
          .filter(isRecord)
          .filter(item => typeof item.label === "string" && typeof item.value === "string")
          .map(item => ({ label: String(item.label).slice(0, 120), value: String(item.value).slice(0, 120) }))
          .slice(0, 12)
      : undefined;
    return {
      kind: "header",
      sheet,
      index,
      start,
      rows,
      ...(typeof raw.title === "string" && raw.title ? { title: raw.title.slice(0, 240) } : {}),
      ...(typeof raw.subtitle === "string" && raw.subtitle ? { subtitle: raw.subtitle.slice(0, 400) } : {}),
      ...(summary?.length ? { summary } : {}),
      ...(columns?.length ? { columns } : {}),
      ...(isNonNegativeInt(raw.freezeRow) && raw.freezeRow <= 20 ? { freezeRow: raw.freezeRow } : {}),
    };
  }
  if (kind === "rows") {
    return {
      kind: "rows",
      sheet,
      index,
      start,
      rows,
      ...(raw.isTotalsRow === true ? { isTotalsRow: true } : {}),
    };
  }
  if (kind === "chart") {
    return {
      kind: "chart",
      sheet,
      index,
      start,
      rows,
      ...(typeof raw.title === "string" && raw.title ? { title: raw.title.slice(0, 240) } : {}),
      ...(typeof raw.chartType === "string" && VALID_CHART_TYPES.has(raw.chartType)
        ? { chartType: raw.chartType as "column" | "bar" | "line" | "pie" | "area" }
        : {}),
      ...(typeof raw.rangeA1 === "string" && /^[A-Z]{1,3}\d{1,5}:[A-Z]{1,3}\d{1,5}$/.test(raw.rangeA1)
        ? { rangeA1: raw.rangeA1 }
        : {}),
    };
  }
  return {
    kind: "result",
    sheet,
    index,
    start,
    rows,
    ...(typeof raw.title === "string" && raw.title ? { title: raw.title.slice(0, 240) } : {}),
  };
}

export function parseDocStreamBlock(raw: unknown, assembled = false): DocStreamBlock | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === "reset") return parseLiveReset(raw);
  if (raw.kind === "meta") {
    const { styleTokens } = raw;
    if (styleTokens !== undefined && !isDocxStyleTokens(styleTokens)) return null;
    const title = typeof raw.title === "string" ? raw.title.slice(0, 300) : "";
    const subtitle = typeof raw.subtitle === "string" ? raw.subtitle.slice(0, 600) : undefined;
    const themePreset = typeof raw.themePreset === "string" ? raw.themePreset.slice(0, 64) : undefined;
    const outline = Array.isArray(raw.outline)
      ? raw.outline.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 40).map(s => s.trim().slice(0, 240).replace(/[\uD800-\uDBFF]$/, ""))
      : undefined;
    return {
      kind: "meta",
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(themePreset ? { themePreset } : {}),
      ...(outline?.length ? { outline } : {}),
      ...(styleTokens === undefined ? {} : { styleTokens }),
    };
  }
  if (raw.kind !== "block") return null;
  const { partial, fragment } = raw;
  if (partial !== undefined && typeof partial !== "boolean") return null;
  if (fragment !== undefined && (typeof fragment !== "number" || !isNonNegativeInt(fragment) ||
      fragment > 4_096 || partial === undefined)) return null;
  const blockId = typeof raw.blockId === "string" && raw.blockId.trim() && raw.blockId.length <= 128 ? raw.blockId.trim() : null;
  if (!blockId || !isNonNegativeInt(raw.index) || !isRecord(raw.block)) return null;
  const staged = /^s(0|[1-9][0-9]?)-b(0|[1-9][0-9]{0,2})$/.exec(blockId);
  if (staged ? Number(staged[1]) >= 40 || raw.index !== Number(staged[1]) * 1000 + Number(staged[2])
    : raw.index > 2_000) return null;
  const section = typeof raw.section === "string" && raw.section ? raw.section.slice(0, 240) : undefined;
  const b = raw.block;
  const assembledFragment = assembled && fragment !== undefined;
  const maxParagraph = assembledFragment ? 1_000_000 : 24_000;
  const maxTableRows = assembledFragment ? 1000 : 100;
  let block: DocBlockPayload | null = null;
  if (b.type === "heading") {
    const level = b.level === 1 || b.level === 2 || b.level === 3 ? b.level : 1;
    if (typeof b.text === "string" && b.text.trim() && b.text.length <= 500) {
      block = { type: "heading", level, text: b.text };
    }
  } else if (b.type === "paragraph") {
    if (typeof b.text === "string" && b.text.length <= maxParagraph) {
      block = {
        type: "paragraph",
        text: b.text,
        ...(typeof b.source === "string" && b.source ? { source: b.source.slice(0, 1_500) } : {}),
      };
    }
  } else if (b.type === "bullets") {
    if (Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 64 && b.items.every(i => typeof i === "string" && i.length <= 2_000)) {
      block = { type: "bullets", ...(b.ordered === true ? { ordered: true } : {}), items: b.items };
    }
  } else if (b.type === "callout") {
    if (typeof b.text === "string" && b.text.trim() && b.text.length <= 8_000) {
      const tone = b.tone === "info" || b.tone === "accent" || b.tone === "warning" ? b.tone : undefined;
      block = {
        type: "callout",
        ...(typeof b.title === "string" && b.title ? { title: b.title.slice(0, 240) } : {}),
        text: b.text,
        ...(tone ? { tone } : {}),
      };
    }
  } else if (b.type === "table") {
    if (
      Array.isArray(b.columns) &&
      b.columns.length > 0 &&
      b.columns.length <= 24 &&
      b.columns.every(c => typeof c === "string" && c.length <= 300) &&
      Array.isArray(b.rows) &&
      b.rows.length <= maxTableRows &&
      b.rows.every(r => Array.isArray(r) && r.length <= 24 && r.every(c => typeof c === "string" && c.length <= 2_000))
    ) {
      if (assembledFragment && (b.rows as string[][]).reduce((sum, row) => sum + row.reduce((n, cell) => n + cell.length, 0), 0) > 1_000_000) {
        return null;
      }
      block = {
        type: "table",
        ...(typeof b.title === "string" && b.title ? { title: b.title.slice(0, 240) } : {}),
        columns: b.columns,
        rows: b.rows,
      };
    }
  }
  if (!block) return null;
  if (fragment !== undefined && block.type !== "paragraph" && block.type !== "table") return null;
  return { kind: "block", blockId, index: raw.index, ...(section ? { section } : {}), block,
    ...(partial === undefined ? {} : { partial }), ...(fragment === undefined ? {} : { fragment }) };
}

export type LivePreviewWarning = Partial<LiveFrameEnvelope> & {
  type: "preview.warning"; suite: "sheet" | "doc"; kind: "oversize"; ref: string;
  sessionId: string; taskId: string; attemptId: string;
};

export type PreviewReplayReceipt = LivePreviewCursor & {
  type: "preview.replayed"; sessionId: string; complete: boolean; evictedFromCache?: true;
};

export type ServerStreamMsg =
  | { type: "session.event"; sessionId: string; event: SessionEvent }
  | { type: "assistant.delta"; sessionId: string; turnId: string; stepId?: string; attemptId?: string; reasoningOffset?: number; delta: string; reasoningDelta?: string }
  | { type: "step.progress"; sessionId: string; turnId: string; stepId?: string; statusText?: string; outline?: AgentOutlinePage[];
      outlineTheme?: AgentOutlineTheme; heartbeat?: boolean; reasoningDelta?: string }
  | PresentationPreviewFrame
  | PresentationPreviewResetFrame
  | WorkbookPreviewFrame
  | DocumentPreviewFrame
  | LivePreviewWarning
  | PreviewReplayReceipt
  | { type: "client_tool.request"; sessionId: string; callId: string; targetFileId: string; tool: EditorClientToolName; args: Record<string, unknown>; timeoutMs: number; attachmentEditId?: string }
  | { type: "artifact.changed"; fileId: string; filePath: string; sha256: string; source: "harness" | "officecli" | "sandbox" };
