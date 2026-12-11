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
    await doc.close();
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
