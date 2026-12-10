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
    await doc.apply({ kind: "block", blockId: "p1", index: 0, block: { type: "paragraph", text: "Read this from the real document." } });
    await doc.apply({ kind: "block", blockId: "p1", index: 0, block: { type: "paragraph", text: "Read this from the real document." } });
    const text = await doc.read();
    assert.match(text, /Kit writer fixture/);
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
    await sheet.close();
  });
});
