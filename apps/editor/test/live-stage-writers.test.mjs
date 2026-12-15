import assert from "node:assert/strict";
import test from "node:test";

import { createSheetLiveStage } from "../sheet-live-stage.mjs";
import { createWordLiveStage, escapeHtml, formatInlineSafeHtml } from "../word-live-stage.mjs";

function makeFakeSheetApi() {
  const sheets = [];
  let activeId = null;
  let nextId = 1;
  function makeSheet(name) {
    const id = `ws-${nextId++}`;
    const writes = [];
    const widths = [];
    const charts = [];
    let frozenRows = 0;
    let activeCell = null;
    const sheet = {
      id,
      name,
      rowCount: 100,
      columnCount: 26,
      writes,
      widths,
      chartsAdded: charts,
      get frozenRows() { return frozenRows; },
      get activeCell() { return activeCell; },
      async rename(next) { sheet.name = next; },
      async addRows(_idx, count) { sheet.rowCount += count; },
      async addColumns(_idx, count) { sheet.columnCount += count; },
      getRange(target) {
        return {
          async setData(matrix) {
            writes.push({ target, matrix });
          },
        };
      },
      async setColumnsWidth(cols) { widths.push(...cols); },
      async setFrozenRowCount(count) { frozenRows = count; },
      setActiveCell(cell) { activeCell = cell; },
      charts: {
        async addFromSelection(spec) {
          charts.push(spec);
          return { chartId: `chart-${charts.length}`, chartType: spec.chart?.type ?? "column" };
        },
      },
    };
    sheets.push(sheet);
    if (!activeId) activeId = id;
    return sheet;
  }
  makeSheet("Sheet1");
  return {
    sheets,
    workbook: {
      getWorksheets: () => sheets,
      getWorksheetById: id => sheets.find(s => s.id === id),
      getActiveWorksheet: () => sheets.find(s => s.id === activeId) ?? sheets[0],
      setActiveWorksheet: id => { activeId = id; },
      async addWorksheet(name) { makeSheet(name); },
    },
  };
}

test("Kit without selection and zoom events still reports a usable stage", async () => {
  const { EditorAgentBridge } = await import("../mount.mjs");
  for (const suite of ["document", "sheet"]) {
    const events = new Map();
    const reports = [];
    const editor = { suite, getUndoRedoState: () => ({ canUndo: true, canRedo: false }),
      on(name, fn) {
        if (name !== "undoRedoStateChange") throw new TypeError("Unsupported event");
        events.set(name, fn);
        return () => events.delete(name);
      } };
    const bridge = new EditorAgentBridge(editor, async (name, data) => reports.push({ name, data }), assert.fail);
    bridge.observe();
    events.get("undoRedoStateChange")();
    assert.equal(reports.length, 2);
    assert.equal(reports[0].data.undoable, true);
    bridge.dispose();
    assert.equal(events.size, 0);
  }
});

test("append-only Word blocks load collections once", async () => {
  let scans = 0;
  const body = { paragraphs: { load() { scans++; }, items: [] }, tables: { load() {}, items: [] },
    insertParagraph() { return { font: {} }; } };
  const api = { Word: { run: fn => fn({ document: { body }, async sync() {} }) } };
  const stage = createWordLiveStage();
  for (let i = 0; i < 50; i++) await stage.applyBlock(api, {
    kind: "block", index: i, blockId: `b${i}`, block: { type: "paragraph", text: `line ${i}` },
  });
  assert.equal(scans, 1);
  const outline = createWordLiveStage();
  await outline.applyBlock(api, { kind: "meta", title: "Overview", outline: ["North", "South"] });
  assert.equal(outline.getStats().blocks, 0, "placeholders are not completed blocks");
});

test("handoff omits the scratch leading paragraph but keeps the generated title", async () => {
  const body = { paragraphs: { load() {}, items: [{}] }, tables: { load() {}, items: [] },
    insertParagraph() { return { font: {} }; } };
  const api = { Word: { run: fn => fn({ document: { body }, async sync() {} }) } };
  const stage = createWordLiveStage();
  await stage.applyBlock(api, { kind: "meta", title: "Report" });
  for (let i = 0; i < 5; i++) await stage.applyBlock(api, {
    kind: "block", index: i, blockId: `b${i}`, block: { type: "paragraph", text: `line ${i}` },
  });
  assert.equal(stage.getSectionParagraphIndex(), 6);
  assert.equal(stage.getHandoffParagraphIndex(), 5);
});

test("Word callout uses one shaded cell and excludes scratch table tails from handoff", async () => {
  const borders = {};
  const padding = {};
  const paragraph = () => ({ font: {}, alignment: "Centered" });
  const title = paragraph();
  const text = paragraph();
  const cell = { shadingColor: "", setCellPadding(edge, size) { padding[edge] = size; },
    body: { paragraphs: { getFirst: () => title }, insertParagraph: () => text } };
  const scratch = { text: "", lineSpacing: 12 };
  const body = { paragraphs: { load() {}, items: [scratch], getLast: paragraph }, tables: { load() {}, items: [] },
    insertParagraph: paragraph,
    insertTable(rows, columns, location, values) {
      assert.deepEqual([rows, columns, location, values], [1, 1, "End", [["Decision"]]]);
      return { getCell: () => cell, getBorder: edge => borders[edge] ??= {} };
    } };
  const api = { Word: { run: fn => fn({ document: { body }, async sync() {} }) } };
  const stage = createWordLiveStage();
  await stage.applyBlock(api, { kind: "meta", title: "Report", styleTokens: {
    callout: { info: { barColor: "#123456", fill: "#F1F7FD", title: {}, text: { leftIndentPt: 16 } } },
  } });
  assert.equal(scratch.lineSpacing, 1);
  await stage.applyBlock(api, { kind: "block", blockId: "card", index: 0,
    block: { type: "callout", title: "Decision", text: "Keep the date." } });
  assert.equal(stage.getStats().tables, 0);
  assert.equal(cell.shadingColor, "#F1F7FD");
  assert.deepEqual(borders.Left, { type: "Single", color: "#123456", width: 2.25 });
  for (const edge of ["Top", "Bottom", "Right", "InsideHorizontal", "InsideVertical"]) {
    assert.equal(borders[edge].type, "None");
  }
  assert.ok(padding.Left > 0);
  assert.equal(title.font.bold, true);
  assert.equal(text.font.bold, false);
  assert.equal(title.leftIndent, text.leftIndent);
  assert.equal(title.alignment, "Left");
  assert.equal(text.alignment, "Left");
  await stage.applyBlock(api, { kind: "block", blockId: "next", index: 1000,
    block: { type: "paragraph", text: "Next section" } });
  assert.equal(stage.getSectionParagraphIndex(), 5);
  assert.equal(stage.getHandoffParagraphIndex(), 3);
});

test("read-only document scroll clamps deltas and reports bottom proximity", async () => {
  const { scrollDocumentViewport } = await import("../word-live-stage.mjs");
  const viewport = { scrollTop: 3500, scrollHeight: 4000, clientHeight: 500 };
  assert.deepEqual(scrollDocumentViewport(viewport, -3000), { scrollTop: 1100, atBottom: false });
  assert.deepEqual(scrollDocumentViewport(viewport, 2390), { scrollTop: 3490, atBottom: true });
});

test("sheet-live-stage applies workbook_meta, rich header with KPI summary, formatted rows, and native chart", async () => {
  const api = makeFakeSheetApi();
  const stage = createSheetLiveStage();

  await stage.applyRegion(api, {
    kind: "workbook_meta",
    title: "Q4 Financial Model",
    subtitle: "Regional Breakdown",
    sheetNames: ["Summary", "Orders"],
    styleTokens: {
      version: 1, defaultFont: { family: "Arial", sizePt: 12 }, title: { bold: true },
      subtitle: {}, kpiLabel: {}, kpiValue: {}, header: { fill: "#6495ED" }, body: {},
      totals: { bold: true }, resultLabel: {}, resultValue: {},
      numberFormats: { currency: '"€"0.00', percent: "0.00%", number: "0.0", date: "yyyy-mm-dd" },
      columnWidth: { charToPx: 8, minPx: 64, maxPx: 480, defaultChars: 8 },
      layout: { titleRows: 1, subtitleRows: 1, kpiRows: 1, gapAfterTable: 2 }, freezeHeader: true,
    },
  });
  assert.deepEqual(api.sheets.map(s => s.name), ["Summary", "Orders"]);

  await stage.applyRegion(api, {
    kind: "header",
    sheet: "Summary",
    index: 0,
    start: 0,
    title: "Summary",
    subtitle: "Executive KPIs",
    summary: [{ label: "Total", value: "$125,000" }, { label: "Growth", value: "+18%" }],
    columns: [
      { label: "Region", width: 18, format: "text", align: "left" },
      { label: "Revenue", width: 14, format: "currency", align: "right" },
    ],
    rows: [["Region", "Revenue"]],
    freezeRow: 5,
  });

  const summarySheet = api.sheets[0];
  assert.equal(summarySheet.frozenRows, 5);
  assert.equal(summarySheet.widths.length, 2);

  await stage.applyRegion(api, {
    kind: "rows",
    sheet: "Summary",
    index: 0,
    start: 1,
    rows: [
      ["North", "€75,000"],
      ["Total", "=SUM(B6:B6)"],
    ],
    isTotalsRow: true,
  });

  const lastWrite = summarySheet.writes.at(-1);
  assert.equal(lastWrite.matrix[0][1].value, 75000);
  assert.equal(lastWrite.matrix[0][1].format, '"€"0.00');
  assert.equal(lastWrite.matrix[0][1].align, "right");
  assert.equal(lastWrite.matrix[1][1].value, "=SUM(B6:B6)");
  assert.equal(lastWrite.matrix[1][1].bold, true);

  const chartRes = await stage.applyRegion(api, {
    kind: "chart",
    sheet: "Summary",
    index: 0,
    start: 1,
    title: "Revenue by Region",
    chartType: "column",
    rangeA1: "A5:B7",
    rows: [["North", "75000"]],
  });
  assert.equal(chartRes.chartAdded, true);
  assert.equal(summarySheet.chartsAdded.length, 1);
  assert.equal(stage.getStats().charts, 1);
  assert.equal(stage.getStats().rows, 2);
});

test("sheet widens monotonically and shifts only local relative data references", async () => {
  const api = makeFakeSheetApi();
  const stage = createSheetLiveStage();
  const key = { sheet: "Sales", index: 0 };
  await stage.applyRegion(api, { kind: "workbook_meta", sheetNames: ["Sales"], styleTokens: {
    header: { border: { bottom: { style: "medium", color: "#123456" } } },
    layout: { titleRows: 1, subtitleRows: 1, kpiRows: 1, gapAfterTable: 2 },
    columnWidth: { charToPx: 7, defaultChars: 12, minPx: 70, maxPx: 238 },
  } });
  const result = await stage.applyRegion(api, { ...key, kind: "header", title: "Sales", subtitle: "FY",
    summary: [{ label: "Count", value: "1" }], rows: [["A", "B"]] });
  assert.equal(result.headerRow, 4);
  const sheet = api.sheets[0];
  assert.deepEqual(sheet.writes.at(-1).matrix[0][0].borderBottom, ["#123456", 2]);
  await stage.applyRegion(api, { ...key, kind: "rows", start: 1,
    rows: [["中国区域营业收入明细", '=SUM(B2:B5)+$B$2+Other!B2+"B3"']] });
  assert.equal(sheet.writes.at(-1).matrix[0][1].value, '=SUM(B6:B9)+$B$2+Other!B2+"B3"');
  assert.equal(sheet.widths.length, 3);
  assert.ok(sheet.widths[2].width > sheet.widths[0].width);
  await stage.applyRegion(api, { ...key, kind: "rows", start: 2, rows: [["x", "2"]] });
  assert.equal(sheet.widths.length, 3);
  await stage.applyRegion(api, { ...key, kind: "result", rows: [["Net", "=SUM(B2:B3)"]] });
  assert.equal(sheet.writes.at(-1).matrix[0][1].value, "=SUM(B6:B7)");
});

test("sheet writes to the target without changing the current sheet or selected cell when camera is paused", async () => {
  const api = makeFakeSheetApi();
  const stage = createSheetLiveStage();
  await stage.applyRegion(api, { kind: "workbook_meta", title: "Plan", sheetNames: ["A", "B"] });
  await stage.applyRegion(api, { kind: "rows", sheet: "B", index: 1, start: 1, rows: [["New row"]] },
    { follow: false });
  assert.equal(api.workbook.getActiveWorksheet().name, "A");
  assert.equal(api.sheets[1].activeCell, null);
  assert.equal(api.sheets[1].writes.at(-1).matrix[0][0].value, "New row");
});

test("sheet camera waits for the target tab before selecting its active cell", async () => {
  const api = makeFakeSheetApi();
  const stage = createSheetLiveStage();
  await stage.applyRegion(api, { kind: "workbook_meta", title: "Plan", sheetNames: ["A", "B"] });
  const setActiveWorksheet = api.workbook.setActiveWorksheet;
  api.workbook.setActiveWorksheet = async id => {
    await new Promise(resolve => setTimeout(resolve, 0));
    setActiveWorksheet(id);
  };
  const target = api.sheets[1];
  const setActiveCell = target.setActiveCell;
  let activeAtSelection;
  target.setActiveCell = async cell => {
    activeAtSelection = api.workbook.getActiveWorksheet().id;
    await Promise.resolve();
    setActiveCell(cell);
  };
  assert.equal(await stage.focusSheet(api, 1), true);
  assert.equal(activeAtSelection, target.id);
  assert.deepEqual(target.activeCell, { row: 0, column: 0 });
});

test("sheet camera failure does not discard a successfully written region", async () => {
  const api = makeFakeSheetApi();
  const stage = createSheetLiveStage();
  await stage.applyRegion(api, { kind: "workbook_meta", title: "Plan", sheetNames: ["A", "B"] });
  api.workbook.setActiveWorksheet = async () => {
    assert.equal(api.sheets[1].writes[0].matrix[0][0].value, "Still written");
    throw new Error("Tab transition rejected");
  };
  const result = await stage.applyRegion(api, {
    kind: "rows", sheet: "B", index: 1, start: 1, rows: [["Still written"]],
  });
  assert.equal(result.ok, true);
  assert.equal(api.sheets[1].writes[0].matrix[0][0].value, "Still written");
  assert.equal(await stage.focusSheet(api, 1), false);
  assert.equal(api.workbook.getActiveWorksheet().name, "A");
});

test("word-live-stage renders rich blocks natively via Word.run, stays idempotent, and prevents XSS", async () => {
  const paragraphs = [];
  const tableCalls = [];
  const writerApi = {
    Word: {
      async run(fn) {
        const body = {
          insertParagraph(text, loc) {
            const p = {
              text,
              loc,
              runs: [{ text }],
              font: {},
              insertText(extra) {
                const run = { text: extra, font: {} };
                p.runs.push(run);
                return run;
              },
              getRange: () => ({ select() {} }),
            };
            paragraphs.push(p);
            return p;
          },
          insertTable(rows, cols, loc, values) {
            tableCalls.push({ rows, cols, loc, values });
            return { getRange: () => ({ select() {} }) };
          },
          clear() {},
        };
        await fn({ document: { body }, async sync() {} });
      },
    },
  };

  const stage = createWordLiveStage();
  await stage.applyBlock(writerApi, {
    kind: "meta",
    title: "Launch Plan",
    subtitle: "Q4 Rollout",
    themePreset: "executive",
  });
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].text, "Launch Plan");
  assert.equal(paragraphs[0].font.bold, true);
  assert.equal(paragraphs[1].text, "Q4 Rollout");

  await stage.applyBlock(writerApi, {
    kind: "block",
    blockId: "b1",
    index: 0,
    block: { type: "heading", level: 1, text: "Security" },
  });
  await stage.applyBlock(writerApi, {
    kind: "block",
    blockId: "b2",
    index: 1,
    block: {
      type: "paragraph",
      text: '**Safe** text with <script>window.__xss=1</script> and <img src=x onerror="window.__xss=2">',
    },
  });
  // Idempotent replay should not duplicate insertion.
  const replay = await stage.applyBlock(writerApi, {
    kind: "block",
    blockId: "b2",
    index: 1,
    block: {
      type: "paragraph",
      text: '**Safe** text with <script>window.__xss=1</script> and <img src=x onerror="window.__xss=2">',
    },
  });
  assert.equal(replay.skipped, true);

  const para = paragraphs[3];
  assert.equal(para.text, "Safe");
  assert.equal(para.font.bold, true);
  assert.equal(para.runs[1].text, ' text with <script>window.__xss=1</script> and <img src=x onerror="window.__xss=2">');

  await stage.applyBlock(writerApi, {
    kind: "block",
    blockId: "b3",
    index: 2,
    block: { type: "table", title: "Milestones", columns: ["Phase", "Owner"], rows: [["P1", "Alice"]] },
  });
  assert.equal(tableCalls.length, 1);
  assert.equal(stage.getStats().tables, 1);
  assert.equal(stage.getStats().headings, 1);
  assert.equal(stage.getStats().blocks, 3);

  assert.equal(escapeHtml(`<a href="javascript:alert(1)">`), "&lt;a href=&quot;javascript:alert(1)&quot;&gt;");
  assert.match(formatInlineSafeHtml("`code` *em* **strong**"), /<code[^>]*>code<\/code> <em>em<\/em> <strong>strong<\/strong>/);
});
