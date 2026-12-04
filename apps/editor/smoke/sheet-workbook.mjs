export async function verifyWorkbookTools(editor) {
  const { EditorAgentBridge } = await import("/bridge.mjs");
  const bridge = new EditorAgentBridge(editor, async () => {}, error => { throw error; }, false,
    async ({ mime, dataBase64 }, insert) => {
      const previous = window.storedImage;
      const index = window.changes.length;
      const bytes = Uint8Array.from(atob(dataBase64), char => char.charCodeAt(0));
      insert(new File([bytes], "workbook-probe.png", { type: mime }));
      const deadline = performance.now() + 5_000;
      while (performance.now() < deadline) {
        const reference = window.storedImage;
        if (reference && reference !== previous &&
            window.changes.slice(index).some(change => change.body.includes(reference.split("/").at(-1)))) return reference;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Workbook image insertion emitted no confirmed change");
    });
  const execute = (tool, args) => bridge.execute({ method: "agent.exec", tool: `workbook.${tool}`, args });
  const workbook = editor.api.sheet.workbook;
  const control = workbook.getActiveWorksheet();
  const managed = { sheet_name: "Workbook parity", headers: ["Key", "Count", "Notes"],
    key_column: "Key", preserve_columns: ["Notes"], rows: [["K1", "12", "Local note"], ["K2", "18", "Old note"]] };
  await execute("write_managed_sheet", managed);
  const sheet = workbook.getActiveWorksheet();
  const cell = (row, column) => sheet.getRange({ type: "cells", row, column, rowCount: 1, columnCount: 1 });
  await cell(0, 3).setData([[{ text: "seed", italic: true, background: "#00ff00" }]]);
  await sheet.getCell(0, 3).setCellFormula("=B2+1");
  const snapshot = await execute("snapshot", { max_rows: 3, max_columns: 4 });
  if (snapshot.sheets.find(item => item.id === sheet.id)?.rows?.[1]?.[2] !== "Local note") throw new Error("Workbook snapshot lost worksheet data");
  if (workbook.getActiveWorksheet().id !== sheet.id) throw new Error("Workbook snapshot did not restore the original view");

  workbook.setActiveWorksheet(control.id);
  const target = { sheet_id: sheet.id };
  await execute("format_cells", { ...target, ranges: [
    { start_row: 0, start_column: 3, row_count: 1, column_count: 1 },
    { start_row: 1, start_column: 1, row_count: 1, column_count: 1 },
  ], style: { bold: true, align: "right" } });
  const formula = cell(0, 3).getData()[0][0];
  if (!String(formula.formula).includes("B2+1") || formula.background !== "#00ff00" || formula.align !== "right") {
    throw new Error(`Workbook formatting lost an existing formula or style: ${JSON.stringify(formula)}`);
  }
  const chart = await execute("add_chart", { ...target, range: { start_row: 0, start_column: 0, row_count: 3, column_count: 2 },
    chart_type: "line", title: "Workbook parity", width: 400, height: 240, first_as: "categoryLabel", orientation: "vertical" });
  const canvas = document.createElement("canvas");
  canvas.width = 7;
  canvas.height = 5;
  const data_base64 = canvas.toDataURL("image/png").split(",")[1];
  const image = await execute("stage_media", { ...target, row: 3, column: 0, status_column: 1, mime: "image/png", data_base64 });
  if (sheet.getCell(3, 1).getCellText() !== "\u5df2\u5b8c\u6210") throw new Error("Workbook image completion status was not written");
  await sheet.getCell(2, 3).setCellFormula("=B2+2");
  const adjacent = sheet.getCell(2, 3).getCellText();
  const after = await execute("write_cells", { ...target, start_row: 2, start_column: 2, values: [["written", adjacent]] });
  if (after.noChanges || sheet.getCell(2, 2).getCellText() !== "written") throw new Error("Workbook write did not update the requested worksheet");
  if (!String(cell(2, 3).getData()[0][0].formula).includes("B2+2")) throw new Error("Workbook write cleared an unchanged adjacent formula");
  await execute("write_cells", { ...target, start_row: 4, start_column: 0, values: [[false, "001", "20.00"]] });
  workbook.setActiveWorksheet(control.id);
  return { worksheetId: sheet.id, formattedFormula: formula.formula, chartType: chart.chartType, image: image.reference };
}

export function verifyWorkbookExport(parts) {
  const parse = name => new DOMParser().parseFromString(parts[name], "application/xml");
  const strings = parts["xl/sharedStrings.xml"] ? Array.from(parse("xl/sharedStrings.xml").querySelectorAll("si"), item => item.textContent) : [];
  const sheetName = Object.keys(parts).find(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name) &&
    parse(name).querySelector('c[r="D1"] f')?.textContent.includes("B2+1"));
  if (!sheetName) throw new Error("Workbook export lost the formatted formula");
  const worksheet = parse(sheetName);
  const styles = parse("xl/styles.xml");
  const styleId = Number(worksheet.querySelector('c[r="D1"]').getAttribute("s"));
  const style = styles.querySelector("cellXfs").children[styleId];
  const font = styles.querySelector("fonts").children[Number(style.getAttribute("fontId"))];
  const fill = styles.querySelector("fills").children[Number(style.getAttribute("fillId"))];
  const display = address => {
    const cell = worksheet.querySelector(`c[r="${address}"]`);
    const value = cell?.querySelector("v")?.textContent ?? cell?.querySelector("is")?.textContent;
    return cell?.getAttribute("t") === "s" ? strings[Number(value)] : value;
  };
  const lineChart = Object.keys(parts).some(name => /^xl\/charts\/chart\d+\.xml$/.test(name) && parts[name].includes(":lineChart"));
  return { formula: worksheet.querySelector('c[r="D1"] f').textContent,
    bold: Boolean(font?.querySelector("b")), italic: Boolean(font?.querySelector("i")),
    alignment: style.querySelector("alignment")?.getAttribute("horizontal"),
    fill: fill.querySelector("fgColor")?.getAttribute("rgb")?.slice(-6).toUpperCase(),
    status: display("B4"), cell: display("C3"), lineChart, literalValues: ["A5", "B5", "C5"].map(display) };
}
