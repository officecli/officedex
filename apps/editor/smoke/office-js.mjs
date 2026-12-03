// Evaluated in the editor frame against a disposable editable document.
export async function verifyOfficeJs(editor) {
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
      const body = await word.run(async context => {
        context.document.getSelection().insertText(marker, "Replace");
        await context.sync();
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
  await api.getJsApi().PowerPoint.run(async context => {
    context.presentation.slides.getItemAt(0).shapes.addTextBox(marker, { left: 10, top: 10, width: 150, height: 30 });
    await context.sync();
  });
  const edited = await api.exportSnapshot();
  if (snapshot.includes(marker) || !edited.includes(marker)) throw new Error("PowerPoint snapshot lacks scripted edit");
  await api.editorInternals().undo();
  const restored = await api.exportSnapshot();
  if (restored.includes(marker)) throw new Error("Undo did not remove PowerPoint text box");
  return { suite: editor.suite, editVisible: true, undoRemovedTextBox: true };
}

export async function verifySheet(editor) {
  const sheet = editor.api.sheet.activeSheet;
  const bounds = { type: "cells", row: 2, column: 2, rowCount: 2, columnCount: 2 };
  const range = sheet.getRange(bounds);
  const notifications = [];
  const release = sheet.addRangeListener(event => notifications.push(event));
  try {
    range.setData([[{ value: "Metric" }, { value: "Count" }], [{ value: "Cases" }, { value: 12 }]]);
    if (range.getData()[1][1].value?.value !== 12) throw new Error("Sheet data did not update");
    range.select();
    const deadline = performance.now() + 3000;
    while (!notifications.some(event => event.ranges?.some(r => r.row === 2 && r.column === 2 &&
      r.rowCount === 2 && r.columnCount === 2)) && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!notifications.some(event => event.ranges?.some(r => r.row === 2 && r.column === 2 &&
      r.rowCount === 2 && r.columnCount === 2))) throw new Error("Sheet range event missing");
    const chart = await sheet.charts.addFromSelection({ chart: { title: "OfficeDex QA" } });
    if (!chart?.chartId) throw new Error("No chart from the selected data");
    return { chartId: chart.chartId, chartType: chart.chartType, value: 12 };
  } finally { release(); }
}
