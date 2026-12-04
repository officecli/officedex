import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { editorCommand } from "../workspace-editor.mjs";

test("concurrent commands on a document consume only their own receipts", async () => {
  const port = new EventEmitter();
  const messages = [];
  port.postMessage = msg => messages.push(msg);
  const first = editorCommand(port, { id: "same", method: "resolveSelection" });
  const second = editorCommand(port, { id: "same", method: "saveIntent" });
  const [one, two] = messages.map(m => m.id);
  assert.notEqual(one, two);
  port.emit("message", { data: { id: one, method: "reportState" } });
  port.emit("message", { data: { id: two, ok: true, result: { complete: true } } });
  port.emit("message", { data: { id: one, ok: true, result: { text: "first" } } });
  assert.deepEqual(await Promise.all([first, second]), [{ text: "first" }, { complete: true }]);
  assert.equal(port.listenerCount("message"), 0);
  assert.equal(port.listenerCount("close"), 0);
});

test("disconnection and timeout reject and detach pending document commands", async () => {
  const port = new EventEmitter();
  port.postMessage = () => {};
  const pending = editorCommand(port, { method: "reload" });
  port.emit("close");
  await assert.rejects(pending, /disconnected/);
  await assert.rejects(editorCommand(port, { method: "saveIntent" }, 5), /timed out/);
  assert.equal(port.listenerCount("message"), 0);
  assert.equal(port.listenerCount("close"), 0);
});

test("disk writes can acknowledge after the ordinary command deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const port = new EventEmitter();
  const messages = [];
  port.postMessage = data => messages.push(data);
  const save = editorCommand(port, { method: "saveIntent" });
  const copy = editorCommand(port, { method: "exportCopy" });
  const ordinary = assert.rejects(editorCommand(port, { method: "resolveSelection" }), /timed out/);
  t.mock.timers.tick(61000);
  await ordinary;
  for (const { id } of messages.slice(0, 2)) port.emit("message", { data: { id, ok: true, result: { complete: true } } });
  assert.deepEqual(await Promise.all([save, copy]), [{ complete: true }, { complete: true }]);
  assert.equal(port.listenerCount("message"), 0);
});
