import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { attachEditorPort } from "../editor-port.mjs";

test("a document port binds writes to its session and refuses ambiguous retries", async () => {
  const port = new EventEmitter();
  port.start = () => {};
  const doc = { opened: { sessionId: "bound", suite: "sheet" } };
  let attempts = 0;
  attachEditorPort(port, { async change(id, body) {
    assert.equal(id, "bound");
    assert.equal(body, "first");
    attempts++;
    throw new Error("acknowledgement lost");
  } }, doc, () => {}, false);
  const request = data => new Promise(resolve => {
    port.postMessage = resolve;
    port.emit("message", { data: { id: "request", ...data } });
  });
  assert.match((await request({ method: "store", bytes: [] })).error, /ArrayBuffer/);
  assert.match((await request({ method: "apply", seq: 2 })).error, /sequence/);
  assert.match((await request({ method: "apply", seq: 1, body: "first", sessionId: "other" })).error, /lost/);
  assert.match((await request({ method: "apply", seq: 1 })).error, /Reopen/);
  assert.equal(attempts, 1);
  assert.equal((await request({ method: "reportSelection", hasSelection: false })).ok, true);
  assert.equal(doc.selection.summary, "");
});
