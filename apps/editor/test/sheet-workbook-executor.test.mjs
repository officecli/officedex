import assert from "node:assert/strict";
import test from "node:test";
import { executeWorkbookTool } from "../sheet-workbook-executor.mjs";

function createWorkbook() {
  const sheets = [];
  let active;
  function addWorksheet(name, { visible = true, height = 4, width = 4 } = {}) {
    const id = `sheet-${sheets.length + 1}`;
    const cells = new Map();
    const writes = [];
    const images = [];
    const read = (r, c) => cells.get(`${r}:${c}`) ?? { value: null, text: "" };
    const seed = (r, c, patch) => cells.set(`${r}:${c}`, { ...read(r, c), ...patch });
    const sheet = {
      id, name, visible, rowCount: height, columnCount: width, seed, read, writes, images,
      getCell(row, column) {
        return {
          getCellText: () => read(row, column).text,
          insertImage(file) {
            assert.equal(active.id, id);
            assert.deepEqual(sheet.selectedCell, { row, column });
            images.push({ row, column, file });
          },
        };
      },
      getRange({ row, column, rowCount, columnCount, type }) {
        assert.equal(type, "cells");
        return {
          getData: () => Array.from({ length: rowCount }, (_, r) => Array.from(
            { length: columnCount }, (_, c) => structuredClone(read(row + r, column + c)),
          )),
          setData(matrix) {
            writes.push(matrix);
            matrix.forEach((line, r) => line.forEach((cell, c) => {
              assert.ok(Object.keys(cell).length, "Kit clears content on an empty cell patch");
              if (Object.hasOwn(cell, "text")) {
                seed(row + r, column + c, { ...cell, formula: null,
                  value: cell.text ? { type: "primitive", value: cell.text } : null });
              } else if (Object.hasOwn(cell, "value")) {
                seed(row + r, column + c, { ...cell, text: String(cell.value ?? ""), formula: null,
                  value: cell.value == null ? null : { type: "primitive", value: cell.value } });
              } else seed(row + r, column + c, cell);
            }));
          },
        };
      },
      getUsedRange() {
        const coords = Array.from(cells.keys(), key => key.split(":").map(Number));
        return coords.length ? { row: 0, column: 0, rowCount: Math.max(...coords.map(([r]) => r)) + 1,
          columnCount: Math.max(...coords.map(([, c]) => c)) + 1 } : null;
      },
      getSelections() { return sheet.selection ? [{ getRange: () => sheet.selection }] : []; },
      addRows(index, count, direction) {
        assert.equal(index, sheet.rowCount - 1);
        assert.equal(direction, "down");
        sheet.rowCount += count;
      },
      addColumns(index, count, direction) {
        assert.equal(index, sheet.columnCount - 1);
        assert.equal(direction, "right");
        sheet.columnCount += count;
      },
      setActiveCell(cell) { sheet.selectedCell = cell; },
      setColumnsWidth(widths) { sheet.widths = widths; },
      charts: { async addFromSelection(params) {
        assert.equal(active.id, id);
        sheet.chart = params;
        return { chartId: "chart-1", chartType: params.recommendation.chartType };
      } },
    };
    sheets.push(sheet);
    active ??= sheet;
    return sheet;
  }
  const api = { workbook: {
    addWorksheet,
    getActiveWorksheet: () => active,
    getWorksheetById: id => sheets.find(sheet => sheet.id === id) ?? null,
    getWorksheets: () => sheets.slice(),
    setActiveWorksheet(id) { active = sheets.find(sheet => sheet.id === id); },
  } };
  return { api, addWorksheet, call: (tool, args, hooks) => executeWorkbookTool(api, { tool: `workbook.${tool}`, args }, hooks) };
}

test("workbook snapshots read individual display values and restore the active worksheet", async () => {
  const { api, addWorksheet, call } = createWorkbook();
  const first = addWorksheet("Home");
  const second = addWorksheet("Data");
  addWorksheet("Hidden", { visible: false });
  second.seed(0, 0, { text: "a\tb\nc" });
  const getRange = second.getRange;
  let hydrated = false;
  second.getRange = target => {
    const range = getRange(target);
    if (hydrated) return range;
    hydrated = true;
    return { ...range, getData: () => [[{ text: "" }]] };
  };
  const all = await call("snapshot", { max_rows: 1, max_columns: 2 });
  assert.deepEqual(all.sheets.map(sheet => [sheet.name, sheet.rows[0], sheet.truncated]), [
    ["Home", ["", ""], true], ["Data", ["a\tb\nc", ""], true],
  ]);
  assert.equal(all.activeSheetId, first.id);
  assert.equal(api.workbook.getActiveWorksheet().id, first.id);
  assert.deepEqual((await call("snapshot", { sheet_id: second.id })).sheets.map(sheet => sheet.id), [second.id]);
  await assert.rejects(call("snapshot", { sheet_id: "missing" }), /no longer available/);
  first.selection = { type: "rows", row: 1, rowCount: 1 };
  first.seed(1, 3, { text: "end" });
  assert.deepEqual((await call("read_selection", {})).values, [["", "", "", "end"]]);
});

test("writes go to the approved worksheet and extend its grid without touching the current sheet", async () => {
  const { addWorksheet, call } = createWorkbook();
  const control = addWorksheet("Control");
  const target = addWorksheet("Data");
  const args = { sheet_name: "Data", start_row: 4, start_column: 4, values: [[0, false]] };
  const first = await call("write_cells", args);
  assert.equal(first.sheetId, target.id);
  assert.equal(target.rowCount, 5);
  assert.equal(target.columnCount, 6);
  assert.deepEqual([target.read(4, 4).text, target.read(4, 5).text], ["0", "false"]);
  assert.deepEqual(target.writes[0], [[{ value: 0 }, { value: false }]]);
  assert.equal((await call("write_cells", args)).noChanges, true);
  target.seed(1, 2, { text: "2", formula: "=1+1" });
  await call("write_cells", { ...args, start_row: 1, start_column: 1, values: [["new", "2", "also new"]] });
  assert.equal(target.read(1, 2).formula, "=1+1");
  await assert.rejects(call("write_cells", { ...args, sheet_id: "stale" }), /no longer available/);
  assert.deepEqual(control.writes, []);
});

test("writing typed values repairs numeric text, preserves number formats and keeps identifiers literal", async () => {
  const { addWorksheet, call } = createWorkbook();
  const sheet = addWorksheet("Sales");
  sheet.seed(0, 0, { text: "20", value: { type: "primitive", value: "20" }, formatCategory: "text" });
  sheet.seed(0, 1, { text: "10%", value: { type: "primitive", value: 0.1 }, formatCategory: "percent", precision: 2 });
  await call("write_cells", { sheet_id: sheet.id, start_row: 0, start_column: 0, values: [[20, 0.2, "00020"]] });
  assert.equal(sheet.read(0, 0).value.value, 20);
  assert.equal(sheet.read(0, 1).formatCategory, "percent");
  assert.equal(sheet.read(0, 1).precision, 2);
  assert.equal(sheet.read(0, 2).value.value, "00020");
});

test("reviewed writes skip only conflicting cells; replacing a formula requires explicit intent", async () => {
  const { addWorksheet, call } = createWorkbook();
  const sheet = addWorksheet("Sales");
  const args = { sheet_id: sheet.id, start_row: 0, start_column: 0, values: [[20, 30]], review_id: "approval" };
  assert.equal((await call("review_write", args)).target, "Sales!A1:B1");
  sheet.seed(0, 0, { text: "18", value: { type: "primitive", value: 18 } });
  assert.deepEqual((await call("write_cells", args)).skippedConflicts, ["A1"]);
  assert.equal(sheet.read(0, 0).value.value, 18);
  assert.equal(sheet.read(0, 1).value.value, 30);
  await assert.rejects(call("write_cells", args), /expired/);
  sheet.seed(0, 1, { formula: "=A1*2" });
  const next = { sheet_id: sheet.id, start_row: 0, start_column: 1, values: [[36]] };
  await assert.rejects(call("write_cells", next), /replace a formula/);
  assert.equal((await call("write_cells", { ...next, replace_formulas: true })).written, 1);
});

test("bulk conversions default to ordinary cells and preserve identifiers and formulas", async () => {
  const { addWorksheet, call } = createWorkbook();
  const sheet = addWorksheet("Sales");
  sheet.seed(0, 0, { text: "0012", value: { type: "primitive", value: "0012" } });
  sheet.seed(0, 1, { text: "12", formula: "=6*2" });
  const args = { sheet_id: sheet.id, start_row: 0, start_column: 0, values: [[12, 12, 12]] };
  const review = await call("review_write", { ...args, review_id: "bulk" });
  assert.equal(review.identifiers, 1);
  assert.equal(review.formulas, 1);
  const result = await call("write_cells", { ...args, review_id: "bulk" });
  assert.equal(result.written, 1);
  assert.deepEqual(result.skippedProtected, ["A1", "B1"]);
  assert.equal(sheet.read(0, 0).value.value, "0012");
  assert.equal(sheet.read(0, 1).formula, "=6*2");
});

test("multi-range formatting clips to existing cells and retains formulas, typed values, and other styles", async () => {
  const { addWorksheet, call } = createWorkbook();
  const target = addWorksheet("Data");
  target.seed(0, 0, { formula: "=B1+1", color: "#123456", value: { type: "primitive", value: 7 } });
  target.seed(0, 1, { value: { type: "primitive", value: false }, italic: true });
  const args = {
    sheet_id: target.id,
    ranges: [{ start_row: 0, start_column: 0, row_count: 1, column_count: 2 },
      { start_row: 3, start_column: 3, row_count: 4, column_count: 4 }],
    style: { bold: true, border_bottom: { color: "#ff0000", line_style: "dashed" } },
  };
  assert.equal((await call("format_cells", args)).formatted, 3);
  assert.deepEqual(target.writes[0], [[
    { formula: "=B1+1", color: "#123456", bold: true, borderBottom: ["#ff0000", 3] },
    { value: false, italic: true, bold: true, borderBottom: ["#ff0000", 3] },
  ]]);
  assert.equal(target.rowCount, 4);
  assert.equal((await call("format_cells", args)).noChanges, true);
});

test("formatting preserves error formulas and skips bare error values without aborting the batch", async () => {
  const { addWorksheet, call } = createWorkbook();
  const sheet = addWorksheet("Data");
  const error = { type: "calcError", value: { error: "#DIV/0!" } };
  sheet.seed(0, 0, { formula: "=1/0", text: "#DIV/0!", value: error, italic: true });
  sheet.seed(0, 1, { formula: null, text: "#DIV/0!", value: error, color: "#123456" });
  sheet.seed(0, 2, { text: "31", value: { type: "primitive", value: 31 } });
  const args = {
    sheet_id: sheet.id, range: { start_row: 0, start_column: 0, row_count: 1, column_count: 3 },
    style: { background: "#00ff00" },
  };

  const result = await call("format_cells", args);
  assert.equal(result.noChanges, false);
  assert.equal(result.formatted, 2);
  assert.equal(result.skippedCalcErrors, 1);
  assert.deepEqual(sheet.writes, [
    [[{ formula: "=1/0", italic: true, background: "#00ff00" }]],
    [[{ value: 31, background: "#00ff00" }]],
  ]);
  assert.deepEqual(sheet.read(0, 0), { formula: "=1/0", text: "#DIV/0!", value: error, italic: true, background: "#00ff00" });
  assert.deepEqual(sheet.read(0, 1), { formula: null, text: "#DIV/0!", value: error, color: "#123456" });
  assert.deepEqual(sheet.read(0, 2).value, { type: "primitive", value: 31 });

  const skipped = await call("format_cells", { ...args, range: { ...args.range, start_column: 1, column_count: 1 } });
  assert.deepEqual(skipped, { noChanges: true, sheetId: sheet.id, sheetName: sheet.name, formatted: 0, skippedCalcErrors: 1 });
  assert.equal(sheet.writes.length, 2);
});

test("chart creation forwards the named sheet, requested chart type, and series options", async () => {
  const { addWorksheet, call } = createWorkbook();
  const other = addWorksheet("Other");
  const report = addWorksheet("Report");
  const result = await call("add_chart", { sheet_id: report.id, chart_type: "line", width: 500, height: 300,
    first_as: "seriesLabel", orientation: "vertical", legend_visible: false,
    range: { start_row: 1, start_column: 1, row_count: 2, column_count: 2 },
  });
  assert.equal(result.chartType, "line");
  assert.equal(other.chart, undefined);
  assert.deepEqual(report.chart, {
    range: { type: "cells", row: 1, column: 1, rowCount: 2, columnCount: 2 },
    chart: { legendVisible: false, position: { width: 500, height: 300 } },
    series: { orientation: "vertical", trimPaddings: true, firstAs: "seriesLabel" },
    recommendation: { mode: "external", chartType: "line" },
  });
});

test("granted image insertion checks the target again and only writes status after confirmation", async () => {
  const { api, addWorksheet, call } = createWorkbook();
  const other = addWorksheet("Other");
  const target = addWorksheet("Products");
  const args = { sheet_id: target.id, row: 1, column: 2, status_column: 3, file_id: "granted-photo" };
  const resolveImage = id => {
    assert.equal(id, "granted-photo");
    api.workbook.setActiveWorksheet(other.id);
    return { mime: "image/png", dataBase64: "image" };
  };
  await assert.rejects(call("stage_media", args, { resolveImage, insertImage: () => {} }), /did not confirm/);
  assert.equal(target.read(1, 3).text, "");
  const result = await call("stage_media", args, { resolveImage, async insertImage(source, insert) {
    assert.equal(target.read(1, 3).text, "");
    insert({ name: source.dataBase64 });
    return "image/verified.png";
  } });
  assert.equal(result.reference, "image/verified.png");
  assert.equal(target.read(1, 3).text, "\u5df2\u5b8c\u6210");
  assert.equal(other.images.length, 0);
  const batch = { sheetId: target.id, outputColumn: 1, statusColumn: 3 };
  await call("insert_image", { batch, row_index: 2, mime: "image/png", data_base64: "inline" }, {
    insertImage(source, insert) { insert(source); return "image/inline.png"; },
  });
  assert.equal((await call("set_status", { batch, row_index: 2, status: "Reviewed" })).updated, true);
  assert.equal(target.read(2, 3).text, "Reviewed");
  await assert.rejects(call("save", {}, { save: () => false }), /not confirmed/);
  assert.deepEqual(await call("save", {}, { save: async () => true }), { saved: true });
});

test("catalog writeback touches only approved result columns and managed sheets preserve notes by key", async () => {
  const { api, addWorksheet, call } = createWorkbook();
  const catalog = addWorksheet("Catalog");
  catalog.seed(1, 0, { text: "Original item" });
  const batch = {
    sheetId: catalog.id, headerRowIndex: 0, existingColumnCount: 2,
    resultColumns: { status: 2, issues: 3, cleanup: 4, handle: 5, sku: 6, title: 7, price: 8 },
    rows: [{
      rowIndex: 1, status: "ready", findings: [{ severity: "warn", message: "Missing image" }],
      cleanupActions: [{ safety: "safe", message: "Trim title", before: " X ", after: "X" }],
      values: { handle: "x", sku: "001", title: "X", price: "20.00" },
    }],
  };
  assert.equal((await call("catalog_cleanup.apply", { batch })).applied, true);
  assert.equal(catalog.read(1, 0).text, "Original item");
  assert.equal(catalog.read(1, 3).text, "[WARN] Missing image");
  assert.equal(catalog.read(1, 6).text, "001");
  assert.equal(catalog.read(1, 8).text, "20.00");
  assert.equal((await call("catalog_cleanup.apply", { batch })).noChanges, true);
  const args = { sheet_name: "Jira", key_column: "Key", headers: ["Title", "Key", "Notes"],
    preserve_columns: ["Notes"], rows: [["One", "1", ""]] };
  assert.equal((await call("write_managed_sheet", args)).noChanges, false);
  const jira = api.workbook.getWorksheets().find(sheet => sheet.name === "Jira");
  jira.seed(1, 2, { text: "User note" });
  jira.seed(2, 1, { text: "old row" });
  const next = { ...args, headers: ["Key", "Notes", "Title"], rows: [["1", "incoming", "Updated"]] };
  assert.equal((await call("write_managed_sheet", next)).noChanges, false);
  assert.deepEqual([jira.read(1, 0).text, jira.read(1, 1).text, jira.read(1, 2).text], ["1", "User note", "Updated"]);
  assert.equal(jira.read(2, 1).text, "");
  assert.equal((await call("write_managed_sheet", next)).noChanges, true);
});
