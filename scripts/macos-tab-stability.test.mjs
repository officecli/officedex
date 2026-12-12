import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { OwnedProcessTree, parseProcessTable, summarizeRss, verifySavedDocument } from "./macos-tab-stability.mjs";

const time = "Sun Dec  6 01:26:14 2026";
const row = (pid, ppid, pgid, command, startedAt = time) =>
  `${pid} ${ppid} ${pgid}   1408 ${startedAt}     ${command}`;

test("process tracking follows owned reparented descendants and excludes a reused PID", () => {
  const desktop = row(10, 2, 10, "/test/OfficeDex");
  const host = row(11, 10, 11, "/test/OfficeDex /test/app.asar/apps/host/main.mjs");
  const worker = row(12, 11, 11, "/test/officecli version");
  const unrelated = row(19, 1, 19, "/other/OfficeDex");
  const first = parseProcessTable([worker, desktop, host, unrelated].join("\n"));
  const tree = new OwnedProcessTree(first.find(process => process.pid === 10));
  assert.deepEqual(tree.update(first).map(process => process.role).sort(), ["desktop", "host", "officecli"]);
  assert.deepEqual(tree.update(parseProcessTable(
    [row(12, 1, 11, "/test/officecli version"), unrelated].join("\n"))).map(process => process.pid), [12]);
  assert.deepEqual(tree.update(parseProcessTable(unrelated)), []);
  const reused = row(12, 1, 11, "/other/officecli version", "Sun Dec  6 01:28:14 2026");
  assert.deepEqual(tree.update(parseProcessTable(reused)), []);
});

test("shutdown samples without argv retain the last known role", () => {
  const desktop = row(10, 2, 10, "/test/OfficeDex");
  const host = row(11, 10, 11, "/test/OfficeDex /test/app.asar/apps/host/main.mjs");
  const kit = row(12, 11, 11, "/test/offline-kit-runtime serve");
  const tree = new OwnedProcessTree(parseProcessTable(desktop)[0]);
  tree.update(parseProcessTable([desktop, host, kit].join("\n")));
  const exiting = parseProcessTable([row(11, 1, 11, "(OfficeDex)"), row(12, 1, 11, "(offline-kit-runtim)")].join("\n"));
  assert.deepEqual(tree.update(exiting).map(process => process.role), ["host", "kit"]);
  assert.deepEqual(tree.update([]), []);
  assert.deepEqual([...tree.observed.values()].map(process => process.role), ["desktop", "host", "kit"]);
});

test("RSS recovery uses the active peak and the last five settled samples", () => {
  const samples = [["opening", 60], ["loaded", 80], ["closing", 90],
    ...[90, 15, 16, 25, 19, 20].map(value => ["settled", value])]
    .map(([phase, totalKiB]) => ({ phase, totalKiB }));
  assert.deepEqual(summarizeRss(samples),
    { peakKiB: 90, overallPeakKiB: 90, settledKiB: 19, recoveredKiB: 71, settledSpanKiB: 10, settledSamples: 5 });
  assert.equal(summarizeRss(samples.filter(sample => sample.phase !== "settled")), null);
});

test("saved content must be in the intended OOXML part and preserve controls", () => {
  const zip = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])));
  const word = { kind: "docx", marker: "Edited", previous: "Before" };
  verifySavedDocument(zip({ "word/document.xml": "<w:t>Edi</w:t><w:t>ted</w:t>" }), word);
  assert.throws(() => verifySavedDocument(zip({ "word/document.xml": "<w:t>Bef</w:t><w:t>ore Edited</w:t>" }), word), /Replaced Word/);
  const slide = { kind: "pptx", marker: "Edited", previous: "Previous" };
  verifySavedDocument(zip({ "ppt/slides/slide1.xml": "Shortcut save body. Previous Edited" }), slide);
  assert.throws(() => verifySavedDocument(zip({
    "ppt/slides/slide1.xml": "Shortcut save body. Previous", "ppt/notesSlides/notesSlide1.xml": "Edited",
  }), slide), /edit is absent/);
  const sheet = { kind: "xlsx", marker: 123 };
  verifySavedDocument(zip({ "xl/worksheets/sheet1.xml": '<c r="B2"><v>123</v></c><c r="B4"><f>SUM(B2:B3)</f></c>' }), sheet);
  assert.throws(() => verifySavedDocument(zip({
    "xl/worksheets/sheet1.xml": '<c r="B2"><v>100</v></c><c r="B3"><v>123</v></c><f>SUM(B2:B3)</f>',
  }), sheet), /Wrong value/);
});
