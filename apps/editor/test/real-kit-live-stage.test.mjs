import assert from "node:assert/strict";
import test from "node:test";
import { missingRealKitArtifacts, withRealKitWriters } from "./real-kit-writer-harness.mjs";

async function runIfAvailable(t, run) {
  const missing = await missingRealKitArtifacts();
  if (missing.length) return t.skip(`Missing real Kit artifacts: ${missing.join(", ")}`);
  await withRealKitWriters(run);
}

test("real Kit Writer applies live-stage content that can be read back", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    await doc.apply({ kind: "meta", title: "Kit writer fixture" });
    for (let i = 1; i <= 50; i++) {
      const receipt = await doc.apply({ kind: "block", blockId: "typing", index: 10, partial: true,
        block: { type: "paragraph", text: `Typing preview ${i}` } });
      assert.equal(receipt.blocks, 1);
    }
    await doc.apply({ kind: "block", blockId: "typing", index: 10, partial: false,
      block: { type: "paragraph", text: "Typing preview complete" } });
    await doc.apply({ kind: "block", blockId: "p1", index: 0, block: { type: "paragraph", text: "Read this from the real document." } });
    await doc.apply({ kind: "block", blockId: "p1", index: 0, block: { type: "paragraph", text: "Read this from the real document." } });
    const text = await doc.read();
    assert.match(text, /Kit writer fixture/);
    assert.equal(text.match(/Typing preview/g)?.length, 1);
    assert.match(text, /Typing preview complete/);
    assert.equal(text.match(/Read this from the real document\./g)?.length, 1);
    await doc.apply({ kind: "meta", title: "Kit writer fixture", styleTokens: {
      title: { styleName: "Title" },
      heading: { 1: { styleName: "Heading1", color: "#6495ED", fontSizePt: 19 } },
      list: { bullet: { glyph: "\u2022", indentPt: 24, text: { styleName: "ListParagraph", fontFamily: "Arial" } },
        ordered: { format: "decimal", indentPt: 24, text: { styleName: "ListParagraph" } } },
    } });
    await doc.apply({ kind: "block", blockId: "h1", index: 11, block: { type: "heading", level: 1, text: "Native heading" } });
    await doc.apply({ kind: "block", blockId: "list", index: 12, block: { type: "bullets", items: ["First item", "Second item"] } });
    await doc.apply({ kind: "block", blockId: "ordered", index: 13, block: { type: "bullets", ordered: true, items: ["Numbered item"] } });
    const styles = await doc.inspect(() => window.fixtureWriter.editor.api.writer.Word.run(async context => {
      const paragraphs = context.document.body.paragraphs;
      paragraphs.load("items/text,items/styleBuiltIn");
      await context.sync();
      const heading = paragraphs.items.find(p => p.text === "Native heading");
      const items = paragraphs.items.filter(p => p.text.endsWith(" item"));
      for (const item of items) item.listItem.load("level");
      await context.sync();
      return { heading: heading?.styleBuiltIn, items: items.map(p => [p.text, p.listItem.level]) };
    }));
    assert.deepEqual(styles, { heading: "Heading1", items: [["First item", 0], ["Second item", 0], ["Numbered item", 0]] });
    await doc.close();
  });
});

test("real Kit Writer ends bullets before callouts, captions and table tails", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    const apply = (index, block) => doc.apply({ kind: "block", blockId: `b${index}`, index, block });
    await doc.apply({ kind: "meta", title: "Launch", subtitle: "Checklist", styleTokens: {
      list: {}, table: { borderColor: "#CCDDEE", header: { fill: "#EEEEEE", text: { color: "#112233" } } },
      callout: { info: { barColor: "#345678", fill: "#EAF2FA", title: {}, text: { leftIndentPt: 16 } } },
    } });
    const inspect = () => doc.inspect(() => window.fixtureWriter.editor.api.writer.Word.run(async context => {
      const { paragraphs, tables } = context.document.body;
      paragraphs.load("items/text,items/isListItem,items/alignment,items/leftIndent");
      tables.load("items");
      await context.sync();
      return { tables: tables.items.length, rows: paragraphs.items.map(p => ({
        text: p.text, list: p.isListItem, alignment: p.alignment, indent: p.leftIndent,
      })) };
    }));
    const list = { type: "bullets", items: ["First", "Second"] };
    await apply(0, list);
    const card = { type: "callout", tone: "info", title: "Decision", text: "Keep **this** date." };
    assert.equal((await apply(2, card)).tables, 0);
    const table = { type: "table", title: "Owners", columns: ["Name"], rows: [["Sam"]] };
    assert.equal((await apply(3, table)).tables, 1);
    const { rows, tables } = await inspect();
    assert.deepEqual(rows.filter(p => p.list).map(p => p.text), list.items);
    assert.equal(tables, 2);
    const box = await doc.inspect(() => window.fixtureWriter.editor.api.writer.Word.run(async context => {
      const cell = context.document.body.tables.getFirst().getCell(0, 0);
      cell.load("shadingColor");
      cell.body.load("text");
      await context.sync();
      return { fill: cell.shadingColor, text: cell.body.text };
    }));
    assert.equal(box.fill.toUpperCase(), "#EAF2FA");
    assert.match(box.text, /^Decision\s+Keep this date\.\s*$/);
    for (const text of ["Launch", "Checklist", "Decision", "Keep this date.", "Owners"]) {
      const p = rows.find(p => p.text === text);
      assert.equal(p?.list, false, text);
      assert.equal(p.alignment, "Left", text);
    }
    assert.equal(rows.find(p => p.text === "Decision").indent, rows.find(p => p.text === "Keep this date.").indent);
    await apply(4, { type: "paragraph", text: "After" });
    await apply(1, { type: "paragraph", text: "Before" });
    assert.equal((await inspect()).rows.find(p => p.text === "Before")?.list, false);
    await apply(2, { ...card, title: undefined, text: "Revised" });
    await apply(3, { ...table, rows: [["Pat"]] });
    const updated = await inspect();
    assert.equal(updated.tables, 2);
    assert.deepEqual(updated.rows.map(p => p.text).filter(Boolean),
      ["Launch", "Checklist", "First", "Second", "Before", "Revised", "Owners", "Name", "Pat", "After"]);
    for (const p of updated.rows.slice(updated.rows.findIndex(p => p.text === "Second") + 1)) {
      assert.equal(p.list, false, p.text);
      assert.doesNotMatch(p.text, /^\s*•/);
    }
    await doc.close();
    assert.deepEqual(doc.errors(), []);
  });
});

test("real Kit separates adjacent cards and a table before the next outline anchor", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    const apply = (index, block) => doc.apply({ kind: "block", blockId: `b${index}`, index, block });
    await doc.apply({ kind: "meta", title: "Report", outline: ["Overview", "Details"], placeholderText: "Drafting…" });
    await apply(0, { type: "heading", text: "Overview" });
    for (const [i, tone] of ["info", "accent", "warning"].entries()) {
      await apply(i + 1, { type: "callout", title: tone, tone, text: "Action required" });
    }
    const receipt = await apply(4, { type: "table", columns: ["Owner", "Status"], rows: [["Toni", "Ready"]] });
    assert.equal(receipt.tables, 1);
    await apply(1000, { type: "heading", text: "Details" });
    assert.match(await doc.read(), /Overview\s+info\s+Action required\s+accent\s+Action required\s+warning\s+Action required[\s\S]*Toni[\s\S]*Ready\s+Details/);
    assert.doesNotMatch(await doc.read(), /Drafting/);
    await doc.close();
    assert.deepEqual(doc.errors(), []);
  });
});

test("real Kit Sheet applies live-stage content that can be read back", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const sheet = await open("xlsx");
    await sheet.apply({ kind: "workbook_meta", title: "Kit sheet fixture", sheetNames: ["Revenue"] });
    const header = await sheet.apply({ kind: "header", sheet: "Revenue", index: 0, start: 0, rows: [["Region", "Total"]] });
    const rows = await sheet.apply({ kind: "rows", sheet: "Revenue", index: 0, start: 1, rows: [["North", "125"]] });
    assert.deepEqual(await sheet.read("Revenue", header.headerRow, 0, 1, 2), [["Region", "Total"]]);
    assert.deepEqual(await sheet.read("Revenue", rows.startRow, 0, 1, 2), [["North", "125"]]);
    await sheet.apply({ kind: "workbook_meta", title: "Kit sheet fixture", sheetNames: ["Revenue", "Orders", "Forecast"] });
    for (const [index, name] of ["Orders", "Forecast"].entries()) {
      await sheet.apply({ kind: "header", sheet: name, index: index + 1, start: 0, rows: [["Date", "Count"]] }, { follow: false });
      await sheet.apply({ kind: "rows", sheet: name, index: index + 1, start: 1, rows: [[name, "25"]] }, { follow: false });
    }
    assert.equal(await sheet.focus(1), true);
    assert.equal(await sheet.focus(2), true);
    assert.equal(await sheet.focus(0), true);
    assert.deepEqual(await sheet.read("Forecast", 1, 0, 1, 2), [["Forecast", "25"]]);
    await sheet.apply({ kind: "workbook_meta", title: "Kit sheet fixture", sheetNames: ["Revenue", "Orders", "Forecast"],
      styleTokens: {
        version: 1, defaultFont: { family: "Arial", sizePt: 12 },
        columnWidth: { charToPx: 9, minPx: 64, maxPx: 350, defaultChars: 10 },
        layout: { titleRows: 1, subtitleRows: 1, kpiRows: 1, gapAfterTable: 2 },
        numberFormats: { currency: '"€"0.00', percent: "0.00%" }, freezeHeader: true,
      },
    });
    await sheet.apply({ kind: "header", sheet: "Forecast", index: 2, start: 0,
      columns: [{ label: "Budget", format: "currency" }, { label: "Growth", format: "percent" }],
      rows: [["Budget", "Growth"]],
    }, { follow: false });
    const formatted = await sheet.apply({ kind: "rows", sheet: "Forecast", index: 2, start: 1,
      rows: [["€12", "2.5%"]],
    }, { follow: false });
    assert.deepEqual(await sheet.read("Forecast", formatted.startRow, 0, 1, 2), [["€12.00", "2.50%"]]);
    await sheet.close();
    assert.deepEqual(sheet.errors(), []);
  });
});

test("real Kit Writer replaces blocks in order and anchors a late title", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    const paragraph = (blockId, index, text) => ({ kind: "block", blockId, index, block: { type: "paragraph", text } });
    await doc.apply(paragraph("third", 20, "Third anchored paragraph"));
    await doc.apply(paragraph("editable", 10, "First version to replace"));
    await doc.apply(paragraph("first", 0, "First anchored paragraph"));
    await doc.apply(paragraph("editable", 10, "Second version to replace"));
    await doc.apply(paragraph("editable", 10, "Final edited paragraph"));
    await doc.apply({ kind: "meta", title: "Late title" });
    await doc.apply({ kind: "meta", title: "Updated late title", subtitle: "Subtitle" });
    const text = await doc.read();
    assert.doesNotMatch(text, /version to replace|Late title/);
    assert.equal(text.match(/Final edited paragraph/g)?.length, 1);
    assert.match(text, /Updated late title\s+Subtitle\s+First anchored paragraph\s+Final edited paragraph\s+Third anchored paragraph/);
    const table = (title, row) => ({ kind: "block", blockId: "table", index: 15,
      block: { type: "table", title, columns: ["Name", "Value"], rows: [[row, "12"]] } });
    await doc.apply(table("First table caption", "Obsolete table row"));
    await doc.apply(table("Current table caption", "Updated table row"));
    const withTable = await doc.read();
    assert.doesNotMatch(withTable, /First table caption|Obsolete table row/);
    assert.match(withTable, /Final edited paragraph[\s\S]*Current table caption[\s\S]*Updated table row[\s\S]*Third anchored paragraph/);
    await doc.close();
  });
});

test("real Kit replaces outline placeholders without duplicating headings", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    await doc.apply({ kind: "meta", title: "Report", outline: ["First", "Second", "Third"], placeholderText: "Drafting…" });
    assert.match(await doc.read(), /First\s+Drafting…\s+Second\s+Drafting…\s+Third\s+Drafting…/);
    await doc.apply({ kind: "block", index: 0, blockId: "s0-b0", block: { type: "heading", level: 1, text: "First" } });
    const text = await doc.read();
    assert.match(text, /First\s+Second/);
    assert.equal(text.match(/First/g)?.length, 1);
    await doc.apply({ kind: "block", blockId: "s0-b1", index: 1,
      block: { type: "table", columns: ["Account", "Owner"], rows: [["East", "Sam"], ["West", "Toni"]] } });
    assert.match(await doc.read(), /First[\s\S]*Account[\s\S]*Toni[\s\S]*Second/);
    await doc.close();
    assert.deepEqual(doc.errors(), []);
  });
});

test("real Kit Writer orders staged sections by index and clears their anchors on fallback", { timeout: 60_000 }, async t => {
  await runIfAvailable(t, async open => {
    const doc = await open("docx");
    const paragraph = (section, offset, text) => ({
      kind: "block", blockId: `s${section}-b${offset}`, index: section * 1000 + offset, block: { type: "paragraph", text },
    });
    await doc.apply({ kind: "meta", title: "Staged report" });
    for (const block of [
      paragraph(3, 1, "Last anchor"), paragraph(1, 0, "Middle anchor"),
      paragraph(3, 0, "Last section"), paragraph(0, 0, "First anchor"),
    ]) await doc.apply(block);
    assert.match(await doc.read(), /Staged report\s+First anchor\s+Middle anchor\s+Last section\s+Last anchor/);
    await doc.apply({ kind: "reset", reason: "fallback" });
    await doc.apply({ kind: "meta", title: "Replacement report" });
    await doc.apply(paragraph(0, 0, "Replacement content"));
    assert.match(await doc.read(), /^\s*Replacement report\s+Replacement content\s*$/);
    await doc.close();
    assert.deepEqual(doc.errors(), []);
  });
});
