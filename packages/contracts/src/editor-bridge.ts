import { parseWorkbookTool, workbookToolAccess, type WorkbookTool, type WorkbookToolName } from "./sheet-workbook-tools.ts";
import type { DocumentReviewLocation } from "./document-review";
import {
  maxPresentationPreviewSlides,
  maxPresentationPreviewSvgBytes,
  parseDocStreamBlock,
  parseSheetRegionV2,
  validateSlidePreviewImages,
  type DocStreamBlock,
  type PreviewImageAsset,
  type SheetRegionV2,
} from "./stream-protocol.ts";

export type ToolbarMode = "compact" | "full";
export const editorCommandTimeoutMs = 30_000;
export const editorSaveTimeoutMs = 120_000;
export const attachmentEditorOpenTimeoutMs = 20_000;
export const attachmentEditTimeoutMs = attachmentEditorOpenTimeoutMs * 2 + editorCommandTimeoutMs + editorSaveTimeoutMs + 5_000;
export const attachmentSourceTimeoutMs = editorCommandTimeoutMs + 5_000;

export function isAttachmentEditId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function editorRequestTimeoutMs(tool: EditorClientToolName) {
  const transportMargin = 5_000;
  if (tool === "workbook.save") return editorSaveTimeoutMs + transportMargin;
  if (isReadOnlyEditorTool(tool)) return editorCommandTimeoutMs + transportMargin;
  // Sheet may need one additional save to flush a change received during its first save.
  const saves = tool.startsWith("sheet.") || tool.startsWith("workbook.") ? 2 : 1;
  return editorCommandTimeoutMs + saves * editorSaveTimeoutMs + transportMargin;
}
export interface KitViewSession {
  fileId: string;
  sessionId: string;
  suite: "document" | "sheet" | "presentation";
}

export type KitViewEvent =
  | { sessionId: string; type: "state"; dirty: boolean; zoom?: number }
  | { sessionId: string; type: "firstPaint" }
  | { sessionId: string; type: "selection"; hasSelection: boolean; summary: string; revision: number }
  | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase?: "preparing" | "selected" | "firstChunk" }
  | { sessionId: string; type: "failure"; detail: string };

export type LiveStageSuite = "presentation" | "sheet" | "document";

export type LiveStageViewPosition =
  | { suite: "presentation"; slide: number }
  | { suite: "sheet"; sheet: string; row: number; column: number; topRow?: number; leftColumn?: number }
  | { suite: "document"; paragraph?: number; scroll: number };

export type OpenLiveStageRequest = string | { requestId?: string; suite?: LiveStageSuite };

/** Trusted workspace controls. Each operation targets a library record or an opened Kit session. */
export interface KitViewPort {
  openDemo?(): Promise<KitViewSession>;
  openLiveStage?(request?: OpenLiveStageRequest): Promise<KitViewSession>;
  cancelLiveStageOpen?(requestId: string): Promise<void>;
  openAttachmentEdit?(id: string): Promise<KitViewSession>;
  open(fileId: string, options: { toolbar?: ToolbarMode; zoom?: number }): Promise<KitViewSession>;
  popOut?(sessionId: string): Promise<void>;
  close(sessionId: string): Promise<void>;
  discard(sessionId: string): Promise<void>;
  saveCopy(sessionId: string): Promise<{ filePath: string } | null>;
  importDisk(sessionId: string, options?: { whenClean?: boolean }): Promise<void>;
  timeline(sessionId: string): Promise<Array<{ id: string; label: string }>>;
  importTimeline(sessionId: string, snapshotId: string): Promise<KitViewSession>;
  command(sessionId: string, command: HostToEditorCommand): Promise<unknown>;
  onEvent(callback: (event: KitViewEvent) => void): () => void;
}
type EmptyArgs = Record<string, never>;
type CellAddress = { row: number; column: number };
type CellRange = CellAddress & { rowCount: number; columnCount: number };
type TextBox = { slide: number; text: string };
type PresentationInspectArgs = {
  slideOffset?: number; slideId?: string; shapeOffset?: number; shapeId?: string;
  textOnly?: boolean; textOffset?: number;
};
export type PresentationPlanOperation =
  | ({ op: "addTextBox" } & TextBox)
  | { op: "replaceShapeText"; slideId: string; shapeId: string; expectedText: string; text: string };
export interface PresentationInspection {
  slideCount: number;
  truncated: boolean;
  nextSlideOffset?: number;
  selectionTruncated?: boolean;
  slides: Array<{
    id: string; index: number; shapeCount: number; nextShapeOffset?: number;
    shapes: Array<{
      id: string; parentId?: string; name?: string; type?: string;
      left?: number; top?: number; width?: number; height?: number;
      text: string; textEditable: boolean; textTruncated: boolean; nextTextOffset?: number;
    }>;
  }>;
  selectedSlideIds: string[];
  selectedShapes: Array<{ id: string; name: string; type: string }>;
}
type SheetAxisEdit = { action: "insert" | "delete"; index: number; count: number };
type SheetImage = CellAddress & { mime: "image/png" | "image/jpeg" | "image/gif"; dataBase64: string };

interface EditorToolArgs {
  "word.readSelection": EmptyArgs;
  "word.readContext": EmptyArgs;
  "word.replaceSelection": { text: string; expectedText?: string };
  "word.replaceExact": { find: string; text: string };
  "presentation.addTextBox": TextBox;
  "presentation.runScript": { operations: PresentationPlanOperation[] };
  "presentation.inspect": PresentationInspectArgs;
  "presentation.snapshot": EmptyArgs;
  "presentation.undo": EmptyArgs;
  "sheet.readSelection": EmptyArgs;
  "sheet.snapshot": { range?: CellRange };
  "sheet.setData": CellAddress & { data: Record<string, unknown>[][] };
  "sheet.addWorksheet": { name: string };
  "sheet.renameWorksheet": { name: string };
  "sheet.editRows": SheetAxisEdit;
  "sheet.editColumns": SheetAxisEdit;
  "sheet.setColumnsWidth": { columns: { column: number; width: number }[] };
  "sheet.setFrozenRowCount": { count: number };
  "sheet.addChart": { range?: CellRange; title?: string; legendVisible?: boolean };
  "sheet.insertImage": SheetImage;
}
export type EditorClientToolName = keyof EditorToolArgs | WorkbookToolName;
export type EditorClientTool = {
  [Tool in keyof EditorToolArgs]: { tool: Tool; args: EditorToolArgs[Tool] }
}[keyof EditorToolArgs] | WorkbookTool;

/** Successful mutators always report this. Save only when noChanges is false. */
export type EditorMutationResult = { noChanges: boolean };
/** A dispatched edit may have changed the editor. Inspect/reopen before making further agent edits. */
export type EditorMutationUncertain = { uncertain: true; retryable: false; reason: string };

export function editorToolAccess(tool: EditorClientToolName): "read" | "edit" | "save" {
  const workbookAccess = workbookToolAccess(tool);
  if (workbookAccess) return workbookAccess;
  switch (tool) {
    case "word.readSelection":
    case "word.readContext":
    case "presentation.snapshot":
    case "presentation.inspect":
    case "sheet.readSelection":
    case "sheet.snapshot":
      return "read";
    default:
      return "edit";
  }
}

export function isReadOnlyEditorTool(tool: EditorClientToolName): boolean {
  return editorToolAccess(tool) === "read";
}

type Check = (value: unknown) => boolean;
type PlainRecord = Record<string, unknown>;
const maxRows = 1_048_576;
const maxColumns = 16_384;
const maxCells = 10_000;
const maxText = 32_767;
const maxImageBytes = 4 * 1024 * 1024;

function record(value: unknown): value is PlainRecord {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fields(value: unknown, required: Record<string, Check>, optional: Record<string, Check> = {}): value is PlainRecord {
  if (!record(value)) return false;
  for (const key of Object.keys(required)) if (!Object.hasOwn(value, key)) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    const check = Object.hasOwn(required, key) ? required[key] : Object.hasOwn(optional, key) ? optional[key] : undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!check || !descriptor?.enumerable || !("value" in descriptor) || !check(descriptor.value)) return false;
  }
  return true;
}

const text = (max: number, min = 0): Check => value => typeof value === "string" && value.length >= min && value.length <= max;
const integer = (min: number, max: number): Check => value =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const oneOf = (...values: string[]): Check => value => typeof value === "string" && values.includes(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const bool: Check = value => typeof value === "boolean";
const finite: Check = value => typeof value === "number" && Number.isFinite(value);
const color: Check = value => typeof value === "string" && /^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(value);
const list = (check: Check, maximum: number, minimum = 1): Check => value => {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor?.enumerable || !("value" in descriptor) || !check(descriptor.value)) return false;
  }
  return true;
};
const border: Check = value => list(() => true, 2, 2)(value) && Array.isArray(value) &&
  color(value[0]) && integer(0, 6)(value[1]);
const address = { row: integer(0, maxRows - 1), column: integer(0, maxColumns - 1) };
const range: Check = value => fields(value, { ...address, rowCount: integer(1, maxRows), columnCount: integer(1, maxColumns) }) &&
  (value.row as number) + (value.rowCount as number) <= maxRows &&
  (value.column as number) + (value.columnCount as number) <= maxColumns &&
  (value.rowCount as number) * (value.columnCount as number) <= maxCells;
const cell: Check = value => fields(value, {}, {
  value: nullable(value => text(maxText)(value) || finite(value) || bool(value)),
  text: nullable(text(maxText)), formula: nullable(text(8_192, 1)), quotePrefix: bool,
  bold: bool, italic: bool, underline: bool, strike: bool, color, background: color,
  fontFamily: text(128, 1), fontSize: integer(1, 409),
  align: oneOf("left", "center", "right", "justify"), vertical: oneOf("top", "middle", "bottom"),
  wrap: oneOf("text-wrap", "text-no-wrap", "text-linebreak-overflow", "text-clip"),
  format: text(256), formatCategory: oneOf("auto", "text", "number", "percent", "currency", "accounting",
    "date", "time", "fraction", "scientific", "special"), precision: integer(0, 30),
  borderTop: border, borderRight: border, borderBottom: border, borderLeft: border,
});
const sheetName: Check = value => typeof value === "string" && value.length <= 31 && Boolean(value.trim()) &&
  !/[\\/:?*[\]\u0000-\u001f]/.test(value) && !value.startsWith("'") && !value.endsWith("'");
const textBox = { slide: integer(0, 9_999), text: text(maxText, 1) };
const stableId: Check = value => typeof value === "string" && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const presentationOperation: Check = value =>
  fields(value, { op: oneOf("addTextBox"), ...textBox }) ||
  fields(value, { op: oneOf("replaceShapeText"), slideId: stableId, shapeId: stableId,
    expectedText: text(maxText), text: text(maxText) });
const axisEdit = (limit: number): Check => value => fields(value, {
  action: oneOf("insert", "delete"), index: integer(0, limit - 1), count: integer(1, 1_000),
}) && (value.index as number) + (value.count as number) <= limit;
const imageMime = oneOf("image/png", "image/jpeg", "image/gif");
const imageData: Check = value => {
  if (typeof value !== "string" || value.length < 16 || value.length > Math.ceil(maxImageBytes / 3) * 4 ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.endsWith("\n")) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return value.length / 4 * 3 - padding <= maxImageBytes;
};

const editorToolChecks: Record<keyof EditorToolArgs, Check> = {
  "word.readSelection": value => fields(value, {}),
  "word.readContext": value => fields(value, {}),
  "word.replaceSelection": value => fields(value, { text: text(maxText) }, { expectedText: text(maxText, 1) }),
  "word.replaceExact": value => fields(value, { find: text(255, 1), text: text(maxText) }),
  "presentation.addTextBox": value => fields(value, textBox),
  "presentation.runScript": value => fields(value, { operations: list(presentationOperation, 32) }) &&
    (value.operations as PresentationPlanOperation[]).reduce((length, op) =>
      length + op.text.length + (op.op === "replaceShapeText" ? op.expectedText.length : 0), 0) <= 80_000,
  "presentation.inspect": value => fields(value, {}, {
    slideOffset: integer(0, 9_999), slideId: stableId, shapeOffset: integer(0, 9_999), shapeId: stableId,
    textOnly: bool, textOffset: integer(0, Number.MAX_SAFE_INTEGER),
  }) &&
    (!Object.hasOwn(value, "textOffset") || Object.hasOwn(value, "shapeId")) &&
    (!(Object.hasOwn(value, "shapeId") || Object.hasOwn(value, "shapeOffset")) || Object.hasOwn(value, "slideId")) &&
    (!Object.hasOwn(value, "shapeId") || !Object.hasOwn(value, "shapeOffset")) &&
    (!Object.hasOwn(value, "slideOffset") || !Object.hasOwn(value, "slideId")),
  "presentation.snapshot": value => fields(value, {}),
  "presentation.undo": value => fields(value, {}),
  "sheet.readSelection": value => fields(value, {}),
  "sheet.snapshot": value => fields(value, {}, { range }),
  "sheet.setData": value => {
    if (!fields(value, { ...address, data: list(Array.isArray, maxCells) })) return false;
    const data = value.data as unknown[][];
    const width = data[0].length;
    if (!range({ row: value.row, column: value.column, rowCount: data.length, columnCount: width })) return false;
    return data.every(list(cell, width, width));
  },
  "sheet.addWorksheet": value => fields(value, { name: sheetName }),
  "sheet.renameWorksheet": value => fields(value, { name: sheetName }),
  "sheet.editRows": axisEdit(maxRows),
  "sheet.editColumns": axisEdit(maxColumns),
  "sheet.setColumnsWidth": value => fields(value, { columns: list(column => fields(column, {
    column: address.column, width: integer(1, 2_000),
  }), 256) }) && new Set((value.columns as { column: number }[]).map(column => column.column)).size ===
    (value.columns as unknown[]).length,
  "sheet.setFrozenRowCount": value => fields(value, { count: integer(0, maxRows - 1) }),
  "sheet.addChart": value => fields(value, {}, { range, title: text(256), legendVisible: bool }),
  "sheet.insertImage": value => fields(value, { ...address, mime: imageMime, dataBase64: imageData }),
};

export function isEditorClientToolName(value: unknown): value is EditorClientToolName {
  return typeof value === "string" && (Object.hasOwn(editorToolChecks, value) || workbookToolAccess(value) !== undefined);
}

/** Validate untrusted JSON/structured-clone input against the closed editor tool contract. */
export function parseEditorClientTool(tool: unknown, args: unknown): EditorClientTool | undefined {
  if (workbookToolAccess(tool)) return parseWorkbookTool(tool, args);
  if (typeof tool !== "string" || !Object.hasOwn(editorToolChecks, tool) ||
      !editorToolChecks[tool as keyof EditorToolArgs](args)) return undefined;
  return { tool, args } as EditorClientTool;
}
export const liveStageChunkSize = 3;
export const liveStageBeatMs = 45;
export const liveStageMaxObjects = 250;

export const liveStageErrorCodes = {
  unsupported: "LIVE_STAGE_UNSUPPORTED",
  sessionClosed: "LIVE_STAGE_SESSION_CLOSED",
  quotaExceeded: "LIVE_STAGE_QUOTA_EXCEEDED",
  timeout: "LIVE_STAGE_TIMEOUT",
  slideError: "LIVE_STAGE_SLIDE_ERROR",
  cancelled: "LIVE_STAGE_CANCELLED",
} as const;
export type LiveStageErrorCode = (typeof liveStageErrorCodes)[keyof typeof liveStageErrorCodes];

export type LiveStageDrawResult = {
  slide: number;
  selectedSlide?: number;
  selectedSlideBlank?: boolean;
  objects: number;
  nativeShapes?: number;
  nativeImages?: number;
  partial?: boolean;
  missingAssets?: string[];
  canceled?: boolean;
  cleared?: boolean;
};

export type LiveStageCancelResult = {
  status: "stopped" | "cancel_dispatched" | "destroyed";
  generation?: number;
};

export type LiveStageCommandError = {
  code: LiveStageErrorCode;
  message: string;
  key?: string;
  selectedSlide?: number;
  selectedSlideBlank?: boolean;
  slideCleared?: boolean;
  untouched?: boolean;
};

export type LiveStageCommandEnvelope<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error: LiveStageCommandError };

export function isLiveStageErrorCode(value: unknown): value is LiveStageErrorCode {
  return typeof value === "string" && (Object.values(liveStageErrorCodes) as string[]).includes(value);
}

export type LiveStagePace = "full" | "compressed" | "instant";
export type LiveStageFollow = { follow: boolean };

export type LiveStageDrawCommand = {
  method: "stage.drawSlide";
  slide: number;
  drawId: string;
  svg: string;
  assets?: Record<string, PreviewImageAsset>;
  pace?: LiveStagePace;
  cover?: boolean;
  camera?: LiveStageFollow;
  generation?: number;
};

export type LiveStageCancelCommand = {
  method: "stage.cancel";
  generation?: number;
};

export type LiveStageResetCommand = {
  method: "stage.reset";
  suite: LiveStageSuite;
  reason: "fallback" | "retry";
};

export function parseLiveStageResetCommand(value: unknown): LiveStageResetCommand | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { method, suite, reason } = value as Record<string, unknown>;
  if (method !== "stage.reset" || (reason !== "fallback" && reason !== "retry")) return undefined;
  if (suite !== "sheet" && suite !== "document" && suite !== "presentation") return undefined;
  return { method, suite, reason };
}

export type LiveStageClearSlideCommand = {
  method: "stage.clearSlide";
  slide: number;
  fallbackSlide?: number;
  generation?: number;
};

export type LiveStageAckCoverCommand = {
  method: "stage.ackCover";
  drawId: string;
};

export type LiveStageSheetApplyCommand = {
  method: "stage.applySheetRegion";
  region: SheetRegionV2;
  camera?: LiveStageFollow;
  generation?: number;
};

export type LiveStageDocApplyCommand = {
  method: "stage.applyDocBlock";
  op: DocStreamBlock;
  camera?: LiveStageFollow;
  generation?: number;
};

const utf8ByteLength = (value: string) => new TextEncoder().encode(value).byteLength;
function parseLiveStageFollow(value: unknown): LiveStageFollow | undefined {
  if (!value || typeof value !== "object" || !("follow" in value) || typeof value.follow !== "boolean") return undefined;
  return { follow: value.follow };
}

/** Validate and rebuild a `stage.drawSlide` command DTO at the Main IPC boundary. */
export function parseLiveStageDrawCommand(raw: unknown): LiveStageDrawCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.drawSlide") return undefined;
  const slide = record.slide;
  if (typeof slide !== "number" || !Number.isSafeInteger(slide) || slide < 1 || slide > maxPresentationPreviewSlides) {
    return undefined;
  }
  const svg = record.svg;
  if (typeof svg !== "string" || !svg.trim() || svg.length > maxPresentationPreviewSvgBytes || utf8ByteLength(svg) > maxPresentationPreviewSvgBytes) {
    return undefined;
  }
  const parsedAssets = validateSlidePreviewImages(svg, record.assets);
  if (!parsedAssets.ok) return undefined;
  const normalizedSvg = parsedAssets.svg;
  if (normalizedSvg.length > maxPresentationPreviewSvgBytes || utf8ByteLength(normalizedSvg) > maxPresentationPreviewSvgBytes) {
    return undefined;
  }
  const drawId = record.drawId;
  if (
    typeof drawId !== "string" ||
    !drawId.trim() ||
    drawId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(drawId)
  ) {
    return undefined;
  }
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return undefined;
  }
  const { pace, cover } = record;
  const camera = parseLiveStageFollow(record.camera);
  if (record.camera !== undefined && !camera) return undefined;
  if (pace !== undefined && pace !== "full" && pace !== "compressed" && pace !== "instant") return undefined;
  if (cover !== undefined && typeof cover !== "boolean") return undefined;
  return {
    method: "stage.drawSlide",
    slide,
    drawId,
    svg: normalizedSvg,
    ...(pace !== undefined && { pace }),
    ...(cover !== undefined && { cover }),
    ...(camera && { camera }),
    ...(parsedAssets.assets ? { assets: parsedAssets.assets } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}

/** Validate and rebuild a `stage.cancel` control command DTO at the Main IPC boundary. */
export function parseLiveStageCancelCommand(raw: unknown): LiveStageCancelCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.cancel") return undefined;
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return undefined;
  }
  return { method: "stage.cancel", ...(generation !== undefined ? { generation } : {}) };
}

/** Validate and rebuild a `stage.clearSlide` command DTO at the Main IPC boundary. */
export function parseLiveStageClearSlideCommand(raw: unknown): LiveStageClearSlideCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.clearSlide") return undefined;
  const slide = record.slide;
  if (typeof slide !== "number" || !Number.isSafeInteger(slide) || slide < 1 || slide > maxPresentationPreviewSlides) {
    return undefined;
  }
  const fallbackSlide = record.fallbackSlide;
  if (
    fallbackSlide !== undefined &&
    (typeof fallbackSlide !== "number" ||
      !Number.isSafeInteger(fallbackSlide) ||
      fallbackSlide < 1 ||
      fallbackSlide > maxPresentationPreviewSlides ||
      fallbackSlide === slide)
  ) {
    return undefined;
  }
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return undefined;
  }
  return {
    method: "stage.clearSlide",
    slide,
    ...(fallbackSlide !== undefined ? { fallbackSlide } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}

/** Validate and rebuild a `stage.ackCover` command DTO at the Main IPC boundary. */
export function parseLiveStageAckCoverCommand(raw: unknown): LiveStageAckCoverCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.ackCover") return undefined;
  const drawId = record.drawId;
  if (typeof drawId !== "string" || !drawId.trim() || drawId.length > 128 || /[\u0000-\u001f\u007f]/.test(drawId)) {
    return undefined;
  }
  return { method: "stage.ackCover", drawId };
}

/** Validate and rebuild a `stage.applySheetRegion` command DTO at the Main IPC boundary. */
export function parseLiveStageSheetApplyCommand(raw: unknown): LiveStageSheetApplyCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.applySheetRegion") return undefined;
  const region = parseSheetRegionV2(record.region);
  if (!region) return undefined;
  const camera = parseLiveStageFollow(record.camera);
  if (record.camera !== undefined && !camera) return undefined;
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return undefined;
  }
  return {
    method: "stage.applySheetRegion",
    region,
    ...(camera && { camera }),
    ...(generation !== undefined ? { generation } : {}),
  };
}

/** Validate and rebuild a `stage.applyDocBlock` command DTO at the Main IPC boundary. */
export function parseLiveStageDocApplyCommand(raw: unknown): LiveStageDocApplyCommand | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.method !== "stage.applyDocBlock") return undefined;
  const op = parseDocStreamBlock(record.op, true);
  if (!op) return undefined;
  const camera = parseLiveStageFollow(record.camera);
  if (record.camera !== undefined && !camera) return undefined;
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return undefined;
  }
  return {
    method: "stage.applyDocBlock",
    op,
    ...(camera && { camera }),
    ...(generation !== undefined ? { generation } : {}),
  };
}

export type HostToEditorCommand =
  | { id: string; method: "review.locate"; location: DocumentReviewLocation; text: string }
  | { id: string; method: "demo.step"; slide: number; seq: number; background?: string; shape?: unknown; image?: string }
  | ({ id: string } & LiveStageDrawCommand)
  | ({ id: string } & LiveStageCancelCommand)
  | ({ id: string } & LiveStageResetCommand)
  | ({ id: string } & LiveStageClearSlideCommand)
  | ({ id: string } & LiveStageAckCoverCommand)
  | ({ id: string } & LiveStageSheetApplyCommand)
  | ({ id: string } & LiveStageDocApplyCommand)
  | { id: string; method: "stage.camera"; sheet?: number; slide?: number }
  | { id: string; method: "stage.snapshot" }
  | { id: string; method: "stage.captureCamera" }
  | { id: string; method: "view.restoreCamera"; position: LiveStageViewPosition }
  | { id: string; method: "exportCopy"; copyToken: string }
  | { id: string; method: "reload"; content: string; nextChangeSetRevision?: number }
  | { id: string; method: "setToolbar"; mode: ToolbarMode }
  | { id: string; method: "setLanguage"; language: string }
  | { id: string; method: "setZoom"; zoom: number }
  | { id: string; method: "resolveSelection" | "undo" | "redo" | "saveIntent" }
  | ({ id: string; method: "agent.exec"; callId: string } & EditorClientTool);

export type KitPortRequest =
  | { id: string; method: "exportCopy"; copyToken: string }
  | { id: string; method: "bootstrap" | "fontCatalog" }
  | { id: string; method: "apply"; body: string; seq: number }
  | { id: string; method: "store"; extension: string; kind?: string; bytes: ArrayBuffer }
  | { id: string; method: "fontPrioritize"; family: string }
  | { id: string; method: "clipboardStage"; copyId: string; references: string[] }
  | { id: string; method: "clipboardResolve"; references: string[]; copyId?: string; sourceDocumentId?: string }
  | { id: string; method: "save"; target?: string; overwrite?: boolean }
  | { id: string; method: "reportState"; dirty: boolean; undoable: boolean; redoable: boolean; zoom?: number }
  | { id: string; method: "reportSelection"; summary: string; hasSelection: boolean; revision: number }
  | { id: string; method: "reportStageProgress"; drawId: string; slide: number; phase?: "preparing" | "selected" | "firstChunk" };
