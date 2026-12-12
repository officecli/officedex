// Evaluated in the editor frame against a disposable editable document.
export async function verifyOfficeJs(editor) {
  const { EditorAgentBridge } = await import("/bridge.mjs");
  const bridge = new EditorAgentBridge(editor, async () => {}, error => { throw error; });
  const marker = "OfficeDex-P005-edit";
  if (editor.suite === "document") {
    const word = editor.api.writer.Word;
    let selectionEvents = 0;
    const stop = editor.on("selectionChange", () => { selectionEvents++; });
    try {
      const selected = await word.run(async context => {
        const inserted = context.document.getSelection().insertText("OfficeDex-P005-source", "Replace");
        inserted.select();
        await context.sync();
        const selection = context.document.getSelection();
        selection.load("text");
        await context.sync();
        return selection.text;
      });
      if (selected !== "OfficeDex-P005-source") throw new Error(`Unexpected Word selection: ${selected}`);
      const selection = await bridge.execute({ method: "agent.exec", tool: "word.readSelection", args: {} });
      if (selection.text !== selected) throw new Error("Bridge selection readback differs from Word");
      const result = await bridge.execute({ method: "agent.exec", tool: "word.replaceExact", args: { find: selected, text: marker } });
      if (result.noChanges) throw new Error("Word search did not find the exact source text");
      const body = await word.run(async context => {
        context.document.body.load("text");
        await context.sync();
        return context.document.body.text;
      });
      if (!body.includes(marker) || body.includes(selected)) throw new Error("Word selection replacement failed");
      const until = performance.now() + 3000;
      while (!selectionEvents && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
      if (!selectionEvents) throw new Error("No native Word selection event observed");
      return { suite: editor.suite, selectionEvents, replacement: marker };
    } finally { stop(); }
  }
  if (editor.suite !== "presentation") throw new Error(`Unexpected suite: ${editor.suite}`);
  const api = editor.api.presentation;
  const snapshot = await api.exportSnapshot();
  await bridge.execute({ method: "agent.exec", tool: "presentation.runScript",
    args: { operations: [{ op: "addTextBox", slide: 0, text: marker }] } });
  const edited = await bridge.execute({ method: "agent.exec", tool: "presentation.snapshot", args: {} });
  if (snapshot.includes(marker) || !edited.includes(marker)) throw new Error("PowerPoint snapshot lacks scripted edit");
  const undo = await bridge.execute({ method: "agent.exec", tool: "presentation.undo", args: {} });
  if (undo.noChanges) throw new Error("PowerPoint tool did not undo the scripted edit");
  const restored = await api.exportSnapshot();
  if (restored.includes(marker)) throw new Error("Undo did not remove PowerPoint text box");
  await bridge.execute({ method: "redo" });
  if (!(await api.exportSnapshot()).includes(marker)) throw new Error("Bridge redo did not restore text box");
  await bridge.execute({ method: "undo" });
  if ((await api.exportSnapshot()).includes(marker)) throw new Error("Bridge undo did not remove text box");
  return { suite: editor.suite, editVisible: true, undoRemovedTextBox: true };
}

export async function verifySheet(editor) {
  const { EditorAgentBridge } = await import("/bridge.mjs");
  const bridge = new EditorAgentBridge(editor, async () => {}, error => { throw error; });
  const exec = (tool, args = {}) => bridge.execute({ method: "agent.exec", tool: `sheet.${tool}`, args });
  const sheet = editor.api.sheet.activeSheet;
  const bounds = { type: "cells", row: 2, column: 2, rowCount: 2, columnCount: 2 };
  const range = sheet.getRange(bounds);
  const notifications = [];
  const release = sheet.addRangeListener(event => notifications.push(event));
  try {
    await exec("setData", { row: bounds.row, column: bounds.column,
      data: [[{ value: "Metric" }, { value: "Count" }], [{ value: "Cases" }, { value: 12 }]] });
    if (range.getData()[1][1].value?.value !== 12) throw new Error("Sheet data did not update");
    range.select();
    const deadline = performance.now() + 3000;
    while (!notifications.some(event => event.ranges?.some(r => r.row === 2 && r.column === 2 &&
      r.rowCount === 2 && r.columnCount === 2)) && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!notifications.some(event => event.ranges?.some(r => r.row === 2 && r.column === 2 &&
      r.rowCount === 2 && r.columnCount === 2))) throw new Error("Sheet range event missing");
    const selection = await exec("readSelection");
    if (!selection.hasSelection || !selection.summary.includes(range.address) ||
        selection.ranges[0].data[1][1].value?.value !== 12) throw new Error("Sheet selection readback failed");
    const initialZoom = editor.getZoom();
    await bridge.execute({ method: "setZoom", zoom: initialZoom === 125 ? 100 : 125 });
    if (editor.getZoom() === initialZoom) throw new Error("Bridge did not update worksheet zoom");
    await bridge.execute({ method: "setZoom", zoom: initialZoom });
    const chart = await exec("addChart", { title: "OfficeDex QA" });
    if (!chart?.chartId) throw new Error("No chart from the selected data");
    const workbook = editor.api.sheet.workbook;
    const originalId = sheet.id;
    await exec("addWorksheet", { name: "P109 Ops" });
    const added = workbook.getWorksheets().find(item => item.name === "P109 Ops");
    if (!added) throw new Error("Worksheet was not added");
    workbook.setActiveWorksheet(added.id);
    const scratch = workbook.getActiveWorksheet();
    const loadedBy = performance.now() + 5000;
    for (;;) {
      try { await exec("renameWorksheet", { name: "P109 Matrix" }); break; }
      catch (error) {
        if (!/加载中|loading/i.test(error.message) || performance.now() >= loadedBy) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    if (workbook.getWorksheetById(added.id).name !== "P109 Matrix") throw new Error("Sheet rename failed");
    const cell = (row, column) => scratch.getRange({ type: "cells", row, column, rowCount: 1, columnCount: 1 });
    await exec("setData", { row: 1, column: 1, data: [[{ value: 42 }]] });
    await exec("editRows", { action: "insert", index: 1, count: 1 });
    if (cell(2, 1).getValue()[0][0]?.value !== 42) throw new Error("Row insertion did not move B2");
    await exec("editRows", { action: "delete", index: 1, count: 1 });
    await exec("editColumns", { action: "insert", index: 1, count: 1 });
    if (cell(1, 2).getValue()[0][0]?.value !== 42) throw new Error("Column insertion did not move B2");
    await exec("editColumns", { action: "delete", index: 1, count: 1 });
    if (cell(1, 1).getValue()[0][0]?.value !== 42) throw new Error("Deletion did not restore B2");
    await exec("setData", { row: 1, column: 2, data: [[{ formula: "=B2+1" }]] });
    await exec("setData", { row: 0, column: 0, data: [[{ text: "Formatted", bold: true, background: "#00ff00" }]] });
    await editor.prepare();
    const formatted = cell(0, 0).getData()[0][0];
    const used = await exec("snapshot");
    const formula = scratch.getCell(1, 2).getCellData();
    if (formatted.background !== "#00ff00" || !used.range || !String(formula.formula).includes("B2+1")) {
      throw new Error(`Sheet readback differs: ${JSON.stringify({ formatted, formula, address: used.range?.address })}`);
    }
    await exec("setColumnsWidth", { columns: [{ column: 1, width: 184 }] });
    await exec("setFrozenRowCount", { count: 1 });
    workbook.setActiveWorksheet(originalId);
    return { chartId: chart.chartId, chartType: chart.chartType, value: 12, scratchSheet: scratch.name };
  } finally { release(); }
}
