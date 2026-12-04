import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverEdit, editPolicy, modifiedName, undoEdit } from "../src/edit-policy.ts";

test("read-only, literal text and copy intent retain their legacy meaning", () => {
  for (const prompt of ["Read-only: does it say Alpha?", "只读回答标题，不要修改任何文件。", 'Reply exactly "LOCAL-A-19".']) {
    assert.equal(editPolicy(prompt, "full").readOnly, true);
  }
  assert.deepEqual(editPolicy('Replace “Read-only” with “save a copy”.', "full"),
    { readOnly: false, review: false, copyOnly: false });
  assert.equal(editPolicy("先审阅并等待我确认，不要生成副本。", "full").review, true);
  assert.equal(editPolicy("Use the attachment", "review").review, true);
  assert.equal(editPolicy("Save each as a separate modified copy", "full").copyOnly, true);
  assert.equal(modifiedName("Q3.final.docx"), "Q3.final.modified.docx");
});

function setup() {
  const log = [];
  const io = {
    sourceDigest: async () => { log.push("hash"); return "original"; },
    prepare: async () => { log.push("prepare"); return { applied: 1, editorChanged: true }; },
    retainDraft: async () => { log.push("draft"); return "draft.docx"; },
    publish: async options => { log.push(options); return { path: "document.docx", sha256: "edited" }; },
  };
  const options = { expectedSourceSHA256: "original", approved: false, prompt: "fix the typo", permission: "full" };
  return { log, io, options };
}
test("review and read-only requests cannot prepare or publish edits", async () => {
  const { io, log, options } = setup();
  assert.equal((await deliverEdit(io, { ...options, prompt: "Read-only" })).status, "read-only");
  assert.equal((await deliverEdit(io, { ...options, prompt: "Let me review it first" })).status, "needs-review");
  assert.deepEqual(log, []);
});
test("a changing source preserves the draft; a zero-change edit creates no receipt", async () => {
  const { io, log, options } = setup();
  const values = ["original", "external"];
  io.sourceDigest = async () => values.shift();
  assert.deepEqual(await deliverEdit(io, options), { status: "conflict", draft: "draft.docx" });
  assert.deepEqual(log, ["prepare", "draft"]);
  io.sourceDigest = async () => "original";
  io.prepare = async () => ({ applied: 0, editorChanged: false });
  assert.deepEqual(await deliverEdit(io, options), { status: "no-changes" });
});
test("copy delivery checks the original twice; failed writes preserve in-editor edits", async () => {
  const { io, log, options } = setup();
  assert.equal((await deliverEdit(io, { ...options, prompt: "Save a modified copy" })).status, "saved");
  assert.deepEqual(log, ["hash", "prepare", "hash", { copyOnly: true, expectedSourceSHA256: "original" }]);
  io.publish = async () => { throw new Error("disk full"); };
  assert.deepEqual(await deliverEdit(io, options), { status: "unsaved", editorChanged: true, draft: "draft.docx", reason: "Error: disk full" });
});
test("Undo requires the applied digest at restore time", async () => {
  const calls = [];
  const restore = async digest => calls.push(digest);
  await assert.rejects(undoEdit("edited", async () => "changed", restore), /conflict/);
  await undoEdit("edited", async () => "edited", restore);
  assert.deepEqual(calls, ["edited"]);
});

test("deferred writes require review while ordinary editorial requests retain their target", async () => {
  const { io, log, options } = setup();
  for (const prompt of ["Do not edit the file yet", "Do not write the file until the numbers are confirmed"]) {
    assert.deepEqual(await deliverEdit(io, { ...options, prompt }), { status: "needs-review" });
  }
  assert.deepEqual(log, []);
  assert.equal(editPolicy("Do not change the file from yesterday", "full").readOnly, true);
  assert.equal(editPolicy("Draft an approval letter in this document", "full").review, false);
  for (const text of ["keep the original wording", "preserve the original structure", "leave the original title"]) {
    assert.equal(editPolicy(`Fix the typos but ${text}`, "full").copyOnly, false);
  }
});

test("a failed conflict backup still reports the conflict", async () => {
  const { io, options } = setup();
  const values = ["original", "external"];
  io.sourceDigest = async () => values.shift();
  io.retainDraft = async () => { throw new Error("backup failed"); };
  io.publish = async () => assert.fail("changed source must not be replaced");
  assert.deepEqual(await deliverEdit(io, options), { status: "conflict", editorChanged: true, draftError: "Error: backup failed" });
});

test("a failed digest read after the editor changed retains the draft and both failure reasons", async () => {
  const { io, options } = setup();
  let reads = 0;
  io.sourceDigest = async () => { if (++reads > 1) throw new Error("source disappeared"); return "original"; };
  io.retainDraft = async () => { throw new Error("draft directory unavailable"); };
  io.publish = async () => assert.fail("source identity was lost");
  assert.deepEqual(await deliverEdit(io, options), { status: "unsaved", editorChanged: true,
    reason: "Error: source disappeared", draftError: "Error: draft directory unavailable" });
});
