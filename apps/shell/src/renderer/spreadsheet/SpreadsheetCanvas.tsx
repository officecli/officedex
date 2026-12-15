import type { AbstractedSheetSDK, SheetCellData, SheetWritableCellData } from "@shimo/sdk-sheet";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, FileSpreadsheet } from "lucide-react";
import type { Artifact, DesktopAPI, PreviewGrant } from "../../shared/types";
import { useT, useLocale, translate as t } from "@officedex/ui-shared/i18n";
import { Button } from "@officedex/ui-shared/ui";
import {
  findMarketingHeaderRow,
  marketingFieldRoleLabel,
  parseMarketingSelection,
  type MarketingAssetKind,
  type MarketingBatchDraft,
  type MarketingFieldMapping,
} from "./marketingWorkflow";
import {
  applySheetZoomPercent,
  cellsLoadingMessages,
  createOfflineSheetEditor,
  readSheetZoomPercent,
  registerOfflineImage,
  subscribeSheetZoom,
} from "./sheetSdk";
import type { CatalogCleanupBatch, CatalogInspection, CatalogSelection } from "./catalogCleanupWorkflow";
import type {
  WorkbookAddChartRequest,
  WorkbookAddChartResult,
  WorkbookCellStyle,
  WorkbookFormatCellsRequest,
  WorkbookSelectionSnapshot,
  WorkbookSnapshot,
  WorkbookSnapshotRequest,
  WorkbookStageMediaRequest,
  WorkbookStageMediaResult,
  WorkbookWriteCellsRequest,
} from "./workbookClientTools";
import { uint8ArrayToBase64 } from "../utils/bytes";
import { errorMessage } from "../utils/values";
import { delay } from "../utils/timing";
import { isSaveConflict, useIdleAutosave } from "../workbench/idleAutosave";
import "../styles/spreadsheet.css";

export type SpreadsheetCanvasState = "loading" | "clean" | "dirty" | "saving" | "saved" | "error";

export interface SpreadsheetCanvasHandle {
  save(): Promise<boolean>;
  flush(): Promise<void>;
  focus(): void;
  snapshot(request: WorkbookSnapshotRequest): Promise<WorkbookSnapshot>;
  readSelection(): WorkbookSelectionSnapshot;
  readSelectionAddress(): Omit<WorkbookSelectionSnapshot, "values">;
  writeCells(request: WorkbookWriteCellsRequest): Promise<{ written: number; sheetId: string; sheetName: string }>;
  formatCells(request: WorkbookFormatCellsRequest): Promise<{ formatted: number; sheetId: string; sheetName: string }>;
  stageMedia(request: WorkbookStageMediaRequest): Promise<WorkbookStageMediaResult>;
  inspectMarketingSelection(assetKind: MarketingAssetKind): MarketingBatchDraft;
  prepareMarketingBatch(batch: MarketingBatchDraft): void;
  setMarketingStatus(batch: MarketingBatchDraft, rowIndex: number, status: string): Promise<void>;
  insertMarketingImage(batch: MarketingBatchDraft, rowIndex: number, filePath: string): Promise<void>;
  setMarketingMapping(mapping?: MarketingFieldMapping): void;
  inspectCatalogSheets(): Promise<CatalogInspection>;
  previewCatalogCleanup(batch?: CatalogCleanupBatch): void;
  applyCatalogCleanup(batch: CatalogCleanupBatch): Promise<void>;
  replaceManagedSheet(input: { sheetName: string; headers: string[]; rows: string[][]; keyColumn?: string; preserveColumns?: string[] }): Promise<void>;
  addChart(request: WorkbookAddChartRequest): Promise<WorkbookAddChartResult>;
}

export interface SpreadsheetCanvasProps {
  storage: Pick<DesktopAPI, "openPath" | "closeXlsxEditor" | "prepareXlsxEditor" | "stageXlsxEditorImage" |
    "saveXlsxEditor" | "readLocalImage">;
  artifact: Artifact;
  grant: PreviewGrant;
  onDirtyChange?: (dirty: boolean) => void;
  onStateChange?: (state: SpreadsheetCanvasState) => void;
  /**
   * The selected range changed — **address only, no values**.
   *
   * Deliberately the cheap half of `readSelection`: reading the cells means
   * `getText("matrix")` over the whole block, which is fine once for a message
   * the user is sending and wasteful on every arrow key. Null means the
   * selection is not a readable range (nothing selected, or a column/object
   * selection the tools do not handle).
   */
  onSelectionChange?: (address: Omit<WorkbookSelectionSnapshot, "values"> | null) => void;
  onError?: (error?: string) => void;
  onSaveError?: (error?: string) => void;
  onSessionClosed?: (previewToken: string) => void;
  onFlushReady?: (flush: (() => Promise<void>) | null) => void;
  /**
   * The zoom the workbook opens at, as a percentage. Applied once the editor
   * is ready — explicitly, because the SDK's own remembered zoom is not per
   * workbook — and not again for the life of the editor.
   */
  zoomPercent?: number;
  /** The user zoomed the workbook. Applying `zoomPercent` is not reported. */
  onZoomChange?: (percent: number) => void;
  /** Forwarded to the shared idle autosave window; tests only. */
  autosaveIdleMs?: number;
}

// The sheet SDK hydrates a worksheet's cell text lazily. Right after
// setActiveWorksheet the freshly activated sheet still reads back as an
// all-empty matrix, so any synchronous read of a previously inactive sheet
// loses its data. Poll a small probe range until text shows up (or the sheet is
// genuinely empty) so multi-sheet scans see real content.
const WORKSHEET_HYDRATION_TIMEOUT_MS = 2_000;

// The Chart plugin installs after the editor renders, and
// addChartFromSelection silently returns undefined until that finishes. Wait
// for the plugin rather than reporting a confusing "no chart was created".
const CHART_PLUGIN_TIMEOUT_MS = 15_000;
const CHART_PLUGIN_POLL_MS = 100;

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 16);
  });
}

/**
 * Switches the Sheet SDK ribbon to its native single-line layout without
 * flashing the layout-switch dropdown, matching apps/editor/mount.mjs for Word
 * and PowerPoint.
 */
async function applySheetSingleLineToolbar(
  container: HTMLElement,
  isDisposed: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  if (container.childElementCount === 0) return;
  const doc = container.ownerDocument;
  const deadline = Date.now() + timeoutMs;
  while (
    !isDisposed() &&
    !container.querySelector('.toolbar-ribbon-body[data-toolbar-variant="single-line"]') &&
    !container.querySelector('[data-role="toolbar-extra-menu"]') &&
    Date.now() < deadline
  ) {
    await nextAnimationFrame();
  }
  if (isDisposed()) return;
  const body = container.querySelector(".toolbar-ribbon-body");
  if (!body || body.getAttribute("data-toolbar-variant") === "single-line") return;
  const trigger = container.querySelector<HTMLButtonElement>('[data-role="toolbar-extra-menu"]');
  if (!trigger || trigger.disabled) return;
  const root = doc.documentElement;
  const prevDepth = Number(root.dataset.officedexSilentUiDepth ?? 0);
  root.dataset.officedexSilentUiDepth = String(prevDepth + 1);
  root.dataset.officedexSilentUi = "true";
  const prevFocus = doc.activeElement;
  try {
    const optionSelector =
      '[data-role="toolbar-ribbon-layout-switch-menu-layout-option"][data-layout="single-line"]';
    let option = doc.querySelector<HTMLButtonElement>(optionSelector);
    const openedByUs = !option;
    if (openedByUs) trigger.click();
    for (let attempt = 0; attempt < 4 && !option && !isDisposed(); attempt++) {
      await nextAnimationFrame();
      option = doc.querySelector<HTMLButtonElement>(optionSelector);
    }
    if (option && !isDisposed()) {
      option.click();
      await nextAnimationFrame();
    } else if (openedByUs && doc.querySelector('[data-role="toolbar-ribbon-layout-switch-menu"]')) {
      trigger.click();
      await nextAnimationFrame();
    }
  } finally {
    const active = doc.activeElement;
    if (active && active !== prevFocus && active !== doc.body) {
      if (prevFocus instanceof HTMLElement && prevFocus !== doc.body && prevFocus.isConnected) {
        prevFocus.focus({ preventScroll: true });
      } else if (active instanceof HTMLElement) {
        active.blur();
      }
    }
    const remaining = Math.max(0, Number(root.dataset.officedexSilentUiDepth ?? 1) - 1);
    if (remaining === 0) {
      delete root.dataset.officedexSilentUi;
      delete root.dataset.officedexSilentUiDepth;
    } else {
      root.dataset.officedexSilentUiDepth = String(remaining);
    }
  }
}

async function waitForChartPlugin(editor: AbstractedSheetSDK, timeoutMs = CHART_PLUGIN_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (typeof editor.charts?.addChartFromSelection === "function") return;
    if (Date.now() >= deadline) throw new Error(t("spreadsheet.error.chartLoading"));
    await delay(CHART_PLUGIN_POLL_MS);
  }
}

async function waitForWorksheetHydration(
  worksheet: { rowCount: number; columnCount: number; getRange: (range: { type: "cells"; row: number; rowCount: number; column: number; columnCount: number }) => { getText: (mode: "matrix") => string[][] } | null | undefined },
  timeoutMs = WORKSHEET_HYDRATION_TIMEOUT_MS,
): Promise<void> {
  const rowCount = Math.min(Math.max(worksheet.rowCount, 1), 50);
  const columnCount = Math.min(Math.max(worksheet.columnCount, 1), 32);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = worksheet.getRange({ type: "cells", row: 0, rowCount, column: 0, columnCount });
    if (probe?.getText("matrix").some((row) => row.some((value) => value.trim()))) return;
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}

interface HeaderMarkerPosition {
  column: number;
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
  status: "suggested" | "confirmed";
  confidence: number;
  reason: string;
}

interface CatalogRangePosition {
  left: number;
  top: number;
  width: number;
  height: number;
  rowCount: number;
}

interface CatalogRangeTarget {
  sheetId: string;
  headerRowIndex: number;
  firstRowIndex: number;
  rowCount: number;
  columnCount: number;
}

export function imageBytesToFile(data: Uint8Array, mime: string, fileName: string): File {
  if (data.byteLength === 0) throw new Error(t("spreadsheet.error.emptyImage"));
  if (!mime.startsWith("image/")) throw new Error(t("spreadsheet.error.imageFormat", { format: mime || "unknown" }));
  const copied = new Uint8Array(data.byteLength);
  copied.set(data);
  return new File([copied.buffer], fileName, { type: mime });
}

function imageBytesToDataUrl(data: Uint8Array, mime: string): string {
  if (data.byteLength === 0) throw new Error(t("spreadsheet.error.emptyImage"));
  if (!mime.startsWith("image/")) throw new Error(t("spreadsheet.error.imageFormat", { format: mime || "unknown" }));
  return `data:${mime};base64,${uint8ArrayToBase64(data)}`;
}

async function imageFileToBytes(file: File): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => reader.result instanceof ArrayBuffer
      ? resolve(new Uint8Array(reader.result))
      : reject(new Error(t("spreadsheet.error.clipboardImage")));
    reader.onerror = () => reject(reader.error ?? new Error(t("spreadsheet.error.clipboardImage")));
    reader.readAsArrayBuffer(file);
  });
}

async function waitForChange(
  changeVersionRef: { current: number },
  versionBeforeInsert: number,
  timeoutMs = 500,
): Promise<boolean> {
  const timeoutAt = Date.now() + timeoutMs;
  while (changeVersionRef.current <= versionBeforeInsert) {
    if (Date.now() >= timeoutAt) return false;
    await delay(16);
  }
  return true;
}

async function waitForChangeVersionQuiet(
  changeVersionRef: { current: number },
  quietMs = 200,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let observedVersion = changeVersionRef.current;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await delay(25);
    if (changeVersionRef.current !== observedVersion) {
      observedVersion = changeVersionRef.current;
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - quietSince >= quietMs) return;
  }
}

function isCellsLoadingError(error: unknown): boolean {
  const message = errorMessage(error).trim();
  if (!message) return false;
  return cellsLoadingMessages().some((loading) => message.includes(loading));
}

export async function retryWhenSheetCellsReady<T>(action: () => T, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return action();
    } catch (error) {
      if (!isCellsLoadingError(error) || Date.now() >= deadline) throw error;
      await delay(50);
    }
  }
}

// SheetWritableCellData requires exactly one content branch, so restyling a
// cell means rewriting its content too. Prefer the formula, fall back to the
// primitive value, and only then to text — writing text back over a number or
// a formula would silently degrade the cell.
const WORKBOOK_STYLE_KEYS = [
  "background", "color", "bold", "italic", "underline", "strike",
  "fontFamily", "fontSize", "align", "vertical", "wrap",
  "formatCategory", "precision",
  "borderTop", "borderRight", "borderBottom", "borderLeft",
] as const;

function preservedCellStyle(existing: SheetCellData | undefined): WorkbookCellStyle {
  const preserved: Record<string, unknown> = {};
  if (!existing) return preserved;
  for (const key of WORKBOOK_STYLE_KEYS) {
    const value = (existing as unknown as Record<string, unknown>)[key];
    if (value !== undefined && value !== null) preserved[key] = value;
  }
  return preserved as WorkbookCellStyle;
}

function primitiveCellValue(value: SheetCellData["value"] | undefined): string | number | boolean | null | undefined {
  if (!value) return undefined;
  if (value.type === "primitive" || value.type === "date") return value.value;
  return undefined;
}

export function styledCellData(existing: SheetCellData | undefined, style: WorkbookCellStyle): SheetWritableCellData {
  const meta = { ...preservedCellStyle(existing), ...style };
  if (existing?.formula) return { formula: existing.formula, ...meta };
  const value = primitiveCellValue(existing?.value);
  if (value !== undefined) return { value, ...meta };
  return { text: existing?.text ?? "", ...meta };
}

export const SpreadsheetCanvas = forwardRef<SpreadsheetCanvasHandle, SpreadsheetCanvasProps>(
  function SpreadsheetCanvas({ storage: api, artifact, grant, onDirtyChange, onStateChange, onSelectionChange, onError, onSaveError, onSessionClosed, onFlushReady, zoomPercent, onZoomChange, autosaveIdleMs }, ref) {
    const containerRef = useRef<HTMLDivElement>(null);
    const t = useT();
    const locale = useLocale();
    const editorRef = useRef<AbstractedSheetSDK | null>(null);
    const sessionIdRef = useRef("");
    const focusedRef = useRef(false);
    const lifecycleVersionRef = useRef(0);
    const latestGrantTokenRef = useRef(grant.token);
    const changeVersionRef = useRef(0);
    const dirtyRef = useRef(false);
    const saveConflictRef = useRef(false);
    const stagedImagePendingRef = useRef(false);
    const stagedImageVersionRef = useRef(0);
    const managedSheetsRef = useRef(new Map<string, string[][]>());
    const savePromiseRef = useRef<Promise<boolean> | null>(null);
    const saveHandlerRef = useRef<() => Promise<boolean>>(async () => false);
    const autosave = useIdleAutosave({
      idleMs: autosaveIdleMs,
      canSchedule: () => !saveConflictRef.current,
      isDirty: () => dirtyRef.current || stagedImagePendingRef.current,
      save: async () => {
        const saved = await saveHandlerRef.current();
        if (!saved) throw new Error("Workbook save failed.");
      },
    });
    const marketingMutationQueueRef = useRef<Promise<void>>(Promise.resolve());
    const marketingMappingRef = useRef<MarketingFieldMapping | undefined>(undefined);
    const catalogRangeTargetRef = useRef<CatalogRangeTarget | undefined>(undefined);
    const catalogSelectionChangedRef = useRef(false);
    const catalogProgrammaticSelectionUntilRef = useRef(0);
    const markerFrameRef = useRef<number | undefined>(undefined);
    const callbacksRef = useRef({ onDirtyChange, onStateChange, onSelectionChange, onError, onSaveError, onSessionClosed, onZoomChange });
    const zoomPercentRef = useRef(zoomPercent);
    zoomPercentRef.current = zoomPercent;
    const [state, setState] = useState<SpreadsheetCanvasState>("loading");
    const [prepareError, setPrepareError] = useState<string | null>(null);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [headerMarkers, setHeaderMarkers] = useState<HeaderMarkerPosition[]>([]);
    const [catalogRange, setCatalogRange] = useState<CatalogRangePosition>();

    callbacksRef.current = { onDirtyChange, onStateChange, onSelectionChange, onError, onSaveError, onSessionClosed, onZoomChange };
    latestGrantTokenRef.current = grant.token;

    const publishState = useCallback((nextState: SpreadsheetCanvasState) => {
      setState(nextState);
      callbacksRef.current.onStateChange?.(nextState);
    }, []);

    const publishDirty = useCallback((dirty: boolean) => {
      dirtyRef.current = dirty;
      callbacksRef.current.onDirtyChange?.(dirty);
    }, []);

    /**
     * Tell the shell what is selected, cheaply.
     *
     * The address only — see `onSelectionChange`. `readSelectionAddress` throws
     * for anything that is not a readable cell range (no selection yet, an
     * object, a whole column), and that is not an error here: it is the answer,
     * and the answer is "nothing to quote".
     */
    const publishSelection = useCallback(() => {
      const report = callbacksRef.current.onSelectionChange;
      if (!report) return;
      const editor = editorRef.current;
      if (!editor) {
        report(null);
        return;
      }
      try {
        const worksheet = editor.activeSheet;
        const selection = editor.selections?.[0]?.getRange();
        if (!selection || (selection.type !== "cells" && selection.type !== "rows")) {
          report(null);
          return;
        }
        const column = selection.type === "rows" ? 0 : selection.column;
        const columnCount = selection.type === "rows" ? worksheet.columnCount : selection.columnCount;
        report({
          sheetId: worksheet.id,
          sheetName: worksheet.name,
          range: { row: selection.row, column, rowCount: selection.rowCount, columnCount },
        });
      } catch {
        report(null);
      }
    }, []);

    const scheduleHeaderMarkerLayout = useCallback(() => {
      if (markerFrameRef.current !== undefined) cancelAnimationFrame(markerFrameRef.current);
      markerFrameRef.current = requestAnimationFrame(() => {
        markerFrameRef.current = undefined;
        const editor = editorRef.current;
        const container = containerRef.current;
        const mapping = marketingMappingRef.current;
        if (!editor || !container || !mapping || editor.activeSheet.id !== mapping.sheetId) {
          setHeaderMarkers([]);
          return;
        }
        const containerBounds = container.getBoundingClientRect();
        const next = mapping.columns.flatMap((column): HeaderMarkerPosition[] => {
          if (column.role === "ignored") return [];
          const range = editor.activeSheet.getRange({
            type: "cells",
            row: mapping.headerRowIndex,
            rowCount: 1,
            column: column.column,
            columnCount: 1,
          });
          const bounds = range?.getBounding();
          if (!bounds) return [];
          return [{
            column: column.column,
            left: bounds.left - containerBounds.left,
            top: bounds.top - containerBounds.top,
            width: bounds.width,
            height: bounds.height,
            label: marketingFieldRoleLabel(column.role, t),
            status: column.status,
            confidence: column.confidence,
            reason: column.reason,
          }];
        });
        setHeaderMarkers(next);
      });
    }, []);

    const scheduleCatalogRangeLayout = useCallback(() => {
      requestAnimationFrame(() => {
        const editor = editorRef.current;
        const container = containerRef.current;
        const target = catalogRangeTargetRef.current;
        if (!editor || !container || !target || editor.activeSheet.id !== target.sheetId) {
          setCatalogRange(undefined);
          return;
        }
        const range = editor.activeSheet.getRange({
          type: "cells",
          row: target.headerRowIndex,
          rowCount: Math.max(1, target.firstRowIndex + target.rowCount - target.headerRowIndex),
          column: 0,
          columnCount: target.columnCount,
        });
        const bounds = range?.getBounding();
        if (!bounds) {
          setCatalogRange(undefined);
          return;
        }
        const containerBounds = container.getBoundingClientRect();
        setCatalogRange({
          left: bounds.left - containerBounds.left,
          top: bounds.top - containerBounds.top,
          width: bounds.width,
          height: bounds.height,
          rowCount: target.rowCount,
        });
      });
    }, []);

    const openExternal = useCallback(() => {
      void api.openPath(artifact.filePath).catch(() => undefined);
    }, [artifact.filePath]);

    /** Everything a real content change means, in one place. */
    const markChanged = useCallback(() => {
      changeVersionRef.current += 1;
      publishDirty(true);
      callbacksRef.current.onError?.(undefined);
      callbacksRef.current.onSaveError?.(undefined);
      publishState("dirty");
      scheduleHeaderMarkerLayout();
      scheduleCatalogRangeLayout();
      autosave.schedule();
    }, [autosave.schedule, publishDirty, publishState, scheduleCatalogRangeLayout, scheduleHeaderMarkerLayout]);

    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const lifecycleVersion = ++lifecycleVersionRef.current;
      let disposed = false;
      let prepareSettled = false;
      let uiTornDown = false;
      let editorTornDown = false;
      let backendSessionClosed = false;
      let sessionClosedNotified = false;
      let sessionId = "";
      let editor: AbstractedSheetSDK | null = null;
      let unsubscribe: (() => void) | undefined;
      const viewUnsubscribers: Array<() => void> = [];
      let observer: ResizeObserver | undefined;

      const notifySessionClosed = () => {
        if (sessionClosedNotified) return;
        const replacedBySameTokenLifecycle = lifecycleVersionRef.current > lifecycleVersion + 1
          && latestGrantTokenRef.current === grant.token;
        if (replacedBySameTokenLifecycle) return;
        sessionClosedNotified = true;
        callbacksRef.current.onSessionClosed?.(grant.token);
      };

      const teardown = async () => {
        if (!uiTornDown) {
          uiTornDown = true;
          unsubscribe?.();
          for (const unsubscribeView of viewUnsubscribers) unsubscribeView();
          observer?.disconnect();
          if (markerFrameRef.current !== undefined) {
            cancelAnimationFrame(markerFrameRef.current);
            markerFrameRef.current = undefined;
          }
        }
        if (editor && !editorTornDown) {
          editorTornDown = true;
          await editor.unmount().catch(() => undefined);
          await editor.destroy().catch(() => undefined);
        }
        if (sessionId && !backendSessionClosed) {
          backendSessionClosed = true;
          await api.closeXlsxEditor({ previewToken: grant.token, sessionId }).catch(() => undefined);
          notifySessionClosed();
        } else if (disposed && prepareSettled && !sessionId) {
          notifySessionClosed();
        }
      };

      publishState("loading");
      publishDirty(false);
      setPrepareError(null);
      callbacksRef.current.onError?.(undefined);
      callbacksRef.current.onSaveError?.(undefined);
      editorRef.current = null;
      sessionIdRef.current = "";
      savePromiseRef.current = null;
      saveConflictRef.current = false;
      managedSheetsRef.current = new Map();
      marketingMutationQueueRef.current = Promise.resolve();
      marketingMappingRef.current = undefined;
      catalogRangeTargetRef.current = undefined;
      catalogSelectionChangedRef.current = false;
      catalogProgrammaticSelectionUntilRef.current = 0;
      setHeaderMarkers([]);
      setCatalogRange(undefined);
      changeVersionRef.current = 0;

      void (async () => {
        try {
          const prepared = await api.prepareXlsxEditor(grant.token);
          prepareSettled = true;
          sessionId = prepared.sessionId;
          if (disposed) {
            await teardown();
            return;
          }
          editor = await createOfflineSheetEditor(
            container,
            prepared.modocContent,
            prepared.imageAssets ?? [],
            async (file) => {
              const currentSessionId = sessionId || prepared.sessionId;
              const staged = await api.stageXlsxEditorImage({
                previewToken: grant.token,
                sessionId: currentSessionId,
                data: await imageFileToBytes(file),
                mime: file.type,
                sheetName: "clipboard",
                row: 0,
                column: 0,
                statusColumn: 0,
              });
              return { assetUrl: staged.url };
            },
            locale,
          );
          if (disposed) {
            await teardown();
            return;
          }
          await applySheetSingleLineToolbar(container, () => disposed);
          if (disposed) {
            await teardown();
            return;
          }
          observer = new ResizeObserver(() => window.dispatchEvent(new Event("resize")));
          observer.observe(container);
          window.dispatchEvent(new Event("resize"));
          /*
           * What the workbook looked like the moment it finished loading.
           *
           * The Sheet SDK emits one content change of its own while it settles,
           * after the listener below is attached and after the editor promise
           * has resolved — there is no point in the lifecycle at which it can be
           * excluded by timing. Untreated it marks a file the user has only
           * opened as having unsaved changes: the status bar says so, the tab
           * carries the dot, and closing it demands a save of nothing.
           *
           * So the first change is checked rather than trusted, and checked
           * against the SDK's own serialisation rather than against
           * `prepared.modocContent` — the two normalise differently, and a
           * comparison that is never equal would defeat the whole guard. The
           * check stops after the first change that really did change
           * something, which is the user's first edit.
           */
          let loadedContent: string | null = null;
          const loaded = editor;
          try {
            loadedContent = (await loaded.content.getContent()).stringify();
          } catch {
            // Unreadable at load: fall through and treat every change as real.
            // A spurious dirty flag is better than swallowing a genuine edit.
          }
          if (disposed) {
            await teardown();
            return;
          }
          unsubscribe = loaded.content.addChangeListener(() => {
            if (loadedContent !== null) {
              const baseline = loadedContent;
              void Promise.resolve(loaded.content.getContent()).then((content) => {
                if (content.stringify() === baseline) return;
                loadedContent = null;
                markChanged();
              }, () => {
                loadedContent = null;
                markChanged();
              });
              return;
            }
            markChanged();
          });
          editorRef.current = editor;
          sessionIdRef.current = sessionId;
          const scheduleOverlays = () => {
            scheduleHeaderMarkerLayout();
            scheduleCatalogRangeLayout();
          };
          const handleRangeChanged = () => {
            if (Date.now() > catalogProgrammaticSelectionUntilRef.current) {
              catalogSelectionChangedRef.current = true;
            }
            publishSelection();
            scheduleOverlays();
          };
          viewUnsubscribers.push(
            editor.eventSubscription.addHorizontalScrollListener(scheduleOverlays),
            editor.eventSubscription.addVerticalScrollListener(scheduleOverlays),
            editor.eventSubscription.addViewportSizeChangedListener(scheduleOverlays),
            editor.eventSubscription.addUrlChangedListener(scheduleOverlays),
            editor.activeSheet.addRangeListener(handleRangeChanged),
          );
          /*
           * The workbook opens at the shell's zoom, set here explicitly: left
           * to itself the SDK opens at whatever it last remembered, which is
           * one value shared by every workbook. What is on screen after that
           * is the baseline, and only a zoom that differs from it — the user's
           * — is reported; switching sheets re-applies the same zoom and says
           * nothing new.
           */
          if (zoomPercentRef.current !== undefined) applySheetZoomPercent(loaded, zoomPercentRef.current);
          let zoomBaseline = readSheetZoomPercent(loaded);
          viewUnsubscribers.push(
            subscribeSheetZoom(loaded, () => {
              const percent = readSheetZoomPercent(loaded);
              if (percent === null || percent === zoomBaseline) return;
              zoomBaseline = percent;
              callbacksRef.current.onZoomChange?.(percent);
            }),
          );
          publishState("clean");
          scheduleHeaderMarkerLayout();
        } catch (error) {
          prepareSettled = true;
          await teardown();
          if (!disposed) {
            const message = errorMessage(error);
            setPrepareError(message);
            callbacksRef.current.onError?.(message);
            publishState("error");
          }
        }
      })();

      return () => {
        disposed = true;
        if (lifecycleVersionRef.current === lifecycleVersion) {
          lifecycleVersionRef.current += 1;
          savePromiseRef.current = null;
        }
        editorRef.current = null;
        sessionIdRef.current = "";
        focusedRef.current = false;
        void teardown();
      };
    }, [artifact.filePath, grant.token, loadAttempt, locale, markChanged, publishDirty, publishState, scheduleCatalogRangeLayout, scheduleHeaderMarkerLayout]);

    const save = useCallback((): Promise<boolean> => {
      if (savePromiseRef.current) {
        const versionWhenQueued = changeVersionRef.current;
        const stagedVersionWhenQueued = stagedImageVersionRef.current;
        return savePromiseRef.current.then((saved) => {
          if (!saved) return false;
          if (
            changeVersionRef.current !== versionWhenQueued
            || stagedImageVersionRef.current !== stagedVersionWhenQueued
            || dirtyRef.current
            || stagedImagePendingRef.current
          ) {
            return saveHandlerRef.current();
          }
          return true;
        });
      }
      const editor = editorRef.current;
      const sessionId = sessionIdRef.current;
      if (!editor || !sessionId) return Promise.resolve(false);
      if (!dirtyRef.current && !stagedImagePendingRef.current && state !== "error") return Promise.resolve(true);

      const lifecycleVersion = lifecycleVersionRef.current;
      const versionAtSaveStart = changeVersionRef.current;
      const stagedImageVersionAtSaveStart = stagedImageVersionRef.current;
      const hadStagedImageAtSaveStart = stagedImagePendingRef.current;
      publishState("saving");
      callbacksRef.current.onError?.(undefined);
      callbacksRef.current.onSaveError?.(undefined);

      autosave.cancel();
      const pending = (async () => {
        try {
          // A staged marketing image is persisted as a native XLSX drawing by
          // the backend. Do not ask the Sheet SDK to serialize its cell-image
          // operator here: getContent() can wait forever while that SDK upload
          // remains in-flight, and the backend does not need it for this save.
          const modocContent = hadStagedImageAtSaveStart
            ? ""
            : (await editor.content.getContent()).stringify();
          await api.saveXlsxEditor({
            previewToken: grant.token,
            sessionId,
            modocContent,
            managedSheets: Array.from(managedSheetsRef.current, ([sheetName, rows]) => ({ sheetName, rows })),
          });
          if (lifecycleVersionRef.current !== lifecycleVersion) return false;
          if (stagedImageVersionRef.current === stagedImageVersionAtSaveStart) {
            stagedImagePendingRef.current = false;
          }
          const changedDuringSave = changeVersionRef.current !== versionAtSaveStart;
          publishDirty(changedDuringSave);
          publishState(changedDuringSave ? "dirty" : "saved");
          if (changedDuringSave) autosave.schedule();
          return true;
        } catch (error) {
          if (lifecycleVersionRef.current === lifecycleVersion) {
            const message = errorMessage(error);
            if (isSaveConflict(error)) saveConflictRef.current = true;
            publishDirty(true);
            callbacksRef.current.onSaveError?.(message);
            publishState("error");
          }
          return false;
        } finally {
          if (lifecycleVersionRef.current === lifecycleVersion) {
            savePromiseRef.current = null;
          }
        }
      })();
      savePromiseRef.current = pending;
      return pending;
    }, [autosave, grant.token, publishDirty, publishState, state]);

    const enqueueMarketingMutation = useCallback(function enqueue<T>(operation: () => Promise<T>): Promise<T> {
      const pending = marketingMutationQueueRef.current.then(operation, operation);
      marketingMutationQueueRef.current = pending.then(() => undefined, () => undefined);
      return pending;
    }, []);
    saveHandlerRef.current = save;

    useEffect(() => {
      onFlushReady?.(autosave.flush);
      return () => onFlushReady?.(null);
    }, [autosave.flush, onFlushReady]);

    useImperativeHandle(ref, () => ({
      save,
      flush: autosave.flush,
      focus() {
        focusedRef.current = true;
        containerRef.current?.focus();
      },
      async snapshot(request) {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const worksheets = request.sheetId
          ? [editor.workbook.getWorksheetById(request.sheetId)].filter(Boolean)
          : editor.workbook.getWorksheets().filter((worksheet) => worksheet.visible);
        if (worksheets.length === 0) throw new Error(request.sheetId ? t("spreadsheet.error.sheetMissing", { sheetId: request.sheetId }) : t("spreadsheet.error.noSheets"));
        const originalSheetId = editor.activeSheet.id;
        const sheets = [];
        for (const worksheet of worksheets) {
          const rowCount = Math.min(worksheet!.rowCount, request.maxRows);
          const columnCount = Math.min(worksheet!.columnCount, request.maxColumns);
          // The SDK hydrates cell text lazily, so a worksheet the user never
          // opened reads back as an all-empty matrix. Activate it and wait before
          // reading, or a multi-sheet snapshot silently hands the model blank
          // data for every sheet except the one on screen.
          if (rowCount > 0 && columnCount > 0 && !worksheet!.isActive) {
            catalogProgrammaticSelectionUntilRef.current = Date.now() + 250;
            editor.workbook.setActiveWorksheet(worksheet!.id);
            await waitForWorksheetHydration(worksheet!);
          }
          const range = rowCount > 0 && columnCount > 0
            ? worksheet!.getRange({ type: "cells", row: 0, rowCount, column: 0, columnCount })
            : undefined;
          sheets.push({
            id: worksheet!.id,
            name: worksheet!.name,
            rowCount: worksheet!.rowCount,
            columnCount: worksheet!.columnCount,
            rows: range?.getText("matrix") ?? [],
            truncated: worksheet!.rowCount > rowCount || worksheet!.columnCount > columnCount,
          });
        }
        if (editor.activeSheet.id !== originalSheetId) editor.workbook.setActiveWorksheet(originalSheetId);
        return { activeSheetId: originalSheetId, sheets };
      },
      readSelection() {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const worksheet = editor.activeSheet;
        const selection = editor.selections?.[0]?.getRange();
        if (!selection || (selection.type !== "cells" && selection.type !== "rows")) {
          throw new Error(t("spreadsheet.error.noSelection"));
        }
        const column = selection.type === "rows" ? 0 : selection.column;
        const columnCount = selection.type === "rows" ? worksheet.columnCount : selection.columnCount;
        if (selection.rowCount * columnCount > 10_000) {
          throw new Error(t("spreadsheet.error.selectionTooLarge"));
        }
        const range = worksheet.getRange({ type: "cells", row: selection.row, rowCount: selection.rowCount, column, columnCount });
        if (!range) throw new Error(t("spreadsheet.error.selectionUnreadable"));
        return {
          sheetId: worksheet.id,
          sheetName: worksheet.name,
          range: { row: selection.row, column, rowCount: selection.rowCount, columnCount },
          values: range.getText("matrix"),
        };
      },
      readSelectionAddress() {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const worksheet = editor.activeSheet;
        const selection = editor.selections?.[0]?.getRange();
        if (!selection || (selection.type !== "cells" && selection.type !== "rows")) {
          throw new Error(t("spreadsheet.error.noSelection"));
        }
        const column = selection.type === "rows" ? 0 : selection.column;
        const columnCount = selection.type === "rows" ? worksheet.columnCount : selection.columnCount;
        return {
          sheetId: worksheet.id,
          sheetName: worksheet.name,
          range: { row: selection.row, column, rowCount: selection.rowCount, columnCount },
        };
      },
      writeCells(request) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const worksheet = request.sheetId
            ? editor.workbook.getWorksheetById(request.sheetId)
            : request.sheetName
              ? editor.workbook.getWorksheets().find((sheet) => sheet.name === request.sheetName)
              : editor.activeSheet;
          if (!worksheet) throw new Error(t("spreadsheet.error.writeSheetMissing"));
          const requiredRows = request.startRow + request.values.length;
          const requiredColumns = request.startColumn + request.values[0].length;
          const versionBeforeMutation = changeVersionRef.current;
          editor.workbook.setActiveWorksheet(worksheet.id);
          worksheet.setActiveCell({ row: request.startRow, column: request.startColumn });
          worksheet.locateCell(request.startRow, request.startColumn);
          await editor.batchChanges(async () => {
            await retryWhenSheetCellsReady(() => {
              if (worksheet.rowCount < requiredRows) worksheet.addRows(worksheet.rowCount, requiredRows - worksheet.rowCount);
              if (worksheet.columnCount < requiredColumns) worksheet.addColumns(worksheet.columnCount, requiredColumns - worksheet.columnCount);
            });
            for (let row = 0; row < request.values.length; row += 1) {
              for (let column = 0; column < request.values[row].length; column += 1) {
                await retryWhenSheetCellsReady(() => worksheet.getCell(request.startRow + row, request.startColumn + column)?.setCellText(request.values[row][column]));
              }
            }
          });
          await waitForChangeVersionQuiet(changeVersionRef);
          if (changeVersionRef.current === versionBeforeMutation) {
            changeVersionRef.current += 1;
            publishDirty(true);
            callbacksRef.current.onError?.(undefined);
            callbacksRef.current.onSaveError?.(undefined);
            publishState("dirty");
          }
          return { written: request.values.length * request.values[0].length, sheetId: worksheet.id, sheetName: worksheet.name };
        });
      },
      formatCells(request) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const worksheet = request.sheetId
            ? editor.workbook.getWorksheetById(request.sheetId)
            : request.sheetName
              ? editor.workbook.getWorksheets().find((sheet) => sheet.name === request.sheetName)
              : editor.activeSheet;
          if (!worksheet) throw new Error(t("spreadsheet.error.formatSheetMissing"));
          const versionBeforeMutation = changeVersionRef.current;
          editor.workbook.setActiveWorksheet(worksheet.id);
          let formatted = 0;
          await editor.batchChanges(async () => {
            for (const target of request.ranges) {
              // Formatting never grows the sheet: a range that runs past the
              // last row or column is clamped so an over-wide request styles
              // the real data instead of materializing empty cells.
              const rowCount = Math.min(target.rowCount, worksheet.rowCount - target.startRow);
              const columnCount = Math.min(target.columnCount, worksheet.columnCount - target.startColumn);
              if (rowCount <= 0 || columnCount <= 0) continue;
              await retryWhenSheetCellsReady(() => {
                const range = worksheet.getRange({ type: "cells", row: target.startRow, rowCount, column: target.startColumn, columnCount });
                if (!range) throw new Error(t("spreadsheet.error.formatRangeMissing"));
                const existing = range.getData();
                range.setData(Array.from({ length: rowCount }, (_, row) => (
                  Array.from({ length: columnCount }, (_, column) => styledCellData(existing[row]?.[column], request.style))
                )));
              });
              formatted += rowCount * columnCount;
            }
          });
          if (formatted === 0) throw new Error(t("spreadsheet.error.formatRangeOutside"));
          await waitForChangeVersionQuiet(changeVersionRef);
          if (changeVersionRef.current === versionBeforeMutation) {
            changeVersionRef.current += 1;
            publishDirty(true);
            callbacksRef.current.onError?.(undefined);
            callbacksRef.current.onSaveError?.(undefined);
            publishState("dirty");
          }
          return { formatted, sheetId: worksheet.id, sheetName: worksheet.name };
        });
      },
      stageMedia(request) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const sessionId = sessionIdRef.current;
          if (!sessionId) throw new Error(t("spreadsheet.error.sessionClosed"));
          const worksheet = request.sheetId
            ? editor.workbook.getWorksheetById(request.sheetId)
            : request.sheetName
              ? editor.workbook.getWorksheets().find((sheet) => sheet.name === request.sheetName)
              : editor.activeSheet;
          if (!worksheet) throw new Error(t("spreadsheet.error.mediaSheetMissing"));
          if (request.row >= worksheet.rowCount || request.column >= worksheet.columnCount) {
            throw new Error(t("spreadsheet.error.mediaRangeOutside"));
          }
          const staged = await api.stageXlsxEditorImage({
            previewToken: grant.token,
            sessionId,
            filePath: request.filePath,
            data: request.data,
            mime: request.mime,
            sheetName: worksheet.name,
            row: request.row,
            column: request.column,
            statusColumn: request.statusColumn,
          });
          stagedImagePendingRef.current = true;
          stagedImageVersionRef.current += 1;
          changeVersionRef.current += 1;
          publishDirty(true);
          callbacksRef.current.onError?.(undefined);
          callbacksRef.current.onSaveError?.(undefined);
          publishState("dirty");
          return { url: staged.url, sheetId: worksheet.id, sheetName: worksheet.name, row: request.row, column: request.column };
        });
      },
      inspectMarketingSelection(assetKind) {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const worksheet = editor.activeSheet;
        const selection = editor.selections?.[0]?.getRange();
        if (!selection || (selection.type !== "cells" && selection.type !== "rows")) {
          throw new Error(t("spreadsheet.error.selectProducts"));
        }
        // The Sheet SDK reports a merged A1 title cell as one row spanning
        // multiple columns. Treat only a multi-row range as an explicit
        // product selection; otherwise scan the product rows below the
        // detected header.
        const hasAdvancedSelection = selection.rowCount > 1;
        // Header discovery is a sheet-level concern. Tying the scan window to
        // the current selection made name-box selections intermittently miss a
        // header that was visibly above the selected product rows.
        const headerScanRowCount = Math.min(worksheet.rowCount, 50);
        const columnCount = Math.min(Math.max(worksheet.columnCount, 1), 64);
        const headerScanRange = worksheet.getRange({
          type: "cells",
          row: 0,
          rowCount: headerScanRowCount,
          column: 0,
          columnCount,
        });
        const headerCandidates = headerScanRange?.getText("matrix") ?? [];
        const headerRowIndex = findMarketingHeaderRow(headerCandidates, assetKind);
        if (headerRowIndex < 0) {
          throw new Error(t("spreadsheet.error.productHeadersMissing"));
        }
        const firstRowIndex = hasAdvancedSelection
          ? Math.max(selection.row, headerRowIndex + 1)
          : headerRowIndex + 1;
        const selectionEndRow = hasAdvancedSelection
          ? selection.row + selection.rowCount
          : Math.min(worksheet.rowCount, firstRowIndex + 50);
        const rowCount = selectionEndRow - firstRowIndex;
        if (rowCount <= 0) throw new Error(t("spreadsheet.error.selectProductRow"));
        if (rowCount > 50) throw new Error(t("spreadsheet.error.tooManyProducts"));

        const dataRange = worksheet.getRange({ type: "cells", row: firstRowIndex, rowCount, column: 0, columnCount });
        if (!dataRange) throw new Error(t("spreadsheet.error.productsUnreadable"));
        const headers = headerCandidates[headerRowIndex] ?? [];
        const rows = dataRange.getText("matrix");
        const batch = parseMarketingSelection({
          sheetId: worksheet.id,
          sheetName: worksheet.name,
          headers,
          rows,
          firstRowIndex,
          existingColumnCount: columnCount,
          headerRowIndex,
          assetKind,
        });
        if (batch.rows.length === 0) {
          throw new Error(t("spreadsheet.error.noProducts"));
        }
        return batch;
      },
      prepareMarketingBatch(batch) {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const worksheet = editor.workbook.getWorksheetById(batch.sheetId);
        if (!worksheet) throw new Error(t("spreadsheet.error.productSheetMissing"));
        if (!worksheet.getCell(batch.headerRowIndex, batch.outputColumn)) throw new Error(t("spreadsheet.error.imageCellMissing"));
        if (!worksheet.getCell(batch.headerRowIndex, batch.statusColumn)) throw new Error(t("spreadsheet.error.statusColumnMissing"));
      },
      setMarketingStatus(batch, rowIndex, status) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const cell = editor.workbook.getWorksheetById(batch.sheetId)?.getCell(rowIndex, batch.statusColumn);
          if (!cell) throw new Error(t("spreadsheet.error.statusCellMissing"));
          const versionBeforeStatus = changeVersionRef.current;
          cell.setCellText(status);
          if (cell.getCellText() !== status) {
            throw new Error(t("spreadsheet.error.invalidStatus", { status }));
          }
          await Promise.resolve();
          if (changeVersionRef.current === versionBeforeStatus) {
            changeVersionRef.current += 1;
            publishDirty(true);
            callbacksRef.current.onError?.(undefined);
            callbacksRef.current.onSaveError?.(undefined);
            publishState("dirty");
          }
        });
      },
      insertMarketingImage(batch, rowIndex, filePath) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const sessionId = sessionIdRef.current;
          if (!sessionId) throw new Error(t("spreadsheet.error.sessionClosed"));
          const worksheet = editor.workbook.getWorksheetById(batch.sheetId);
          const cell = worksheet?.getCell(rowIndex, batch.outputColumn);
          if (!worksheet || !cell) throw new Error(t("spreadsheet.error.outputCellMissing"));
          const { data, mime } = await api.readLocalImage(filePath);
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          const versionBeforeInsert = changeVersionRef.current;
          const fileName = filePath.split(/[\\/]/).pop() || "officedex-marketing-image";
          const staged = await api.stageXlsxEditorImage({
            previewToken: grant.token,
            sessionId,
            filePath,
            sheetName: batch.sheetName,
            row: rowIndex,
            column: batch.outputColumn,
            statusColumn: batch.statusColumn,
          });
          stagedImagePendingRef.current = true;
          stagedImageVersionRef.current += 1;
          const dataUrl = imageBytesToDataUrl(bytes, mime);
          const previousActiveCell = editor.activeCell;
          // Sheet SDK's image command uses the active selection even when invoked
          // from a SheetCell instance, so point it at the output cell first.
          worksheet.setActiveCell({ row: rowIndex, column: batch.outputColumn });
          try {
            // The SDK must serialize the MODoc asset URL itself. Replacing a data
            // URL after delta.stringify() corrupts MODoc's encoded segment lengths.
            const imageFile = registerOfflineImage(
              imageBytesToFile(bytes, mime, fileName),
              staged.url,
              dataUrl,
            );
            cell.insertImage(imageFile);
            const emittedChange = await waitForChange(changeVersionRef, versionBeforeInsert);
            if (!emittedChange) {
              // Some Sheet SDK builds apply insertImage successfully without
              // notifying content change listeners. Treat the completed SDK
              // command as the mutation so writeback can continue to save.
              changeVersionRef.current += 1;
              publishDirty(true);
              callbacksRef.current.onError?.(undefined);
              callbacksRef.current.onSaveError?.(undefined);
              publishState("dirty");
            }
          } finally {
            if (previousActiveCell?.sheetId === worksheet.id) {
              worksheet.setActiveCell({ row: previousActiveCell.row, column: previousActiveCell.column });
            }
          }
        });
      },
      setMarketingMapping(mapping) {
        marketingMappingRef.current = mapping;
        scheduleHeaderMarkerLayout();
      },
      async inspectCatalogSheets() {
        const editor = editorRef.current;
        if (!editor) throw new Error(t("spreadsheet.error.loading"));
        const originalSheet = editor.activeSheet;
        const selection = editor.selections?.[0]?.getRange();
        const hasAdvancedSelection = Boolean(
          catalogSelectionChangedRef.current
          &&
          selection
          && (selection.type === "cells" || selection.type === "rows")
          && (selection.rowCount > 1 || selection.columnCount > 1),
        );
        const worksheets = hasAdvancedSelection
          ? [originalSheet]
          : editor.workbook.getWorksheets().filter((worksheet) => worksheet.visible);
        const selections: CatalogSelection[] = [];
        for (const worksheet of worksheets) {
          if (!hasAdvancedSelection) {
            catalogProgrammaticSelectionUntilRef.current = Date.now() + 250;
            containerRef.current?.focus();
            editor.workbook.setActiveWorksheet(worksheet.id);
            worksheet.setActiveCell({ row: 0, column: 0 });
            worksheet.getSelections()?.[0]?.setRange({ type: "cells", row: 0, rowCount: 1, column: 0, columnCount: 1 });
            // The SDK hydrates cell text lazily: a worksheet that was not active
            // returns an all-empty matrix until activation settles. Without this
            // wait every inactive sheet reads as blank and is silently dropped,
            // so a multi-sheet workbook only ever detects the active sheet.
            await waitForWorksheetHydration(worksheet);
          }
          const columnCount = Math.min(Math.max(worksheet.columnCount, 1), 128);
          const scanStart = hasAdvancedSelection ? Math.max(0, selection!.row - 50) : 0;
          const scanEnd = hasAdvancedSelection
            ? Math.min(worksheet.rowCount, selection!.row + selection!.rowCount)
            : Math.min(worksheet.rowCount, 550);
          if (scanEnd <= scanStart) continue;
          const range = worksheet.getRange({ type: "cells", row: scanStart, rowCount: scanEnd - scanStart, column: 0, columnCount });
          if (!range) continue;
          let rows = range.getText("matrix");
          if (!hasAdvancedSelection) {
          let lastRow = rows.length - 1;
          while (lastRow >= 0 && rows[lastRow].every((value) => !value.trim())) lastRow -= 1;
          if (lastRow < 0) continue;
          let lastColumn = 0;
          for (const row of rows.slice(0, lastRow + 1)) {
            for (let column = row.length - 1; column >= 0; column -= 1) {
              if (row[column]?.trim()) {
                lastColumn = Math.max(lastColumn, column);
                break;
              }
            }
          }
          rows = rows.slice(0, lastRow + 1).map((row) => row.slice(0, lastColumn + 1));
          }
          selections.push({
            sheetId: worksheet.id,
            sheetName: worksheet.name,
            rows,
            selectionStartRow: hasAdvancedSelection ? selection!.row - scanStart : 0,
          });
        }
        if (!hasAdvancedSelection) editor.workbook.setActiveWorksheet(originalSheet.id);
        if (selections.length === 0) throw new Error("No product data was found in this workbook.");
        return { selections, advancedSelection: hasAdvancedSelection };
      },
      previewCatalogCleanup(batch) {
        if (!batch) {
          catalogRangeTargetRef.current = undefined;
          setCatalogRange(undefined);
          return;
        }
        catalogRangeTargetRef.current = {
          sheetId: batch.sheetId,
          headerRowIndex: batch.headerRowIndex,
          firstRowIndex: batch.firstRowIndex,
          rowCount: batch.sourceRows.length,
          columnCount: batch.existingColumnCount,
        };
        const worksheet = editorRef.current?.workbook.getWorksheetById(batch.sheetId);
        worksheet?.setActiveCell({ row: batch.firstRowIndex, column: 0 });
        worksheet?.locateCell(batch.headerRowIndex, 0);
        scheduleCatalogRangeLayout();
      },
      applyCatalogCleanup(batch) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const worksheet = editor.workbook.getWorksheetById(batch.sheetId)
            ?? editor.workbook.getWorksheets().find((sheet) => sheet.name === batch.sheetName);
          if (!worksheet) {
            const available = editor.workbook.getWorksheets().map((sheet) => `${sheet.name}(${sheet.id})`).join(", ");
            throw new Error(`The source worksheet no longer exists: ${batch.sheetName}(${batch.sheetId}). Available: ${available || "none"}.`);
          }
          // Writing into a worksheet the user has not opened fails with
          // "单元格加载中" because the SDK has not hydrated its cells yet. Activate
          // the target and wait for it before mutating, so a multi-sheet cleanup
          // can write every sheet instead of only the one on screen.
          if (!worksheet.isActive) {
            catalogProgrammaticSelectionUntilRef.current = Date.now() + 250;
            editor.workbook.setActiveWorksheet(worksheet.id);
            await waitForWorksheetHydration(worksheet);
          }
          if (worksheet.columnCount < batch.existingColumnCount + 7) worksheet.addColumns(worksheet.columnCount, batch.existingColumnCount + 7 - worksheet.columnCount);
          const headers: Array<[number, string]> = [
            [batch.resultColumns.status, "OfficeDex Status"],
            [batch.resultColumns.issues, "OfficeDex Findings"],
            [batch.resultColumns.cleanup, "OfficeDex Cleanup"],
            [batch.resultColumns.handle, "Shopify URL Handle"],
            [batch.resultColumns.sku, "Clean SKU"],
            [batch.resultColumns.title, "Clean Title"],
            [batch.resultColumns.price, "Clean Price"],
          ];
          headers.forEach(([column, value]) => worksheet.getCell(batch.headerRowIndex, column)?.setCellText(value));
          for (const row of batch.rows) {
            worksheet.getCell(row.rowIndex, batch.resultColumns.status)?.setCellText(row.status);
            worksheet.getCell(row.rowIndex, batch.resultColumns.issues)?.setCellText(row.findings.map((item) => `[${item.severity.toUpperCase()}] ${item.message}`).join("; "));
            worksheet.getCell(row.rowIndex, batch.resultColumns.cleanup)?.setCellText(row.cleanupActions.map((item) => `[${item.safety.toUpperCase()}] ${item.message}: “${item.before}” → “${item.after}”`).join("; "));
            worksheet.getCell(row.rowIndex, batch.resultColumns.handle)?.setCellText(row.values.handle);
            worksheet.getCell(row.rowIndex, batch.resultColumns.sku)?.setCellText(row.values.sku);
            worksheet.getCell(row.rowIndex, batch.resultColumns.title)?.setCellText(row.values.title);
            worksheet.getCell(row.rowIndex, batch.resultColumns.price)?.setCellText(row.values.price);
          }
          await Promise.resolve();
          publishDirty(true);
          callbacksRef.current.onError?.(undefined);
          callbacksRef.current.onSaveError?.(undefined);
          publishState("dirty");
        });
      },
      replaceManagedSheet(input) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          const sheetName = input.sheetName.trim();
          if (!sheetName) throw new Error(t("spreadsheet.error.sheetNameRequired"));
          if (input.headers.length === 0) throw new Error(t("spreadsheet.error.headersRequired"));
          const workbook = editor.workbook;
          let worksheet = workbook.getWorksheets().find((sheet) => sheet.name === sheetName);
          if (!worksheet) {
            workbook.addWorksheet(sheetName);
            worksheet = workbook.getWorksheets().find((sheet) => sheet.name === sheetName);
          }
          if (!worksheet) throw new Error(t("spreadsheet.error.createSheet", { name: sheetName }));
          // Sheet SDK lazily hydrates cell models for inactive worksheets. Make
          // the managed sheet visible before reading or mutating ranges; retrying
          // writes alone cannot make an inactive sheet finish loading.
          workbook.setActiveWorksheet(worksheet.id);
          worksheet.setActiveCell({ row: 0, column: 0 });
          worksheet.locateCell(0, 0);

          const preservedByKey = new Map<string, Map<string, string>>();
          let existingMatrix: string[][] = [];
          const keyHeader = input.keyColumn?.trim();
          const preserveHeaders = (input.preserveColumns ?? []).map((header) => header.trim()).filter(Boolean);
          if (keyHeader && preserveHeaders.length > 0 && worksheet.rowCount > 1 && worksheet.columnCount > 0) {
            existingMatrix = await retryWhenSheetCellsReady(() => (
              worksheet!.getRange({ type: "cells", row: 0, rowCount: worksheet!.rowCount, column: 0, columnCount: worksheet!.columnCount })?.getText("matrix") ?? []
            ));
            const existingHeaders = existingMatrix[0] ?? [];
            const keyIndex = existingHeaders.indexOf(keyHeader);
            const preserveIndexes = preserveHeaders.map((header) => ({ header, index: existingHeaders.indexOf(header) })).filter((item) => item.index >= 0);
            if (keyIndex >= 0 && preserveIndexes.length > 0) {
              for (const row of existingMatrix.slice(1)) {
                const key = row[keyIndex]?.trim();
                if (!key) continue;
                const values = new Map<string, string>();
                preserveIndexes.forEach(({ header, index }) => values.set(header, row[index] ?? ""));
                preservedByKey.set(key, values);
              }
            }
          }

          const requiredRows = Math.max(1, input.rows.length + 1);
          const requiredColumns = input.headers.length;
          const targetKeyIndex = keyHeader ? input.headers.indexOf(keyHeader) : -1;
          const targetPreserveIndexes = preserveHeaders.map((header) => ({ header, index: input.headers.indexOf(header) })).filter((item) => item.index >= 0);
          const matrix = [input.headers, ...input.rows.map((row) => {
            const next = input.headers.map((_, column) => row[column] ?? "");
            const key = targetKeyIndex >= 0 ? next[targetKeyIndex]?.trim() : "";
            const preserved = key ? preservedByKey.get(key) : undefined;
            if (preserved) targetPreserveIndexes.forEach(({ header, index }) => { next[index] = preserved.get(header) ?? next[index]; });
            return next;
          })];
          const versionBeforeMutation = changeVersionRef.current;
          await editor.batchChanges(async () => {
            await retryWhenSheetCellsReady(() => {
              if (worksheet!.rowCount < requiredRows) worksheet!.addRows(worksheet!.rowCount, requiredRows - worksheet!.rowCount);
              if (worksheet!.columnCount < requiredColumns) worksheet!.addColumns(worksheet!.columnCount, requiredColumns - worksheet!.columnCount);
            });
            // Range.setText can update the rendered grid without reliably
            // hydrating inactive cells. Use cell commands for the visible editor;
            // the exact managed matrix is persisted separately during save.
            for (let row = 0; row < existingMatrix.length; row += 1) {
              for (let column = 0; column < existingMatrix[row].length; column += 1) {
                if (!existingMatrix[row][column] || (row < matrix.length && column < input.headers.length)) continue;
                await retryWhenSheetCellsReady(() => worksheet!.getCell(row, column)?.setCellText(""));
              }
            }
            for (let row = 0; row < matrix.length; row += 1) {
              for (let column = 0; column < input.headers.length; column += 1) {
                await retryWhenSheetCellsReady(() => worksheet!.getCell(row, column)?.setCellText(matrix[row][column] ?? ""));
              }
            }
            await retryWhenSheetCellsReady(() => {
              worksheet!.setColumnsWidth(input.headers.map((header, column) => ({ column, width: Math.min(320, Math.max(96, header.length * 12)) })));
            });
          });
          managedSheetsRef.current.set(sheetName, matrix.map((row) => [...row]));
          // Programmatic cell edits can emit their final change event after the
          // batch promise resolves. Let that stream become quiet before the Jira
          // panel starts saving, otherwise a late event marks a successful save
          // dirty again.
          await waitForChangeVersionQuiet(changeVersionRef);
          if (changeVersionRef.current === versionBeforeMutation) {
            changeVersionRef.current += 1;
            publishDirty(true);
            callbacksRef.current.onError?.(undefined);
            callbacksRef.current.onSaveError?.(undefined);
            publishState("dirty");
          }
        });
      },
      addChart(request) {
        return enqueueMarketingMutation(async () => {
          const editor = editorRef.current;
          if (!editor) throw new Error(t("spreadsheet.error.closed"));
          await waitForChartPlugin(editor);
          const worksheet = request.sheetId
            ? editor.workbook.getWorksheetById(request.sheetId)
            : request.sheetName
              ? editor.workbook.getWorksheets().find((sheet) => sheet.name === request.sheetName)
              : editor.activeSheet;
          if (!worksheet) throw new Error(t("spreadsheet.error.chartSheetMissing"));
          // addChartFromSelection reads the active sheet, so the requested sheet
          // has to be active before the chart is created.
          if (!worksheet.isActive) editor.workbook.setActiveWorksheet(worksheet.id);

          const versionBeforeMutation = changeVersionRef.current;
          const created = editor.charts.addChartFromSelection({
            range: { type: "cells", ...request.range },
            chart: {
              ...(request.title === undefined ? {} : { title: request.title }),
              ...(request.legendVisible === undefined ? {} : { legendVisible: request.legendVisible }),
              ...(request.width === undefined ? {} : { width: request.width }),
              ...(request.height === undefined ? {} : { height: request.height }),
              sheetId: worksheet.id,
            },
            series: {
              orientation: request.orientation ?? "auto",
              trimPaddings: true,
              firstAs: request.firstAs ?? "auto",
            },
            recommendation: { mode: "external", chartType: request.chartType },
          });
          if (!created) throw new Error(t("spreadsheet.error.chartFailed"));

          await waitForChangeVersionQuiet(changeVersionRef);
          if (changeVersionRef.current === versionBeforeMutation) {
            changeVersionRef.current += 1;
            publishDirty(true);
            callbacksRef.current.onError?.(undefined);
            callbacksRef.current.onSaveError?.(undefined);
            publishState("dirty");
          }
          return {
            chartId: created.chartId,
            chartType: created.chartType,
            sheetId: worksheet.id,
            sheetName: worksheet.name,
          };
        });
      },
    }), [autosave.flush, enqueueMarketingMutation, publishDirty, publishState, save, scheduleHeaderMarkerLayout, t]);

    useEffect(() => {
      const handlePointerDown = (event: PointerEvent) => {
        focusedRef.current = Boolean(containerRef.current?.contains(event.target as Node));
      };
      const handleKeyDown = (event: KeyboardEvent) => {
        if (!focusedRef.current || !event.metaKey || event.key.toLowerCase() !== "s") return;
        event.preventDefault();
        void saveHandlerRef.current();
      };
      document.addEventListener("pointerdown", handlePointerDown);
      document.addEventListener("keydown", handleKeyDown);
      return () => {
        document.removeEventListener("pointerdown", handlePointerDown);
        document.removeEventListener("keydown", handleKeyDown);
      };
    }, []);

    useEffect(() => {
      if (!dirtyRef.current) return;
      const handleBeforeUnload = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = "";
      };
      window.addEventListener("beforeunload", handleBeforeUnload);
      return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, [state]);

    useEffect(() => () => {
      callbacksRef.current.onDirtyChange?.(false);
    }, []);

    if (prepareError) {
      return (
        <section className="spreadsheet-canvas spreadsheet-canvas--error" aria-label={artifact.fileName}>
          <div className="spreadsheet-canvas__error">
            <AlertCircle aria-hidden="true" />
            <strong>{t("spreadsheet.error.cannotOpen")}</strong>
            <span>{prepareError}</span>
            <div>
              <Button variant="primary" size="small" onClick={() => {
                setPrepareError(null);
                setLoadAttempt((attempt) => attempt + 1);
              }}>{t("spreadsheet.error.retry")}</Button>
              <Button size="small" onClick={openExternal}>{t("spreadsheet.error.openExternal")}</Button>
            </div>
          </div>
        </section>
      );
    }

    return (
      <section className="spreadsheet-canvas" aria-label={artifact.fileName}>
        <div ref={containerRef} className="spreadsheet-canvas__editor" tabIndex={-1} />
        <div className="spreadsheet-header-markers" aria-hidden="true">
          {headerMarkers.map((marker) => (
            <span
              key={marker.column}
              className="spreadsheet-header-marker"
              data-status={marker.status}
              data-confidence={marker.confidence < 0.6 ? "low" : marker.confidence < 0.85 ? "medium" : "high"}
              title={`${marker.label} · ${marker.reason}`}
              style={{
                left: marker.left,
                top: marker.top,
                width: marker.width,
                height: marker.height,
              }}
            >
              <span>{marker.label}</span>
            </span>
          ))}
        </div>
        {catalogRange ? (
          <div
            className="spreadsheet-catalog-range"
            aria-hidden="true"
            style={{ left: catalogRange.left, top: catalogRange.top, width: catalogRange.width, height: catalogRange.height }}
          >
            <span>{t("catalog.detectedRows", { count: catalogRange.rowCount })}</span>
          </div>
        ) : null}
        {state === "loading" ? (
          <div className="spreadsheet-canvas__loading">
            <FileSpreadsheet aria-hidden="true" />
            <span>{t("spreadsheet.loading", { file: artifact.fileName })}</span>
          </div>
        ) : null}
      </section>
    );
  },
);
