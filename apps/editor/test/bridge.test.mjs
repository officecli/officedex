import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { EditQueue, EditorAgentBridge, mediaBuffer, toolbarOptions } from "../mount.mjs";

test("uploads from a remounted sheet accept foreign buffers and isolate subviews", () => {
  const bytes = runInNewContext("Uint8Array.from([1,2,3,4])");
  assert.deepEqual([...new Uint8Array(mediaBuffer(bytes.buffer))], [1, 2, 3, 4]);
  assert.deepEqual([...new Uint8Array(mediaBuffer(bytes.subarray(1, 3)))], [2, 3]);
  assert.equal(bytes.byteLength, 4);
  assert.throws(() => mediaBuffer({ byteLength: 4 }), TypeError);
});

test("remount reads a fresh snapshot when the SDK emits a late changeset", async () => {
  const calls = [];
  const queue = new EditQueue(async method => {
    calls.push(method);
    if (calls.length === 1) void queue.apply("late");
    return calls.length;
  });
  assert.equal(await queue.bootstrap(), 3);
  assert.deepEqual(calls, ["bootstrap", "apply", "bootstrap"]);
});

test("an unacknowledged change requires reopening before further writes", async () => {
  const calls = [];
  const queue = new EditQueue(async method => { calls.push(method); throw new Error("lost ack"); });
  await assert.rejects(queue.apply("first"), /Reopen.*lost ack/);
  await assert.rejects(queue.apply("dependent"), /Reopen/);
  await assert.rejects(queue.save(), /Reopen/);
  assert.deepEqual(calls, ["apply"]);
});

test("save waits for pending edits and reports clean only for the acknowledged revision", async () => {
  const saving = Promise.withResolvers();
  const acknowledged = Promise.withResolvers();
  const calls = [];
  const queue = new EditQueue(async (method, fields) => {
    calls.push([method, fields?.seq]);
    if (method === "save") {
      saving.resolve();
      await acknowledged.promise;
    }
  });
  const first = queue.apply("one");
  const saved = queue.save();
  await saving.promise;
  await queue.apply("two");
  acknowledged.resolve();
  assert.equal(await saved, false);
  await first;
  assert.deepEqual(calls, [["apply", 1], ["save", undefined], ["apply", 2]]);
  assert.equal(await queue.save(), true);
});

test("a slower Word read never replaces the current selection", async () => {
  const events = new Map();
  const reads = [];
  const reports = [];
  const editor = {
    suite: "document",
    getUndoRedoState() { return { canUndo: false, canRedo: false }; },
    on(name, fn) { events.set(name, fn); return () => events.delete(name); },
    api: { writer: { Word: { run(fn) {
      const pending = Promise.withResolvers();
      reads.push(pending);
      const range = { load() {}, text: "" };
      return fn({ document: { getSelection: () => range }, async sync() { range.text = await pending.promise; } });
    } } } },
  };
  const bridge = new EditorAgentBridge(editor, async (method, fields) => reports.push({ method, ...fields }), assert.fail);
  bridge.observe();
  events.get("selectionChange")();
  events.get("selectionChange")();
  reads[1].resolve("current");
  reads[0].resolve("old");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports, [{ method: "reportState", dirty: false, undoable: false, redoable: false },
    { method: "reportSelection", summary: "current", hasSelection: true, revision: 2 }]);
  bridge.dispose();
  assert.equal(events.size, 0);
});

test("a change emitted during sheet prepare reports dirty after the editor unlocks", async () => {
  let locked = false;
  const states = [];
  const editor = {
    suite: "sheet",
    async prepare() {
      locked = true;
      bridge.reportState(true);
      locked = false;
    },
    getUndoRedoState() { assert.equal(locked, false); return { canUndo: true, canRedo: false }; },
    getZoom() { assert.equal(locked, false); return 125; },
  };
  const bridge = new EditorAgentBridge(editor, async (_, state) => states.push(state), assert.fail);
  await bridge.prepare();
  assert.deepEqual(states, [{ dirty: true, undoable: true, redoable: false, zoom: 125 }]);
});

test("sheet tools use the active worksheet and reject mixed-width data", async () => {
  let output;
  const editor = { suite: "sheet", api: { sheet: { activeSheet: {
    getRange(range) { return { setData(data) { output = { range, data }; } }; },
  } } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  const data = [[{ value: "Item" }, { value: 12 }]];
  const args = { row: 3, column: 1, data };
  await bridge.execute({ method: "agent.exec", tool: "sheet.setData", args });
  assert.deepEqual(output, { range: { type: "cells", row: 3, column: 1, rowCount: 1, columnCount: 2 }, data });
  await assert.rejects(bridge.execute({ method: "agent.exec", tool: "sheet.setData", args: { ...args, data: [...data, []] } }));
  await assert.rejects(bridge.execute({ method: "agent.exec", tool: "word.replaceSelection", args: { text: "wrong suite" } }));
});

test("toolbar modes use the documented SDK feature options", () => {
  assert.deepEqual(toolbarOptions("compact"), { features: { undo: { hidden: true }, redo: { hidden: true } } });
  assert.equal(toolbarOptions("full"), undefined);
  assert.equal(toolbarOptions("full", "presentation"), undefined);
  assert.deepEqual(toolbarOptions("compact", "presentation", { files: {} }), toolbarOptions("compact"));
  const rc22 = { files: { "ppt/ppt-sdk/code/sdk-66561b0e.js": "sha256-MV9bcn61N8VgVKldelHEK2iMMr4tEtF5HNKqy8EI7H4=" } };
  assert.throws(() => toolbarOptions("compact", "presentation", rc22), /Presentation SDK/);
  assert.throws(() => toolbarOptions("unknown"));
});
