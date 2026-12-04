import { describe, expect, it } from "vitest";
import { isEditorClientToolName, isReadOnlyEditorTool, parseEditorClientTool, type EditorClientToolName } from "./editor-bridge";

describe("editor client tool contract", () => {
  const cases: Record<EditorClientToolName, unknown> = {
    "word.readSelection": {},
    "word.replaceSelection": { text: "", expectedText: "old" },
    "word.replaceExact": { find: "old", text: "new" },
    "presentation.addTextBox": { slide: 0, text: "title" },
    "presentation.runScript": { operations: [{ op: "addTextBox", slide: 0, text: "title" }] },
    "presentation.inspect": { slideId: "slide-7", shapeId: "shape-3" },
    "presentation.snapshot": {},
    "presentation.undo": {},
    "sheet.readSelection": {},
    "sheet.snapshot": { range: { row: 0, column: 0, rowCount: 1, columnCount: 1 } },
    "sheet.setData": { row: 0, column: 0, data: [[{ formula: "=A2+1", bold: true, borderTop: ["#123456", 1] }]] },
    "sheet.addWorksheet": { name: "Quarter 1" },
    "sheet.renameWorksheet": { name: "Quarter 2" },
    "sheet.editRows": { action: "insert", index: 1, count: 2 },
    "sheet.editColumns": { action: "delete", index: 0, count: 1 },
    "sheet.setColumnsWidth": { columns: [{ column: 1, width: 160 }] },
    "sheet.setFrozenRowCount": { count: 0 },
    "sheet.addChart": { title: "Sales", legendVisible: false },
    "sheet.insertImage": { row: 0, column: 0, mime: "image/png", dataBase64: "iVBORw0KGgoAAAAN" },
    "workbook.snapshot": { sheet_id: "sales" },
    "workbook.read_selection": {},
    "workbook.write_cells": { sheet_id: "sales", start_row: 0, start_column: 0, values: [["Sales"]] },
    "workbook.format_cells": { sheet_id: "sales", range: { start_row: 0, start_column: 0, row_count: 1, column_count: 1 },
      style: { bold: true } },
    "workbook.stage_media": { sheet_id: "sales", row: 0, column: 0, file_id: "image-1" },
    "workbook.add_chart": { sheet_id: "sales", range: { start_row: 0, start_column: 0, row_count: 2, column_count: 2 },
      chart_type: "line" },
    "workbook.save": {},
    "workbook.catalog_cleanup.apply": { batch: { sheetId: "sales", headerRowIndex: 0, existingColumnCount: 2, rows: [],
      resultColumns: { status: 2, issues: 3, cleanup: 4, handle: 5, sku: 6, title: 7, price: 8 } } },
    "workbook.insert_image": { batch: { sheetId: "sales", outputColumn: 2 }, row_index: 1, file_id: "image-1" },
    "workbook.set_status": { batch: { sheetId: "sales", statusColumn: 3 }, row_index: 1, status: "Done" },
    "workbook.write_managed_sheet": { sheet_name: "Sales", headers: ["Product"], rows: [["Pencils"]] },
  };

  it("validates every allowed tool and classifies reads explicitly", () => {
    const names = Object.keys(cases) as EditorClientToolName[];
    expect(names.every(isEditorClientToolName)).toBe(true);
    expect(["constructor", "sheet.eval", "", undefined, 1].some(isEditorClientToolName)).toBe(false);
    for (const tool of names) expect(parseEditorClientTool(tool, cases[tool])).toEqual({ tool, args: cases[tool] });
    expect(names.filter(isReadOnlyEditorTool)).toEqual([
      "word.readSelection", "presentation.inspect", "presentation.snapshot", "sheet.readSelection", "sheet.snapshot",
      "workbook.snapshot", "workbook.read_selection",
    ]);
  });

  it("rejects unexpected fields, invalid matrix shapes, and unbounded targets", () => {
    const malformed: [unknown, unknown][] = [
      ["constructor", {}],
      ["sheet.eval", {}],
      ["word.readSelection", { text: "unexpected" }],
      ["word.replaceExact", { find: "", text: "x" }],
      ["word.replaceExact", { find: "x", text: [] }],
      ["presentation.runScript", { script: "return 1" }],
      ["presentation.runScript", { operations: [{ op: "constructor", slide: 0, text: "x" }] }],
      ["presentation.runScript", { operations: [{ op: "addTextBox", slide: 0, text: "x", program: "x" }] }],
      ["presentation.runScript", { operations: [{ op: "replaceShapeText", slideId: "1", shapeId: "2", text: "x" }] }],
      ["presentation.inspect", { shapeId: "shape-1" }],
      ["presentation.inspect", { slideId: "slide-1", slideOffset: 4 }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ value: 1 }], []] }],
      ["sheet.setData", { row: 0, column: 16_383, data: [[{}, {}]] }],
      ["sheet.setData", { row: 0, column: 0, data: [new Array(1)] }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ value: Infinity }]] }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ color: "url(https://example.com)" }]] }],
      ["sheet.setData", { row: 0, column: 0, data: [[JSON.parse('{"__proto__":{}}')]] }],
      ["sheet.snapshot", { range: { row: 0, column: 0, rowCount: 100, columnCount: 101 } }],
      ["sheet.renameWorksheet", { name: "a/b" }],
      ["sheet.editRows", { action: "delete", index: 1_048_575, count: 2 }],
      ["sheet.setColumnsWidth", { columns: [{ column: 0, width: 100 }, { column: 0, width: 200 }] }],
      ["sheet.insertImage", { ...cases["sheet.insertImage"] as object, filePath: "/tmp/example.png" }],
      ["sheet.insertImage", { row: 0, column: 0, mime: "image/svg+xml", dataBase64: "iVBORw0KGgoAAAAN" }],
      ["sheet.insertImage", { row: 0, column: 0, mime: "image/png", dataBase64: "https://example.com/x" }],
    ];
    for (const [tool, args] of malformed) expect(parseEditorClientTool(tool, args), String(tool)).toBeUndefined();
  });

  it("accepts stable IDs, exact before text, and empty replacement for PowerPoint", () => {
    const args = { operations: [{ op: "replaceShapeText", slideId: "slide-2", shapeId: "4",
      expectedText: "  Original title  ", text: "" }] };
    expect(parseEditorClientTool("presentation.runScript", args)).toEqual({ tool: "presentation.runScript", args });
  });

  it("does not read accessors or inherited arguments", () => {
    const args = { get text() { throw new Error("unexpected getter"); } };
    expect(parseEditorClientTool("word.replaceSelection", args)).toBeUndefined();
    expect(parseEditorClientTool("word.replaceSelection", Object.create({ text: "x" }))).toBeUndefined();
  });
});
