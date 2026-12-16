import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createHostActionGuard, editorCommand } from "../workspace-editor.mjs";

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

test("desktop checks agent commands before posting to the editor port", async () => {
  const port = new EventEmitter();
  const messages = [];
  port.postMessage = message => messages.push(message);
  const command = { method: "agent.exec", callId: "checked", tool: "presentation.runScript" };
  for (const fields of [
    { args: { script: "arbitrary source" } },
    { args: {}, tool: "sheet.eval" },
    { args: {}, callId: "", tool: "presentation.snapshot" },
    { args: { path: "/tmp/example" }, tool: "presentation.snapshot" },
  ]) await assert.rejects(editorCommand(port, { ...command, ...fields }), /Invalid editor tool/);
  assert.deepEqual(messages, []);
  const args = { operations: [{ op: "addTextBox", slide: 0, text: "Text" }] };
  const pending = editorCommand(port, { ...command, args, extra: "ignored", toolAccess: "read" });
  const [{ id, ...forwarded }] = messages;
  assert.deepEqual(forwarded, { ...command, args, toolAccess: "edit" });
  port.emit("message", { data: { id, ok: true, result: { noChanges: false } } });
  assert.deepEqual(await pending, { noChanges: false });
});

test("a dispatched mutation timeout disables agent writes on its port and still permits inspection", async () => {
  const port = new EventEmitter();
  const messages = [];
  port.postMessage = message => messages.push(message);
  const mutation = { method: "agent.exec", callId: "first", tool: "presentation.undo", args: {} };
  const first = await editorCommand(port, mutation, 1);
  assert.equal(first.uncertain, true);
  assert.equal(first.retryable, false);
  assert.deepEqual(await editorCommand(port, { ...mutation, callId: "retry" }), first);
  assert.equal(messages.length, 1);
  const read = editorCommand(port, { ...mutation, callId: "read", tool: "presentation.inspect" });
  assert.equal(messages[1].toolAccess, "read");
  port.emit("message", { data: { id: messages[1].id, ok: true, result: { slides: [] } } });
  assert.deepEqual(await read, { slides: [] });
  const workbookRead = editorCommand(port, { ...mutation, callId: "workbook-read", tool: "workbook.snapshot" });
  assert.equal(messages[2].toolAccess, "read");
  port.emit("message", { data: { id: messages[2].id, ok: true } });
  await workbookRead;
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
  const workbookSave = editorCommand(port, { method: "agent.exec", tool: "workbook.save", args: {}, callId: "save-sheet" });
  const ordinary = assert.rejects(editorCommand(port, { method: "resolveSelection" }), /timed out/);
  assert.equal(messages[2].toolAccess, "save");
  t.mock.timers.tick(61000);
  await ordinary;
  for (const { id } of messages.slice(0, 2)) port.emit("message", { data: { id, ok: true, result: { complete: true } } });
  port.emit("message", { data: { id: messages[2].id, ok: true, result: { saved: true } } });
  assert.deepEqual(await workbookSave, { saved: true });
  assert.deepEqual(await Promise.all([save, copy]), [{ complete: true }, { complete: true }]);
  assert.equal(port.listenerCount("message"), 0);
});

test("host action guard waits for host startup before running workspace IPC actions", async () => {
  let resolveStartup;
  let connection;
  let hostExited = false;
  let isTrusted = true;
  const hostStartup = new Promise(resolve => { resolveStartup = resolve; });
  const guard = createHostActionGuard({
    trusted: () => isTrusted,
    legacyTabs: false,
    hostStartup,
    isHostReady: () => Boolean(connection) && !hostExited,
  });

  let completed = false;
  const pending = guard({}, "Workspace unavailable").then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);

  // Actions opting out of host readiness do not block on hostStartup.
  await guard({}, "Workspace unavailable", { allowWithoutHost: true });
  assert.equal(completed, false);

  connection = { origin: "http://127.0.0.1:4321" };
  resolveStartup();
  await pending;
  assert.equal(completed, true);

  // After host exits or additional readiness checks fail, calls are rejected.
  await assert.rejects(
    guard({}, "Native open unavailable", { requireReady: () => false }),
    /Native open unavailable/,
  );
  hostExited = true;
  await assert.rejects(guard({}, "Workspace unavailable"), /Workspace unavailable/);
});

test("host action guard rejects untrusted senders, legacy tabs, and failed or invalidated startup", async () => {
  let resolveStartup;
  let connection;
  let isTrusted = true;
  const hostStartup = new Promise(resolve => { resolveStartup = resolve; });
  const guard = createHostActionGuard({
    trusted: () => isTrusted,
    legacyTabs: false,
    hostStartup,
    isHostReady: () => Boolean(connection),
  });

  // Trust lost while awaiting hostStartup must still be rejected.
  const waiting = guard({}, "Workspace unavailable");
  connection = { origin: "http://127.0.0.1:4321" };
  isTrusted = false;
  resolveStartup();
  await assert.rejects(waiting, /Workspace unavailable/);

  // Rejected hostStartup surfaces the guard error message cleanly.
  const failedStartup = Promise.reject(new Error("boom"));
  failedStartup.catch(() => {});
  const failedGuard = createHostActionGuard({
    trusted: () => true,
    legacyTabs: false,
    hostStartup: failedStartup,
    isHostReady: () => true,
  });
  await assert.rejects(failedGuard({}, "Workspace unavailable"), /Workspace unavailable/);

  // Legacy tab mode rejects immediately even with allowWithoutHost.
  const legacyGuard = createHostActionGuard({
    trusted: () => true,
    legacyTabs: true,
    hostStartup: Promise.resolve(),
    isHostReady: () => true,
  });
  await assert.rejects(
    legacyGuard({}, "Workspace unavailable", { allowWithoutHost: true }),
    /Workspace unavailable/,
  );
});
