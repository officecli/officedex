import { describe, expect, it } from "vitest";
import { parseWorkbookTool, workbookToolAccess, workbookToolDefinitions } from "./sheet-workbook-tools";

const range = { start_row: 0, start_column: 1, row_count: 3, column_count: 2 };
const target = { sheet_id: "sheet-data" };
const media = { ...target, row: 1, column: 2, status_column: 3, file_id: "file_123" };
const managed = { sheet_name: "Jira Issues", headers: ["Issue Key", "Notes"], rows: [["A-1"]], key_column: "Issue Key", preserve_columns: ["Notes"] };
const definitions = {
  "workbook.snapshot": { max_rows: 7 },
  "workbook.read_selection": {},
  "workbook.write_cells": { ...target, start_row: 1, start_column: 2, values: [["x", null], [2, false]] },
  "workbook.format_cells": { ...target, ranges: [range, { ...range, start_column: 3 }], style: { bold: false, border: { line_style: "thin" } } },
  "workbook.stage_media": media,
  "workbook.add_chart": { sheet_name: "O'Brien", range, chart_type: "line", first_as: "categoryLabel", width: 400 },
  "workbook.save": {},
  "workbook.catalog_cleanup.apply": { batch: {
    sheetId: "catalog", headerRowIndex: 0, existingColumnCount: 2, rows: [],
    resultColumns: { status: 2, issues: 3, cleanup: 4, handle: 5, sku: 6, title: 7, price: 8 },
  } },
  "workbook.insert_image": {
    batch: { sheetId: "sheet-data", outputColumn: 2, statusColumn: 3 },
    row_index: 1, data_base64: "iVBORw0KGgoAAAAB", mime: "image/png",
  },
  "workbook.set_status": { batch: { sheetId: "sheet-data", statusColumn: 3 }, row_index: 1, status: "Done" },
  "workbook.write_managed_sheet": managed,
};

describe("legacy workbook tool contract", () => {
  it("publishes and parses all 11 canonical operations with unique model names", () => {
    expect(workbookToolDefinitions.map(entry => entry.tool).sort()).toEqual(Object.keys(definitions).sort());
    expect(new Set(workbookToolDefinitions.map(entry => entry.definition.name)).size).toBe(11);
    for (const [tool, args] of Object.entries(definitions)) {
      expect(parseWorkbookTool(tool, args)).toEqual({ tool, args });
      expect(parseWorkbookTool(tool, { ...args, surprise: true })).toBeUndefined();
    }
    expect(workbookToolAccess("workbook.save")).toBe("save");
    expect(workbookToolAccess("workbook.snapshot")).toBe("read");
    expect(workbookToolAccess("workbook.stage_media")).toBe("edit");
    expect(workbookToolAccess("constructor")).toBeUndefined();
  });

  it("requires a precise worksheet target and checks rectangular write limits", () => {
    const args = definitions["workbook.write_cells"];
    expect(parseWorkbookTool("workbook.write_cells", { ...args, sheet_id: undefined })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_cells", { ...args, sheet_name: "Data" })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_cells", { ...args, start_column: 16_383 })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_cells", { ...args, values: [[0], [1, 2]] })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_cells", { ...args, values: [[NaN]] })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_cells", { ...args, values: [Array(2)] })).toBeUndefined();
  });

  it("accepts only granted IDs or one bounded inline image and keeps status off the image cell", () => {
    for (const args of [
      { ...media, file_id: "../secret" },
      { ...media, status_column: 2 },
      { ...media, file_path: "/ungranted/photo.png" },
      { ...media, data_base64: "iVBORw0KGgoAAAAB", mime: "image/png" },
      { ...media, file_id: "file_123\n" },
    ]) expect(parseWorkbookTool("workbook.stage_media", args)).toBeUndefined();
    const inline = { ...definitions["workbook.insert_image"], data_base64: "iVBORw0KGgoAAAA" };
    expect(parseWorkbookTool("workbook.insert_image", inline)).toBeUndefined();
  });

  it("checks formatting and managed-sheet invariants before approval", () => {
    const format = definitions["workbook.format_cells"];
    expect(parseWorkbookTool("workbook.format_cells", { ...format, range })).toBeUndefined();
    expect(parseWorkbookTool("workbook.format_cells", { ...format, style: { text: "mutate content" } })).toBeUndefined();
    expect(parseWorkbookTool("workbook.format_cells", { ...format, style: {} })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_managed_sheet", { ...managed, preserve_columns: ["Issue Key"] })).toBeUndefined();
    expect(parseWorkbookTool("workbook.write_managed_sheet", { ...managed, headers: ["Issue Key", "Issue Key"] })).toBeUndefined();
    const cleanup = definitions["workbook.catalog_cleanup.apply"].batch;
    expect(parseWorkbookTool("workbook.catalog_cleanup.apply", {
      batch: { ...cleanup, resultColumns: { ...cleanup.resultColumns, status: 0 } },
    })).toBeUndefined();
  });
});
