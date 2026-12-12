const maxSnapshotCells = 20_000;
const maxSnapshotText = 100_000;
const maxManagedCells = 50_000;
const completeStatus = "\u5df2\u5b8c\u6210";
const preserveCalcError = Symbol("preserve calculation error");
const writeReviews = new Map();

const styleKeys = ["background", "color", "bold", "italic", "underline", "strike", "fontFamily", "fontSize",
  "align", "vertical", "wrap", "format", "formatCategory", "precision", "borderTop", "borderRight", "borderBottom", "borderLeft"];
const styleNames = { font_family: "fontFamily", font_size: "fontSize", number_format: "formatCategory" };
const lineStyles = ["none", "thin", "medium", "dashed", "dotted", "thick", "double"];
const catalogHeaders = {
  status: "OfficeDex Status", issues: "OfficeDex Findings", cleanup: "OfficeDex Cleanup", handle: "Shopify URL Handle",
  sku: "Clean SKU", title: "Clean Title", price: "Clean Price",
};

const bounds = (row, column, rowCount = 1, columnCount = 1) => ({ type: "cells", row, column, rowCount, columnCount });
const fromLegacyRange = ({ start_row, start_column, row_count, column_count }) => bounds(start_row, start_column, row_count, column_count);
const sheetInfo = sheet => ({ sheetId: sheet.id, sheetName: sheet.name });
const editResult = (sheet, changed, detail) => ({ noChanges: !changed, ...sheetInfo(sheet), ...detail });

function worksheet(workbook, id, name) {
  const result = id !== undefined ? workbook.getWorksheetById(id) :
    workbook.getWorksheets().find(sheet => sheet.name === name);
  if (!result || (name !== undefined && result.name !== name)) throw new Error("The requested worksheet is no longer available.");
  return result;
}

function activate(workbook, sheet) {
  if (workbook.getActiveWorksheet().id === sheet.id) return;
  workbook.setActiveWorksheet(sheet.id);
  if (workbook.getActiveWorksheet().id !== sheet.id) throw new Error("The requested worksheet could not be activated.");
}

function getRange(sheet, target) {
  if (target.row + target.rowCount > sheet.rowCount || target.column + target.columnCount > sheet.columnCount) {
    throw new Error("Worksheet range is outside the grid.");
  }
  const range = sheet.getRange(target);
  if (!range) throw new Error("Worksheet range is unavailable.");
  return range;
}

async function readWhenReady(read) {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!/单元格加载中|cells? (?:are )?(?:still )?loading/i.test(error?.message ?? "") || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

async function grow(sheet, rowCount, columnCount, markMutation) {
  if (rowCount > sheet.rowCount) {
    if (!sheet.rowCount) throw new Error("Worksheet has no rows.");
    markMutation();
    await sheet.addRows(sheet.rowCount - 1, rowCount - sheet.rowCount, "down");
  }
  if (columnCount > sheet.columnCount) {
    if (!sheet.columnCount) throw new Error("Worksheet has no columns.");
    markMutation();
    await sheet.addColumns(sheet.columnCount - 1, columnCount - sheet.columnCount, "right");
  }
}

function cellText(sheet, row, column, data) {
  if (typeof data?.text === "string") return data.text;
  return sheet.getCell(row, column)?.getCellText() ?? "";
}

async function readText(sheet, target) {
  return readWhenReady(() => {
    const data = getRange(sheet, target).getData();
    return Array.from({ length: target.rowCount }, (_, row) => Array.from(
      { length: target.columnCount }, (_, column) => cellText(sheet, target.row + row, target.column + column, data[row]?.[column]),
    ));
  });
}

async function readInactiveSheet(sheet, target, deadline) {
  let matrix = await readText(sheet, target);
  // A background worksheet can briefly return blank cells while loading.
  while (Date.now() < deadline && !matrix.some(line => line.some(Boolean))) {
    await new Promise(resolve => setTimeout(resolve, 25));
    matrix = await readText(sheet, target);
  }
  return matrix;
}

async function setPatch(sheet, target, data, markMutation) {
  if (data.every(line => line.every(Boolean))) {
    const range = getRange(sheet, target);
    markMutation();
    await range.setData(data);
    return;
  }
  // Kit treats empty objects in a setData matrix as clears. Write only
  // contiguous runs of changed cells so formulas outside a run are untouched.
  for (const [row, line] of data.entries()) {
    let start = 0;
    while (start < line.length) {
      if (!line[start]) {
        start++;
        continue;
      }
      let end = start + 1;
      while (end < line.length && line[end]) end++;
      const range = getRange(sheet, bounds(target.row + row, target.column + start, 1, end - start));
      markMutation();
      await range.setData([line.slice(start, end)]);
      start = end;
    }
  }
}

function literalCell(text) {
  // Kit infers types on XLSX export unless the cell uses the text format.
  return text === "" ? { value: null } : { value: text, formatCategory: "text" };
}

async function writeText(sheet, target, values, previous, markMutation) {
  const data = values.map((line, row) => line.map((text, column) => text === previous[row][column] ? null : literalCell(text)));
  if (!data.some(line => line.some(Boolean))) return false;
  await setPatch(sheet, target, data, markMutation);
  return true;
}

async function snapshot(workbook, args) {
  const active = workbook.getActiveWorksheet();
  const sheets = args.sheet_id === undefined ? workbook.getWorksheets().filter(sheet => sheet.visible) :
    [worksheet(workbook, args.sheet_id)];
  const result = [];
  let cellBudget = maxSnapshotCells;
  let textBudget = maxSnapshotText;
  const hydrationDeadline = Date.now() + 3_000;
  // Reading through the worksheet handle keeps the visible grid mounted.
  for (const sheet of sheets) {
    const columnCount = Math.min(args.max_columns ?? 64, sheet.columnCount);
    const rowCount = columnCount && textBudget ? Math.min(args.max_rows ?? 200, sheet.rowCount, Math.floor(cellBudget / columnCount)) : 0;
    const values = [];
    let truncated = rowCount < sheet.rowCount || columnCount < sheet.columnCount;
    if (rowCount > 0) {
      const target = bounds(0, 0, rowCount, columnCount);
      const matrix = sheet.id !== active.id ?
        await readInactiveSheet(sheet, target, Math.min(hydrationDeadline, Date.now() + 1_000)) :
        await readText(sheet, target);
      for (const line of matrix) {
        const size = line.reduce((sum, text) => sum + text.length, 0);
        if (size > textBudget) {
          truncated = true;
          textBudget = 0;
          break;
        }
        values.push(line);
        textBudget -= size;
      }
      cellBudget -= rowCount * columnCount;
    }
    result.push({ id: sheet.id, name: sheet.name, rowCount: sheet.rowCount, columnCount: sheet.columnCount,
      rows: values, truncated });
  }
  return { activeSheetId: active.id, sheets: result };
}

async function readSelection(sheet) {
  const selection = sheet.getSelections()?.[0]?.getRange();
  if (!selection || !["cells", "rows"].includes(selection.type)) throw new Error("Select cells or rows to read.");
  const wholeRows = selection.type === "rows";
  const target = bounds(selection.row, wholeRows ? 0 : selection.column, selection.rowCount,
    wholeRows ? sheet.columnCount : selection.columnCount);
  if (target.rowCount * target.columnCount > 10_000) throw new Error("The worksheet selection is too large.");
  const values = await readText(sheet, target);
  if (values.flat().reduce((sum, text) => sum + text.length, 0) > maxSnapshotText) throw new Error("The worksheet selection contains too much text.");
  const { type, ...range } = target;
  return { ...sheetInfo(sheet), range, values };
}

function matchesValue(cell, value) {
  if (cell?.formula) return false;
  if (value === null || value === "") return cell?.value == null && !cell?.text;
  return cell?.value?.type === "primitive" && cell.value.value === value &&
    (typeof value === "string" || !(cell.formatCategory === "text" || cell.format === "@"));
}

function valuePatch(cell, value) {
  const patch = {};
  for (const key of styleKeys) if (cell?.[key] != null) patch[key] = cell[key];
  if (typeof value === "string" && value !== "") {
    delete patch.format;
    patch.formatCategory = "text";
  } else if (value != null && value !== "" && (patch.formatCategory === "text" || patch.format === "@")) {
    delete patch.format;
    patch.formatCategory = "auto";
  }
  return { ...patch, value: value === "" ? null : value };
}

function address(row, column) {
  let name = "";
  for (let index = column + 1; index; index = Math.floor((index - 1) / 26)) name = String.fromCharCode(65 + (index - 1) % 26) + name;
  return name + (row + 1);
}

function cellState(cell) {
  return JSON.stringify([cell?.formula || null, cell?.formula ? null : cell?.value ?? null,
    cell?.format ?? null, cell?.formatCategory ?? null, cell?.precision ?? null]);
}

const identifierAtRisk = (cell, next) => typeof next === "number" && typeof cell?.value?.value === "string" &&
  /^(?:0\d+|\d{11,})$/.test(cell.value.value);

async function reviewWrite(sheet, args) {
  const { start_row, start_column, values, review_id } = args;
  const height = Math.min(values.length, sheet.rowCount - start_row);
  const width = Math.min(values[0].length, sheet.columnCount - start_column);
  const data = height > 0 && width > 0 ? await readWhenReady(() => getRange(sheet, bounds(start_row, start_column, height, width)).getData()) : [];
  const examples = [];
  let formulas = 0, identifiers = 0, characters = 0;
  const states = values.map((line, r) => line.map((value, c) => {
    const cell = data[r]?.[c];
    if (cell?.formula) formulas++;
    if (identifierAtRisk(cell, value)) identifiers++;
    if (examples.length < 5) examples.push(`${address(start_row + r, start_column + c)}: ${String(cell?.formula || cell?.text || "(blank)").slice(0, 80)} → ${JSON.stringify(value).slice(0, 80)}`);
    const state = cellState(cell);
    characters += state.length;
    if (characters > 1_000_000) throw new Error("Review this worksheet change in smaller ranges.");
    return state;
  }));
  if (writeReviews.size >= 16) writeReviews.delete(writeReviews.keys().next().value);
  writeReviews.set(review_id, { sheetId: sheet.id, start_row, start_column, states });
  const first = address(start_row, start_column);
  const last = address(start_row + values.length - 1, start_column + values[0].length - 1);
  return { target: `${sheet.name}!${first}${first === last ? "" : ":" + last}`, cells: values.length * values[0].length,
    formulas, identifiers, examples };
}

async function writeCells(sheet, { start_row, start_column, values, replace_formulas = false, convert_identifiers = false, review_id }, markMutation) {
  const target = bounds(start_row, start_column, values.length, values[0].length);
  const review = writeReviews.get(review_id);
  if (review_id && (!review || review.sheetId !== sheet.id || review.start_row !== start_row || review.start_column !== start_column)) {
    throw new Error("The worksheet review expired. Inspect the current cells and request approval again.");
  }
  writeReviews.delete(review_id);
  const grew = target.row + target.rowCount > sheet.rowCount || target.column + target.columnCount > sheet.columnCount;
  await grow(sheet, target.row + target.rowCount, target.column + target.columnCount, markMutation);
  const range = getRange(sheet, target);
  const previous = await readWhenReady(() => range.getData());
  let written = 0;
  const conflicts = [];
  const protectedCells = [];
  const bulk = values.length * values[0].length > 1;
  const patches = values.map((line, row) => line.map((value, column) => {
    const cell = previous[row]?.[column];
    if (review && review.states[row]?.[column] !== cellState(cell) && !matchesValue(cell, value)) {
      conflicts.push(address(start_row + row, start_column + column));
      return null;
    }
    if (cell?.formula && !replace_formulas) {
      if (typeof value === "string" && value === cell.text) return null;
      if (!bulk) throw new Error("This edit would replace a formula with a fixed value. Confirm formula replacement first.");
      protectedCells.push(address(start_row + row, start_column + column));
      return null;
    }
    if (!convert_identifiers && identifierAtRisk(cell, value)) {
      protectedCells.push(address(start_row + row, start_column + column));
      return null;
    }
    if (matchesValue(cell, value)) return null;
    written++;
    return valuePatch(cell, value);
  }));
  const skipped = { ...(conflicts.length && { skippedConflicts: conflicts }), ...(protectedCells.length && { skippedProtected: protectedCells }) };
  if (written) {
    await setPatch(sheet, target, patches, markMutation);
    const after = await readWhenReady(() => range.getData());
    for (const [row, line] of patches.entries()) for (const [column, patch] of line.entries()) {
      if (patch && !matchesValue(after[row]?.[column], values[row][column])) {
        throw new Error(`The editor did not confirm the requested value and type at row ${start_row + row + 1}, column ${start_column + column + 1}.`);
      }
    }
  }
  return editResult(sheet, written > 0 || grew, { written, ...skipped });
}

function stylePatch(style) {
  const patch = {};
  for (const [key, value] of Object.entries(style)) {
    if (key !== "border" && !key.startsWith("border_")) patch[styleNames[key] ?? key] = value;
  }
  for (const side of ["top", "right", "bottom", "left"]) {
    const border = style[`border_${side}`] ?? style.border;
    if (border) patch[`border${side[0].toUpperCase()}${side.slice(1)}`] =
      [border.color ?? "#000000", lineStyles.indexOf(border.line_style ?? "thin")];
  }
  return patch;
}

function styledCell(cell, text, patch) {
  const style = {};
  for (const key of styleKeys) if (cell?.[key] != null) style[key] = cell[key];
  if (Object.entries(patch).every(([key, value]) => JSON.stringify(style[key]) === JSON.stringify(value))) return null;
  const merged = { ...style, ...patch };
  if (cell?.formula) return { ...merged, formula: cell.formula, ...(cell.quotePrefix === true && { quotePrefix: true }) };
  if (cell?.value?.type === "primitive" || cell?.value?.type === "date") return { ...merged, value: cell.value.value };
  // The public API cannot write a bare error value. Keep the original cell.
  if (cell?.value?.type === "calcError") return preserveCalcError;
  return { ...merged, text };
}

async function formatCells(sheet, args, markMutation) {
  const patch = stylePatch(args.style);
  const plans = [];
  let skippedCalcErrors = 0;
  let inBounds = false;
  for (const input of args.ranges ?? [args.range]) {
    const target = fromLegacyRange(input);
    target.rowCount = Math.min(target.rowCount, sheet.rowCount - target.row);
    target.columnCount = Math.min(target.columnCount, sheet.columnCount - target.column);
    if (target.rowCount < 1 || target.columnCount < 1) continue;
    inBounds = true;
    const range = getRange(sheet, target);
    const data = await readWhenReady(() => range.getData());
    const matrix = Array.from({ length: target.rowCount }, (_, row) => Array.from({ length: target.columnCount }, (_, column) => {
      const cell = data[row]?.[column];
      const update = styledCell(cell, cellText(sheet, target.row + row, target.column + column, cell), patch);
      if (update !== preserveCalcError) return update;
      skippedCalcErrors++;
      return null;
    }));
    const changed = matrix.flat().filter(Boolean).length;
    if (changed) plans.push({ target, matrix, changed });
  }
  if (!inBounds) throw new Error("No formatting range intersects the worksheet.");
  for (const { target, matrix } of plans) await setPatch(sheet, target, matrix, markMutation);
  return editResult(sheet, plans.length > 0, {
    formatted: plans.reduce((sum, plan) => sum + plan.changed, 0),
    ...(skippedCalcErrors > 0 && { skippedCalcErrors }),
  });
}

async function addChart(sheet, args, markMutation) {
  const range = fromLegacyRange(args.range);
  getRange(sheet, range);
  const position = { ...(args.width !== undefined && { width: args.width }), ...(args.height !== undefined && { height: args.height }) };
  markMutation();
  const result = await sheet.charts.addFromSelection({
    range,
    chart: {
      ...(args.title !== undefined && { title: args.title }),
      ...(args.legend_visible !== undefined && { legendVisible: args.legend_visible }),
      ...(Object.keys(position).length && { position }),
    },
    series: { orientation: args.orientation ?? "auto", trimPaddings: true, firstAs: args.first_as ?? "auto" },
    recommendation: { mode: "external", chartType: args.chart_type },
  });
  if (!result?.chartId) throw new Error("The worksheet did not create a chart from the requested range.");
  if (result.chartType !== args.chart_type) throw new Error("The worksheet created a different chart type. Inspect it before retrying.");
  return editResult(sheet, true, { chartId: result.chartId, chartType: result.chartType });
}

async function writeStatus(sheet, row, column, status, markMutation) {
  const target = bounds(row, column);
  const previous = await readText(sheet, target);
  if (previous[0][0] === status) return false;
  markMutation();
  await getRange(sheet, target).setData([[literalCell(status)]]);
  if ((await readText(sheet, target))[0][0] !== status) throw new Error("The worksheet did not accept the requested status.");
  return true;
}

async function insertImage(workbook, sheet, args, row, column, statusColumn, hooks, markMutation) {
  getRange(sheet, bounds(row, column));
  if (statusColumn >= 0) getRange(sheet, bounds(row, statusColumn));
  if (!hooks.insertImage) throw new Error("Worksheet image insertion is unavailable.");
  const source = args.file_id ? await hooks.resolveImage?.(args.file_id) : { mime: args.mime, dataBase64: args.data_base64 };
  if (!source?.mime || !source.dataBase64) throw new Error("The granted image is unavailable.");
  const reference = await hooks.insertImage(source, file => {
    activate(workbook, sheet);
    const cell = sheet.getCell(row, column);
    if (typeof cell?.insertImage !== "function") throw new Error("Worksheet image insertion is unavailable.");
    sheet.setActiveCell({ row, column });
    markMutation();
    return cell.insertImage(file);
  });
  if (typeof reference !== "string" || !reference) throw new Error("The worksheet did not confirm image insertion.");
  if (statusColumn >= 0) await writeStatus(sheet, row, statusColumn, completeStatus, markMutation);
  return editResult(sheet, true, { inserted: true, url: reference, reference, row, column });
}

async function applyCleanup(sheet, batch, markMutation) {
  const columns = Object.entries(catalogHeaders).map(([key, title]) => ({ key, title, column: batch.resultColumns[key] }));
  const data = [{ rowIndex: batch.headerRowIndex, values: Object.fromEntries(columns.map(({ key, title }) => [key, title])) }];
  for (const item of batch.rows) data.push({ rowIndex: item.rowIndex, values: {
    ...item.values,
    status: item.status,
    issues: item.findings.map(value => `[${value.severity.toUpperCase()}] ${value.message}`).join("; ").slice(0, 32_767),
    cleanup: item.cleanupActions.map(value => `[${value.safety.toUpperCase()}] ${value.message}: \u201c${value.before}\u201d \u2192 \u201c${value.after}\u201d`).join("; ").slice(0, 32_767),
  } });
  if (data.some(({ rowIndex }) => rowIndex >= sheet.rowCount)) throw new Error("A catalog row is outside the worksheet.");
  const columnCount = Math.max(...columns.map(({ column }) => column)) + 1;
  const grew = columnCount > sheet.columnCount;
  await grow(sheet, sheet.rowCount, columnCount, markMutation);
  let changed = grew;
  // Keep sparse writeback from touching cells between the approved result columns.
  const plans = [];
  for (const item of data) for (const { key, column } of columns) {
    const target = bounds(item.rowIndex, column);
    const old = await readText(sheet, target);
    if (old[0][0] !== item.values[key]) plans.push({ range: getRange(sheet, target), text: item.values[key] });
  }
  for (const { range, text } of plans) {
    markMutation();
    await range.setData([[literalCell(text)]]);
    changed = true;
  }
  return editResult(sheet, changed, { applied: changed, sheet_id: sheet.id });
}

async function writeManagedSheet(workbook, args, markMutation) {
  let sheet = workbook.getWorksheets().find(item => item.name === args.sheet_name);
  const created = !sheet;
  if (created) {
    if (workbook.getWorksheets().some(item => item.name.toLowerCase() === args.sheet_name.toLowerCase())) {
      throw new Error("The managed worksheet name differs only by case from an existing worksheet.");
    }
    markMutation();
    await workbook.addWorksheet(args.sheet_name);
    sheet = worksheet(workbook, undefined, args.sheet_name);
  }
  activate(workbook, sheet);
  const used = await readWhenReady(() => sheet.getUsedRange());
  const height = Math.max(args.rows.length + 1, (used?.row ?? 0) + (used?.rowCount ?? 0));
  const width = Math.max(args.headers.length, (used?.column ?? 0) + (used?.columnCount ?? 0));
  if (height * width > maxManagedCells) throw new Error("The managed worksheet is too large to replace safely.");
  const grew = height > sheet.rowCount || width > sheet.columnCount;
  await grow(sheet, height, width, markMutation);
  const target = bounds(0, 0, height, width);
  const previous = await readText(sheet, target);
  const oldKeyIndex = previous[0].indexOf(args.key_column);
  const keyIndex = args.headers.indexOf(args.key_column);
  const preserved = new Map();
  const preserveColumns = (args.preserve_columns ?? []).map(header => ({
    from: previous[0].indexOf(header), to: args.headers.indexOf(header),
  })).filter(item => item.from >= 0);
  if (oldKeyIndex >= 0 && keyIndex >= 0 && preserveColumns.length) {
    for (const row of previous.slice(1)) {
      const key = row[oldKeyIndex].trim();
      if (!key) continue;
      if (preserved.has(key)) throw new Error("The managed worksheet has duplicate keys.");
      preserved.set(key, row);
    }
  }
  const values = Array.from({ length: height }, (_, row) => {
    const source = row === 0 ? args.headers : args.rows[row - 1] ?? [];
    const next = Array.from({ length: width }, (_, column) => source[column] ?? "");
    const saved = row > 0 && keyIndex >= 0 ? preserved.get(next[keyIndex].trim()) : undefined;
    if (saved) for (const { from, to } of preserveColumns) next[to] = saved[from];
    return next;
  });
  const changed = await writeText(sheet, target, values, previous, markMutation);
  if (created || changed) await sheet.setColumnsWidth(args.headers.map((header, column) => ({
    column, width: Math.min(320, Math.max(96, header.length * 12)),
  })));
  return editResult(sheet, created || grew || changed, { rows: args.rows.length });
}

/** Execute one validated and approved workbook tool on the already-bound document. */
export async function executeWorkbookTool(api, { tool, args }, hooks = {}) {
  const { workbook } = api;
  const markMutation = hooks.markMutation ?? (() => {});
  if (tool === "workbook.snapshot") return snapshot(workbook, args);
  if (tool === "workbook.read_selection") return readSelection(workbook.getActiveWorksheet());
  if (tool === "workbook.save") {
    if (!hooks.save || await hooks.save() !== true) throw new Error("The workbook save was not confirmed.");
    return { saved: true };
  }
  if (tool === "workbook.write_managed_sheet") return writeManagedSheet(workbook, args, markMutation);

  const sheet = worksheet(workbook, args.sheet_id ?? args.batch?.sheetId, args.sheet_name ?? args.batch?.sheetName);
  if (tool === "workbook.review_write") {
    return reviewWrite(sheet, args);
  }
  activate(workbook, sheet);
  switch (tool) {
    case "workbook.write_cells": return writeCells(sheet, args, markMutation);
    case "workbook.format_cells": return formatCells(sheet, args, markMutation);
    case "workbook.stage_media": return insertImage(workbook, sheet, args, args.row, args.column, args.status_column ?? -1, hooks, markMutation);
    case "workbook.add_chart": return addChart(sheet, args, markMutation);
    case "workbook.catalog_cleanup.apply": return applyCleanup(sheet, args.batch, markMutation);
    case "workbook.insert_image":
      return insertImage(workbook, sheet, args, args.row_index, args.batch.outputColumn, args.batch.statusColumn ?? -1, hooks, markMutation);
    case "workbook.set_status": {
      const changed = await writeStatus(sheet, args.row_index, args.batch.statusColumn, args.status, markMutation);
      return editResult(sheet, changed, { updated: true, status: args.status });
    }
    default: throw new Error("Unsupported workbook tool.");
  }
}
