/**
 * Native Kit Sheet live-stage writer.
 *
 * Receives structured `SheetRegionV2` frames (`workbook_meta`, `header`,
 * `rows`, `result`, `chart`, `reset`) and writes them directly into the open
 * scratch Kit Sheet workbook with clean typography, theme fills, number
 * formatting, frozen header rows, native charts, and active-cell focus
 * tracking so the user watches the real spreadsheet take shape live.
 */

const DEFAULT_THEME = {
  primaryHex: "#2F5E4E",
  headerBgHex: "#2F5E4E",
  headerFgHex: "#FFFFFF",
  zebraBgHex: "#F5F8F6",
};

const NUMERIC_PATTERN = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const CURRENCY_PATTERN = /^[$¥€£]\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const PERCENT_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?)%$/;

function parseA1Range(a1) {
  if (typeof a1 !== "string") return null;
  const match = /^([A-Z]{1,3})(\d{1,5}):([A-Z]{1,3})(\d{1,5})$/.exec(a1.trim().toUpperCase());
  if (!match) return null;
  const colIndex = letters => {
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
  };
  const c1 = colIndex(match[1]);
  const r1 = Number(match[2]) - 1;
  const c2 = colIndex(match[3]);
  const r2 = Number(match[4]) - 1;
  if (r1 < 0 || c1 < 0 || r2 < r1 || c2 < c1) return null;
  return { row: r1, column: c1, rowCount: r2 - r1 + 1, columnCount: c2 - c1 + 1 };
}

function coerceCellValue(raw, format) {
  if (raw === undefined || raw === null) return { value: null };
  const text = String(raw);
  const trimmed = text.trim();
  if (!trimmed) return { value: null };
  if (trimmed.startsWith("=")) {
    return { value: trimmed };
  }
  if (format === "text") {
    return { value: text, formatCategory: "text" };
  }
  if (NUMERIC_PATTERN.test(trimmed)) {
    const num = Number(trimmed.replaceAll(",", ""));
    if (Number.isFinite(num)) {
      return { value: num, align: "right" };
    }
  }
  if (CURRENCY_PATTERN.test(trimmed)) {
    return { value: trimmed, align: "right" };
  }
  if (PERCENT_PATTERN.test(trimmed)) {
    return { value: trimmed, align: "right" };
  }
  return { value: text };
}

function formatAlignForColumn(colMeta, inferredAlign) {
  if (colMeta?.align) return colMeta.align;
  if (colMeta?.format === "number" || colMeta?.format === "currency" || colMeta?.format === "percent") {
    return "right";
  }
  return inferredAlign ?? "left";
}

function sanitizeSheetName(name, fallback) {
  const cleaned = String(name ?? "")
    .replace(/[\\/?*[\]:]/g, " ")
    .trim()
    .slice(0, 31);
  return cleaned || fallback;
}

async function ensureGridCapacity(sheet, requiredRows, requiredCols, signal) {
  signal?.throwIfAborted();
  if (requiredRows > sheet.rowCount && sheet.rowCount > 0) {
    await sheet.addRows(sheet.rowCount - 1, requiredRows - sheet.rowCount, "down");
    signal?.throwIfAborted();
  }
  if (requiredCols > sheet.columnCount && sheet.columnCount > 0) {
    await sheet.addColumns(sheet.columnCount - 1, requiredCols - sheet.columnCount, "right");
    signal?.throwIfAborted();
  }
}

export function createSheetLiveStage() {
  let theme = { ...DEFAULT_THEME };
  const sheetIdByIndex = new Map();
  const sheetStateByIndex = new Map();
  let defaultSheetClaimed = false;
  let totalRowsWritten = 0;
  let totalChartsAdded = 0;
  let activeSheetName = "";
  let sheetSwitches = 0;

  function resetState() {
    theme = { ...DEFAULT_THEME };
    sheetIdByIndex.clear();
    sheetStateByIndex.clear();
    defaultSheetClaimed = false;
    totalRowsWritten = 0;
    totalChartsAdded = 0;
    activeSheetName = "";
    sheetSwitches = 0;
  }

  function getStats() {
    return {
      sheets: sheetStateByIndex.size,
      rows: totalRowsWritten,
      charts: totalChartsAdded,
      activeSheet: activeSheetName,
      sheetSwitches,
    };
  }

  function publishStats() {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.dataset.liveStageSheetStats = JSON.stringify(getStats());
    }
  }

  async function ensureWorksheet(workbook, index, rawName) {
    const safeName = sanitizeSheetName(rawName, `Sheet ${index + 1}`);
    const existingId = sheetIdByIndex.get(index);
    if (existingId) {
      const found = workbook.getWorksheetById?.(existingId) ??
        workbook.getWorksheets().find(ws => ws.id === existingId);
      if (found) return found;
    }

    const worksheets = workbook.getWorksheets();
    const byName = worksheets.find(ws => ws.name.toLowerCase() === safeName.toLowerCase());
    if (byName) {
      sheetIdByIndex.set(index, byName.id);
      return byName;
    }

    if (!defaultSheetClaimed && worksheets.length > 0 && index === 0) {
      const first = worksheets[0];
      defaultSheetClaimed = true;
      if (first.name !== safeName) {
        try {
          await first.rename(safeName);
        } catch {
          // Keep existing sheet name if Kit rejects rename.
        }
      }
      sheetIdByIndex.set(index, first.id);
      return first;
    }

    let uniqueName = safeName;
    let suffix = 2;
    while (workbook.getWorksheets().some(ws => ws.name.toLowerCase() === uniqueName.toLowerCase())) {
      uniqueName = `${safeName.slice(0, 27)} (${suffix++})`;
    }
    await workbook.addWorksheet(uniqueName);
    const created = workbook.getWorksheets().find(ws => ws.name === uniqueName) ??
      workbook.getWorksheets().at(-1);
    if (created) {
      sheetIdByIndex.set(index, created.id);
    }
    return created;
  }

  async function followSheet(workbook, sheet, row, signal) {
    signal?.throwIfAborted();
    try {
      if (workbook.getActiveWorksheet()?.id !== sheet.id) {
        await workbook.setActiveWorksheet(sheet.id);
        if (workbook.getActiveWorksheet()?.id !== sheet.id) return false;
        sheetSwitches += 1;
      }
      activeSheetName = sheet.name;
      signal?.throwIfAborted();
      if (row !== undefined) await sheet.setActiveCell?.({ row, column: 0 });
    } catch {
      // The camera is best effort; a Kit tab error must not retry a successful data write.
      signal?.throwIfAborted();
      return false;
    }
    signal?.throwIfAborted();
    return true;
  }

  async function applyRegion(sheetApi, region, camera, signal) {
    signal?.throwIfAborted();
    const workbook = sheetApi?.workbook;
    if (!workbook) throw new Error("Kit Sheet workbook API is unavailable");
    const follow = camera === undefined || camera.follow === true;

    if (region.kind === "reset") {
      resetState();
      publishStats();
      return { ok: true, kind: "reset", ...getStats() };
    }
    if (region.kind === "sheet_done") return { ok: true, kind: "sheet_done", ...getStats() };

    if (region.kind === "workbook_meta") {
      if (region.theme) {
        theme = {
          primaryHex: region.theme.primaryHex || DEFAULT_THEME.primaryHex,
          headerBgHex: region.theme.headerBgHex || DEFAULT_THEME.headerBgHex,
          headerFgHex: region.theme.headerFgHex || DEFAULT_THEME.headerFgHex,
          zebraBgHex: region.theme.zebraBgHex || DEFAULT_THEME.zebraBgHex,
        };
      }
      for (let i = 0; i < region.sheetNames.length; i++) {
        const ws = await ensureWorksheet(workbook, i, region.sheetNames[i]);
        signal?.throwIfAborted();
        if (ws && !sheetStateByIndex.has(i)) {
          sheetStateByIndex.set(i, {
            name: ws.name,
            headerRow: 0,
            dataStartRow: 1,
            colCount: 0,
            maxRow: 0,
            columns: [],
          });
        }
      }
      const firstId = sheetIdByIndex.get(0);
      const firstWs = firstId ? workbook.getWorksheets().find(ws => ws.id === firstId) : workbook.getWorksheets()[0];
      if (firstWs && follow) await followSheet(workbook, firstWs, undefined, signal);
      publishStats();
      return { ok: true, kind: "workbook_meta", ...getStats() };
    }

    const sheet = await ensureWorksheet(workbook, region.index, region.sheet);
    signal?.throwIfAborted();
    if (!sheet) throw new Error(`Could not resolve worksheet ${region.sheet}`);
    let state = sheetStateByIndex.get(region.index);
    if (!state) {
      state = {
        name: sheet.name,
        headerRow: 0,
        dataStartRow: 1,
        colCount: 0,
        maxRow: 0,
        columns: [],
      };
      sheetStateByIndex.set(region.index, state);
    }

    if (region.kind === "header") {
      const headerCells = region.rows[0] ?? [];
      const colMeta = region.columns ?? [];
      const colCount = Math.max(headerCells.length, colMeta.length, 1);
      state.columns = colMeta;
      state.colCount = colCount;

      let cursorRow = 0;
      const hasTitle = Boolean(region.title);
      const hasSummary = Array.isArray(region.summary) && region.summary.length > 0;
      const estimatedRows = (hasTitle ? 2 : 0) + (hasSummary ? 2 : 0) + 1;
      await ensureGridCapacity(sheet, Math.max(estimatedRows + 4, 20), Math.max(colCount + 2, 10), signal);

      if (hasTitle) {
        const titleRow = Array.from({ length: colCount }, (_, c) => ({
          value: c === 0 ? region.title : null,
          bold: true,
          fontSize: 14,
          color: theme.headerFgHex,
          background: theme.primaryHex,
          vertical: "middle",
        }));
        await sheet.getRange({ type: "cells", row: cursorRow, column: 0, rowCount: 1, columnCount: colCount }).setData([titleRow]);
        signal?.throwIfAborted();
        cursorRow += 1;
        if (region.subtitle) {
          const subRow = Array.from({ length: colCount }, (_, c) => ({
            value: c === 0 ? region.subtitle : null,
            italic: true,
            fontSize: 10,
            color: "#4B5563",
            background: theme.zebraBgHex,
          }));
          await sheet.getRange({ type: "cells", row: cursorRow, column: 0, rowCount: 1, columnCount: colCount }).setData([subRow]);
          signal?.throwIfAborted();
          cursorRow += 1;
        }
      }

      if (hasSummary) {
        const kpiCols = Math.min(colCount, Math.max(region.summary.length, 1));
        const labelRow = Array.from({ length: kpiCols }, (_, i) => ({
          value: region.summary[i]?.label ?? null,
          fontSize: 9,
          color: "#6B7280",
          background: theme.zebraBgHex,
          bold: true,
        }));
        const valueRow = Array.from({ length: kpiCols }, (_, i) => ({
          value: region.summary[i]?.value ?? null,
          fontSize: 12,
          color: theme.primaryHex,
          background: theme.zebraBgHex,
          bold: true,
        }));
        await sheet.getRange({ type: "cells", row: cursorRow, column: 0, rowCount: 2, columnCount: kpiCols }).setData([labelRow, valueRow]);
        signal?.throwIfAborted();
        cursorRow += 2;
      }

      state.headerRow = cursorRow;
      state.dataStartRow = cursorRow + 1;
      state.maxRow = Math.max(state.maxRow, cursorRow);

      const headerRowData = Array.from({ length: colCount }, (_, c) => {
        const meta = colMeta[c];
        const label = headerCells[c] ?? meta?.label ?? "";
        return {
          value: label,
          bold: true,
          background: theme.headerBgHex,
          color: theme.headerFgHex,
          align: formatAlignForColumn(meta, "left"),
          vertical: "middle",
        };
      });
      await sheet.getRange({ type: "cells", row: cursorRow, column: 0, rowCount: 1, columnCount: colCount }).setData([headerRowData]);
      signal?.throwIfAborted();

      // Apply sensible column widths based on metadata or header length.
      const widths = Array.from({ length: colCount }, (_, c) => {
        const metaWidth = colMeta[c]?.width;
        const labelLen = String(headerCells[c] ?? colMeta[c]?.label ?? "").length;
        const px = metaWidth
          ? Math.max(72, Math.min(340, Math.round(metaWidth * 8.5)))
          : Math.max(96, Math.min(240, labelLen * 11 + 32));
        return { column: c, width: px };
      });
      try {
        await sheet.setColumnsWidth(widths);
      } catch {
        // Non-fatal if Kit skips column width update.
      }
      signal?.throwIfAborted();

      const freeze = region.freezeRow ?? (cursorRow + 1);
      if (freeze > 0 && freeze < sheet.rowCount) {
        try {
          await sheet.setFrozenRowCount(freeze);
        } catch {
          // Non-fatal if freeze is unsupported in current frame.
        }
      }
      signal?.throwIfAborted();

      if (follow) await followSheet(workbook, sheet, cursorRow, signal);

      publishStats();
      return { ok: true, kind: "header", sheet: sheet.name, headerRow: cursorRow, ...getStats() };
    }

    if (region.kind === "rows") {
      const colCount = Math.max(
        state.colCount,
        ...region.rows.map(r => r.length),
        1,
      );
      state.colCount = colCount;
      // Semantic `start` is 1-based relative to the header row (`start = 1` is first data row).
      const semanticOffset = Math.max(0, region.start - 1);
      const targetRow = state.dataStartRow + semanticOffset;
      await ensureGridCapacity(sheet, targetRow + region.rows.length + 4, Math.max(colCount + 2, 10), signal);

      const matrix = region.rows.map((cells, rIdx) => {
        const absoluteRow = targetRow + rIdx;
        const isTotals = Boolean(region.isTotalsRow && rIdx === region.rows.length - 1);
        const isZebra = !isTotals && ((semanticOffset + rIdx) % 2 === 1);
        return Array.from({ length: colCount }, (_, cIdx) => {
          const meta = state.columns[cIdx];
          const coerced = coerceCellValue(cells[cIdx] ?? "", meta?.format);
          return {
            ...coerced,
            align: formatAlignForColumn(meta, coerced.align),
            ...(isZebra ? { background: theme.zebraBgHex } : {}),
            ...(isTotals
              ? {
                  bold: true,
                  background: theme.zebraBgHex,
                  borderTop: { style: "thin", color: theme.primaryHex },
                  borderBottom: { style: "double", color: theme.primaryHex },
                }
              : {}),
            ...(absoluteRow < 0 ? {} : {}),
          };
        });
      });

      await sheet.getRange({
        type: "cells",
        row: targetRow,
        column: 0,
        rowCount: matrix.length,
        columnCount: colCount,
      }).setData(matrix);
      signal?.throwIfAborted();

      state.maxRow = Math.max(state.maxRow, targetRow + matrix.length - 1);
      totalRowsWritten += matrix.length;

      if (follow) await followSheet(workbook, sheet, targetRow + matrix.length - 1, signal);

      publishStats();
      return { ok: true, kind: "rows", sheet: sheet.name, startRow: targetRow, count: matrix.length, ...getStats() };
    }

    if (region.kind === "result") {
      const targetRow = Math.max(state.maxRow + 2, state.dataStartRow + 1);
      const colCount = Math.max(2, state.colCount);
      await ensureGridCapacity(sheet, targetRow + region.rows.length + 4, colCount + 2, signal);
      const matrix = region.rows.map(([label, val]) => {
        const coerced = coerceCellValue(val ?? "");
        return [
          { value: label ?? "", bold: true, background: theme.zebraBgHex, color: theme.primaryHex },
          { ...coerced, bold: true, background: theme.zebraBgHex },
        ];
      });
      await sheet.getRange({
        type: "cells",
        row: targetRow,
        column: 0,
        rowCount: matrix.length,
        columnCount: 2,
      }).setData(matrix);
      signal?.throwIfAborted();
      state.maxRow = Math.max(state.maxRow, targetRow + matrix.length - 1);
      if (follow) await followSheet(workbook, sheet, targetRow, signal);
      publishStats();
      return { ok: true, kind: "result", sheet: sheet.name, ...getStats() };
    }

    if (region.kind === "chart") {
      let range = parseA1Range(region.rangeA1);
      if (!range && state.maxRow >= state.dataStartRow && state.colCount >= 2) {
        range = {
          row: state.headerRow,
          column: 0,
          rowCount: Math.min(32, state.maxRow - state.headerRow + 1),
          columnCount: Math.min(6, state.colCount),
        };
      }
      let chartAdded = false;
      if (range && typeof sheet.charts?.addFromSelection === "function") {
        try {
          const created = await sheet.charts.addFromSelection({
            range: { type: "cells", ...range },
            chart: {
              title: region.title || `${sheet.name} Chart`,
              legendVisible: true,
              ...(region.chartType ? { type: region.chartType } : {}),
            },
          });
          if (created) {
            totalChartsAdded += 1;
            chartAdded = true;
          }
        } catch {
          // Graceful fallback if Kit rejects chart type or selection.
        }
      }
      if (follow) await followSheet(workbook, sheet, undefined, signal);
      publishStats();
      return { ok: true, kind: "chart", sheet: sheet.name, chartAdded, ...getStats() };
    }

    return { ok: true, ...getStats() };
  }

  async function focusSheet(sheetApi, index, signal) {
    const workbook = sheetApi?.workbook;
    const id = sheetIdByIndex.get(index);
    const sheet = workbook?.getWorksheets().find(item => item.id === id);
    if (!sheet) return false;
    const followed = await followSheet(workbook, sheet, sheetStateByIndex.get(index)?.maxRow, signal);
    publishStats();
    return followed;
  }
  return { applyRegion, focusSheet, reset: resetState, getStats };
}
