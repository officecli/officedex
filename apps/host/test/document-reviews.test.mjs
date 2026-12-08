import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { createDocumentReviews } from "../src/document-reviews.mjs";

const fixture = extension => readFileSync(new URL(`../../../e2e/fixtures/qa26/original.${extension}`, import.meta.url));
function update(pkg, part, operation) {
  const entries = unzipSync(pkg);
  entries[part] = strToU8(operation(strFromU8(entries[part]), entries));
  return zipSync(entries);
}
const readPart = (pkg, part) => strFromU8(unzipSync(pkg)[part]);

function setup(t, type, extension, file) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "officedex-review-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = { id: "file", type, folderId: "project", path: path.join(dir, `source.${extension}`) };
  writeFileSync(source.path, file);
  const reopen = () => createDocumentReviews(path.join(dir, "reviews"), id => id === source.id ? source : null);
  const capture = async (reviews, operation, next) => {
    const snapshot = await reviews.capture(source, "session", "turn", operation);
    assert.equal(typeof snapshot, "function");
    writeFileSync(source.path, next);
    snapshot();
    return await reviews.get("session", "turn");
  };
  return { reopen, capture, save: bytes => writeFileSync(source.path, bytes), bytes: () => readFileSync(source.path) };
}
const decide = (reviews, item, action) => reviews.decide("session", "turn", item.id, action, () => true);

test("Word restores the reviewed paragraph after a different paragraph was inserted or edited", async t => {
  const part = "word/document.xml";
  const original = update(fixture("docx"), part, xml => xml.replace("<w:t></w:t>", "<w:t>First &amp; old</w:t>")
    .replace("</w:p>", "</w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>"));
  const saved = update(original, part, xml => xml.replace("First &amp; old", "Revised"));
  const { reopen, capture, save, bytes } = setup(t, "doc", "docx", original);
  const record = await capture(reopen(), { tool: "word.replaceExact", args: { find: "First & old", text: "Revised" } }, saved);
  const [item] = record.items;
  assert.deepEqual(item.location, { kind: "word", paragraph: 1 });
  save(update(saved, part, xml => xml.replace("<w:body>", "<w:body><w:p><w:r><w:t>Inserted</w:t></w:r></w:p>")
    .replace("Second", "Second edited manually")));
  const reverted = await decide(reopen(), item, { action: "reject" });
  assert.equal(reverted.items[0].status, "rejected");
  assert.equal(reverted.fileChanged, true);
  assert.match(readPart(bytes(), part), /Inserted.*First &amp; old.*Second edited manually/);
  assert.equal((await decide(reopen(), item, { action: "undo" })).items[0].status, "pending");
  assert.match(readPart(bytes(), part), /Inserted.*Revised.*Second edited manually/);
  assert.equal((await decide(reopen(), item, { action: "accept" })).items[0].status, "accepted");
  await decide(reopen(), item, { action: "comment", text: "Revisit in the next revision." });
  assert.equal((await reopen().get("session", "turn")).items[0].comments[0].text, "Revisit in the next revision.");
  save(update(bytes(), part, xml => xml.replace("Revised", "A different paragraph")));
  const conflict = await decide(reopen(), item, { action: "undo" });
  assert.deepEqual(conflict.conflict, { itemId: item.id });
});

test("PowerPoint restores only title text and preserves a separate chart package part", async t => {
  const part = "ppt/slides/slide1.xml";
  const chart = "ppt/charts/chart1.xml";
  const entries = unzipSync(fixture("pptx"));
  entries[chart] = strToU8("<chart>Original chart data</chart>");
  const original = zipSync(entries);
  const saved = update(original, part, xml => xml.replace("After shortcut", "Updated title"));
  const { reopen, capture, bytes, save } = setup(t, "slides", "pptx", original);
  const { items: [item] } = await capture(reopen(), { tool: "presentation.runScript", args: { operations: [
    { op: "replaceShapeText", expectedText: "After shortcut", text: "Updated title" },
  ] } }, saved);
  assert.equal(item.location.shape, "Title 1");
  save(update(saved, chart, xml => xml.replace("Original", "Manual")));
  await decide(reopen(), item, { action: "reject" });
  assert.match(readPart(bytes(), part), /After shortcut/);
  assert.match(readPart(bytes(), part), /Shortcut save body./);
  assert.equal(readPart(bytes(), chart), "<chart>Manual chart data</chart>");
});

test("Excel restores one formula and records a conflict against an independently edited cell", async t => {
  const part = "xl/worksheets/sheet1.xml";
  const row = `<row r="2"><c r="A2"><v>6</v></c><c r="B2"><f>A2*2</f><v>12</v></c><c r="C2"><f>B2+1</f><v>13</v></c><c r="D2" t="inlineStr"><is><t>Adjacent</t></is></c></row>`;
  const original = update(fixture("xlsx"), part, xml => xml.replace(/<sheetData[^>]*(?:\/>|>[\s\S]*?<\/sheetData>)/,
    `<sheetData>${row}</sheetData>`));
  const saved = update(original, part, xml => xml.replace("A2*2", "A2*3").replace("B2+1", "B2+5"));
  const { reopen, capture, bytes, save } = setup(t, "sheet", "xlsx", original);
  const { items: [b, c] } = await capture(reopen(), { tool: "sheet.setData", args: {
    row: 1, column: 1, data: [[{ formula: "=A2*3" }, { formula: "=B2+5" }]],
  } }, saved);
  assert.equal(b.location.address, "B2");
  assert.equal(c.location.address, "C2");
  await decide(reopen(), b, { action: "reject" });
  assert.match(readPart(bytes(), part), /<f>A2\*2<\/f>.*<f>B2\+5<\/f>.*Adjacent/);
  save(update(bytes(), part, xml => xml.replace("B2+5", "B2+99")));
  const manual = bytes();
  const conflict = await decide(reopen(), c, { action: "reject" });
  assert.equal(conflict.conflict.itemId, c.id);
  assert.equal(conflict.conflict.text, "=B2+99");
  assert.deepEqual(bytes(), manual);
  const kept = await decide(reopen(), c, { action: "keep-current", version: conflict.version });
  assert.deepEqual(kept.items.map(item => item.status), ["rejected", "kept"]);
  assert.deepEqual(bytes(), manual);
});

test("adopting the proposal verifies the inspected object and restores its manual text on undo", async t => {
  const part = "ppt/slides/slide1.xml";
  const original = fixture("pptx");
  const saved = update(original, part, xml => xml.replace("After shortcut", "Suggested title"));
  const { reopen, capture, bytes, save } = setup(t, "slides", "pptx", original);
  const { items: [item] } = await capture(reopen(), { tool: "presentation.runScript", args: { operations: [
    { op: "replaceShapeText", expectedText: "After shortcut", text: "Suggested title" },
  ] } }, saved);
  save(update(saved, part, xml => xml.replace("Suggested title", "Manual title")));
  const observed = await decide(reopen(), item, { action: "accept" });
  assert.equal(observed.conflict.text, "Manual title");
  const action = { action: "apply-proposal", version: observed.version, observation: observed.conflict.observation };
  assert.equal((await decide(reopen(), item, { ...action, observation: "foreign" })).fileChanged, false);
  save(update(bytes(), part, xml => xml.replace("Manual title", "Newer title")));
  const stale = await decide(reopen(), item, action);
  assert.equal(stale.conflict.text, "Newer title");
  assert.match(readPart(bytes(), part), /Newer title/);
  const accepted = await decide(reopen(), item, {
    ...action, version: stale.version, observation: stale.conflict.observation,
  });
  assert.equal(accepted.items[0].status, "accepted");
  assert.equal((await reopen().get("session", "turn")).items[0].status, "accepted");
  assert.match(readPart(bytes(), part), /Suggested title/);
  assert.equal((await decide(reopen(), item, { action: "undo" })).items[0].status, "pending");
  assert.match(readPart(bytes(), part), /Newer title/);
});

test("Excel declines to overwrite a different row occupying the old address", async t => {
  const part = "xl/worksheets/sheet1.xml";
  const row = '<row r="2"><c r="A2" t="inlineStr"><is><t>Original customer</t></is></c><c r="B2"><v>10</v></c></row>';
  const original = update(fixture("xlsx"), part, xml => xml.replace(/<sheetData[^>]*(?:\/>|>[\s\S]*?<\/sheetData>)/,
    `<sheetData>${row}</sheetData>`));
  const saved = update(original, part, xml => xml.replace("<v>10</v>", "<v>20</v>"));
  const { reopen, capture, bytes, save } = setup(t, "sheet", "xlsx", original);
  const { items: [item] } = await capture(reopen(), { tool: "sheet.setData", args: {
    row: 1, column: 1, data: [[{ value: 20 }]],
  } }, saved);
  const editedRow = row.replace("<v>10</v>", "<v>20</v>");
  const insertedRow = editedRow.replace("Original customer", "Different customer");
  const shiftedRow = editedRow.replace('r="2"', 'r="3"').replace('r="A2"', 'r="A3"').replace('r="B2"', 'r="B3"');
  save(update(saved, part, xml => xml.replace(editedRow, insertedRow + shiftedRow)));
  const manual = bytes();
  const result = await decide(reopen(), item, { action: "reject" });
  assert.deepEqual(result.conflict, { itemId: item.id });
  assert.deepEqual(bytes(), manual);
});
