import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { EditorRequests } from "../src/editor-requests.ts";
import { attachmentEditTimeoutMs, editorRequestTimeoutMs } from "../../contracts/src/editor-bridge.ts";
import { createSessionDisk } from "../../harness-core/src/session-disk.ts";
import { SessionStore } from "../../harness-core/src/session-store.ts";

const input = (id, timeoutMs = 1000) => ({
  sessionId: id, turnId: `turn-${id}`, targetFileId: `file-${id}`, tool: "presentation.snapshot", args: {}, timeoutMs,
});
const result = (request, value) => ({
  type: "client_tool.result", callId: request.callId, ok: true, result: value,
});

test("only the owning session settles a request, including out-of-order replies", async () => {
  const sent = [];
  const requests = new EditorRequests(request => sent.push(request), () => {});
  const a = requests.dispatch(input("a"));
  const b = requests.dispatch(input("b"));
  assert.equal(sent[0].targetFileId, "file-a");
  assert.notEqual(sent[0].callId, sent[1].callId);
  assert.equal(requests.receive(result(sent[0], "wrong"), "b"), false);
  assert.equal(requests.receive(result(sent[1], "B"), "b"), true);
  assert.equal(requests.receive(result(sent[1], "repeated"), "b"), false);
  assert.equal(requests.receive(result(sent[0], "A"), "a"), true);
  assert.deepEqual(await Promise.all([a, b]), ["A", "B"]);
});

test("an attachment dispatch binds one v4 ID to the exact Word operation and shared deadline", async () => {
  const sent = [];
  const requests = new EditorRequests(request => sent.push(request), () => {});
  const attachmentEditId = crypto.randomUUID();
  const edit = { ...input("a", attachmentEditTimeoutMs), attachmentEditId,
    tool: "word.replaceExact", args: { find: "old", text: "new" } };
  assert.throws(() => requests.dispatch({ ...edit, attachmentEditId: "not-a-uuid" }), /Invalid attachment/);
  assert.throws(() => requests.dispatch({ ...edit, timeoutMs: 100_000 }), /Invalid attachment/);
  assert.throws(() => requests.dispatch({ ...edit, tool: "presentation.snapshot" }), /Invalid attachment/);
  const pending = requests.dispatch(edit);
  assert.equal(sent[0].callId, attachmentEditId);
  assert.equal(sent[0].timeoutMs, attachmentEditTimeoutMs);
  requests.receive(result(sent[0], { saved: true }), "a");
  await pending;
});

test("cancel and timeout release pending calls and ignore late receipts", async () => {
  const sent = [];
  const requests = new EditorRequests(request => sent.push(request), () => {});
  const controller = new AbortController();
  const cancelled = requests.dispatch(input("a"), controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /cancelled/);
  await assert.rejects(requests.dispatch(input("a", 10)), /unknown after timeout/);
  for (const call of sent) assert.equal(requests.receive(result(call, "late"), "a"), false);
});

test("closing the dispatcher rejects active and future calls", async () => {
  const sent = [];
  const requests = new EditorRequests(request => sent.push(request), () => {});
  const pending = requests.dispatch(input("a"));
  requests.close();
  await assert.rejects(pending, /connection closed/);
  await assert.rejects(requests.dispatch(input("b")), /connection closed/);
  assert.equal(sent.length, 1);
  assert.equal(requests.receive(result(sent[0], "late"), "a"), false);
});

test("a write survives journal reopen and only a verified receipt resolves it", async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "officedex-editor-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = () => new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  const store = open();
  store.append("a", { type: "session.created", payload: { title: "Edit", folderId: "folder" } });
  const sent = [];
  const requests = new EditorRequests(request => {
    assert.equal(open().read("a").at(-1).payload.callId, request.callId);
    sent.push(request);
  }, store.append.bind(store));
  const write = { ...input("a"), tool: "word.replaceSelection", args: { text: "updated" } };
  const pending = requests.dispatch(write);
  const receipt = result(sent[0], { saved: true });
  assert.equal(requests.receive(receipt, "b"), false);
  assert.equal(open().read("a").length, 2);
  assert.equal(requests.receive(receipt, "a"), true);
  assert.deepEqual(await pending, { saved: true });
  assert.deepEqual(open().read("a").at(-1).payload, { turnId: "turn-a", callId: sent[0].callId, result: receipt });
  await assert.rejects(requests.dispatch({ ...write, timeoutMs: 10 }), /unknown after timeout/);
  requests.close();
  const events = open().read("a");
  assert.deepEqual(events.map(e => e.type), [
    "session.created", "client_tool.requested", "client_tool.resolved", "client_tool.requested",
  ]);
  assert.deepEqual(events.at(-1).payload, {
    turnId: "turn-a", fileId: "file-a", name: write.tool, args: write.args, callId: sent[1].callId,
  });
});

test("journal failures prevent dispatch and prevent reporting success", async () => {
  const sent = [];
  let fail = true;
  const requests = new EditorRequests(request => sent.push(request), () => {
    if (fail) throw new Error("Disk full");
  });
  await assert.rejects(requests.dispatch(input("a")), /Disk full/);
  assert.equal(sent.length, 0);
  fail = false;
  const pending = requests.dispatch(input("a"));
  fail = true;
  assert.equal(requests.receive(result(sent[0], "done"), "a"), true);
  await assert.rejects(pending, /Disk full/);
  assert.equal(requests.receive(result(sent[0], "duplicate"), "a"), false);
});

test("slow changes and saves can finish within the Host deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  const requests = new EditorRequests(request => sent.push(request), () => {});
  for (const [tool, saves] of [["word.replaceSelection", 1], ["sheet.setData", 2]]) {
    const pending = requests.dispatch({ ...input("a"), tool, timeoutMs: editorRequestTimeoutMs(tool) });
    t.mock.timers.tick(25_000);
    for (let attempt = 0; attempt < saves; attempt++) t.mock.timers.tick(115_000);
    assert.equal(requests.receive(result(sent.at(-1), { saved: true }), "a"), true);
    assert.deepEqual(await pending, { saved: true });
  }
});
