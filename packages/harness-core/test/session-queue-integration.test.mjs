import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createSessionDisk } from "../src/session-disk.ts";
import { SessionStore } from "../src/session-store.ts";
import { SessionQueue } from "../src/queue.ts";
import { deriveModelMessages, projectUiTask } from "../src/projection.ts";
import { claimRecovery, recoveryForTurn } from "../src/document-state.ts";
import { removeQueuedMessage, submitSessionInput } from "../src/session-input.ts";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-v2-dev-queue-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const connect = () => new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  const store = connect();
  store.append("s", { type: "session.created", payload: { title: "Deck", folderId: "local" } });
  const send = (id, text) => store.append("s", { type: "user.message", payload: { messageId: id, text } });
  return { connect, store, send };
}

test("a reply to a blocking outline gate is durable and idempotent", t => {
  const { connect, store, send } = fixture(t);
  send("m", "build deck");
  store.append("s", { type: "turn.start", payload: { turnId: "t", messageId: "m", documentType: "pptx" } });
  store.append("s", { type: "gate.requested", payload: { turnId: "t", gateId: "outline", kind: "pptx_outline_gate",
    question: { id: "outline", text: "Review", options: [{ id: "approve", label: "Continue" }], allowFreeform: false } } });
  assert.deepEqual(submitSessionInput(store, "s", { messageId: "free", text: "another request" }), { kind: "choose-option", gateId: "outline" });
  const reply = { messageId: "answer-id", gateId: "outline", optionId: "approve", text: "",
    outline: [{ slide: 3, title: "Reordered" }, { slide: 1, title: "Last" }] };
  const accepted = submitSessionInput(store, "s", reply);
  assert.deepEqual(submitSessionInput(connect(), "s", reply), accepted);
  assert.throws(() => submitSessionInput(connect(), "s", { ...reply, outline: [] }), /different gate reply/);
  const events = connect().read("s");
  assert.equal(events.filter(e => e.type === "turn.start").length, 1);
  assert.equal(events.filter(e => e.type === "user.message").length, 1);
  assert.equal(events.filter(e => e.type === "gate.resolved").length, 1);
  assert.deepEqual(projectUiTask(events).outline.map(p => p.title), ["Reordered", "Last"]);
  assert.throws(() => submitSessionInput(store, "s", { ...reply, messageId: "stale" }), /No matching open gate/);
});

test("idempotency accepts the same request and rejects another prompt using its ID", t => {
  const { store, connect } = fixture(t);
  const input = { messageId: "req", text: "one", attachments: [{ fileId: "f", name: "Q3.xlsx" }] };
  const first = submitSessionInput(store, "s", input);
  assert.deepEqual(submitSessionInput(connect(), "s", input), first);
  assert.throws(() => submitSessionInput(connect(), "s", { ...input, text: "two" }), /different input/);
  assert.equal(store.read("s").length, 2);
});

test("removing a restored queue item survives another restart without changing a started turn", t => {
  const { connect, store, send } = fixture(t);
  send("a", "first");
  store.append("s", { type: "turn.start", payload: { turnId: "t", messageId: "a" } });
  send("b", "withdrawn");
  assert.equal(removeQueuedMessage(connect(), "s", "a"), false);
  assert.equal(removeQueuedMessage(connect(), "s", "b"), true);
  assert.equal(removeQueuedMessage(connect(), "s", "b"), false);
  const events = connect().read("s");
  assert.deepEqual(projectUiTask(events).queued, []);
  assert.deepEqual(projectUiTask(events).messages.map(m => m.text), ["first"]);
  assert.deepEqual(deriveModelMessages(events).map(m => m.content), ["first"]);
  assert.equal(new SessionQueue(events).next(events, "continue").reason, "empty");
});

test("competing dispatchers cannot both claim one request before contacting a provider", t => {
  const { store, connect, send } = fixture(t);
  const other = connect();
  const first = new SessionQueue(store.read("s"));
  const second = new SessionQueue(other.read("s"));
  send("a", "prepare slides");
  // Interleave the second claim after the first read and before its append.
  const classify = () => {
    assert.deepEqual(second.claimNext(other, "s", "live", "winner", () => "pptx"),
      { kind: "start", turnId: "winner", seq: 3, message: { messageId: "a", text: "prepare slides" } });
    return "pptx";
  };
  assert.throws(() => first.claimNext(store, "s", "live", "loser", classify), /revision conflict/i);
  assert.equal(first.claimNext(store, "s", "live", "loser", () => "pptx").reason, "empty");
  const journal = other.read("s");
  assert.equal(projectUiTask(journal).id, "winner");
  assert.deepEqual(deriveModelMessages(journal), [{ role: "user", content: "prepare slides" }]);
});

test("reopening a queue after process restart requires Continue before the next claim", t => {
  const { connect, store, send } = fixture(t);
  const live = new SessionQueue(store.read("s"));
  send("a", "first");
  live.claimNext(store, "s", "live", "t1", () => "docx");
  send("b", "queued");
  store.append("s", { type: "turn.end", payload: { turnId: "t1", outcome: "completed" } });
  const reopened = connect();
  const restored = new SessionQueue(reopened.read("s"));
  send("c", "new request");
  const before = reopened.read("s");
  const failIfClassified = () => assert.fail("a held request cannot trigger model classification");
  assert.equal(restored.claimNext(reopened, "s", "live", "t2", failIfClassified).reason, "restored");
  assert.deepEqual(reopened.read("s"), before);
  assert.equal(restored.claimNext(reopened, "s", "continue", "t2", () => "xlsx").message.messageId, "b");
  assert.equal(projectUiTask(store.read("s")).documentType, "xlsx");
});

test("a reopened deck shows the proposed outline before approval and retains its failed checkpoint", t => {
  const { connect, store, send } = fixture(t);
  const append = (type, payload) => store.append("s", { type, payload: { turnId: "deck", ...payload } });
  send("a", "prepare slides");
  append("turn.start", { messageId: "a", documentType: "pptx", sourceFile: "Q3.xlsx", template: "Quarterly.pptx", resume_images: false });
  const outline = [{ slide: 1, title: "Positioning", state: "ready" }, { slide: 2, title: "Timeline", state: "repairing" }];
  append("gate.requested", { gateId: "plan", kind: "pptx_outline_gate", outline,
    question: { id: "plan", text: "Review", options: [{ id: "approve", label: "Start" }], allowFreeform: false } });
  const before = projectUiTask(connect().read("s"));
  assert.deepEqual(before.outline, outline);
  assert.equal(before.question.id, "plan");
  append("gate.resolved", { gateId: "plan", answer: "" });
  append("turn.end", { outcome: "failed", checkpoint: { path: "run/checkpoint.json", retryable: true } });
  const recovered = projectUiTask(connect().read("s"));
  assert.deepEqual(recovered.outline.map(page => page.state), ["ready", "failed"]);
  assert.deepEqual(recovered.recovery, { readyPages: 1, totalPages: 2 });
  const resumed = claimRecovery(connect(), "s", "deck", "deck-retry");
  assert.equal(resumed.resume_checkpoint, "run/checkpoint.json");
  assert.deepEqual(projectUiTask(store.read("s")).outline.map(page => page.state), ["ready", "queued"]);
  assert.throws(() => claimRecovery(store, "s", "deck", "another-retry"), /already claimed/);
});

test("a failed batch member does not erase successful members on retry or restart", t => {
  const { connect, store, send } = fixture(t);
  const files = [{ fileId: "a", name: "a.docx" }, { fileId: "b", name: "b.xlsx" }];
  send("m", "fix both");
  const append = (type, payload) => store.append("s", { type, payload: { turnId: "batch", ...payload } });
  append("turn.start", { messageId: "m", batch: files });
  for (const file of files) {
    append("step.start", { stepId: file.fileId, fileId: file.fileId, label: file.name });
    append("step.end", { stepId: file.fileId, item: { fileId: file.fileId, status: file.fileId === "a" ? "failed" : "completed" } });
  }
  append("turn.end", { outcome: "completed" });
  const initial = projectUiTask(connect().read("s"));
  assert.equal(initial.outcome, "partial");
  assert.deepEqual(initial.batch.map(item => item.status), ["failed", "completed"]);
  append("turn.start", { turnId: "retry", messageId: "m", retryOf: "batch" });
  const retry = projectUiTask(connect().read("s"));
  assert.deepEqual(retry.batch.map(item => item.status), ["queued", "completed"]);
  assert.equal(retry.messages.length, 1);
});

for (const [label, terminal, canResume] of [
  ["checkpoint reported only by progress", {}, true],
  ["worker supplies final checkpoint", { checkpoint: { retryable: true, path: "final.json", readyPages: 8, totalPages: 10 } }, true],
  ["worker retracts its checkpoint", { checkpoint: null }, false],
  ["worker marks failure not retryable", { checkpoint: { retryable: false, path: "final.json" } }, false],
]) {
  test(`PPT resume after reload: ${label}`, t => {
    const { connect, store, send } = fixture(t);
    send("m", "Quarterly review");
    store.append("s", { type: "turn.start", payload: { turnId: "t", messageId: "m", documentType: "pptx",
      sourceFile: "Q3.xlsx", template: "Quarterly.pptx", resume_images: false } });
    store.append("s", { type: "step.end", payload: { stepId: "plan.expand", turnId: "t",
      checkpoint: { path: "progress.json", retryable: true } } });
    store.append("s", { type: "turn.end", payload: { turnId: "t", outcome: "failed", ...terminal } });
    const journal = connect().read("s");
    const descriptor = recoveryForTurn(journal, "t");
    const task = projectUiTask(journal);
    assert.equal(Boolean(descriptor), canResume);
    assert.equal(Boolean(task.recovery), canResume);
    if (canResume) {
      assert.deepEqual(descriptor.request, { prompt: "Quarterly review", sourceFile: "Q3.xlsx",
        template: "Quarterly.pptx", resume_images: false, resume_checkpoint: terminal.checkpoint?.path ?? "progress.json" });
      if (terminal.checkpoint) {
        assert.equal(task.outcome, "partial");
        assert.deepEqual(task.recovery, { readyPages: 8, totalPages: 10 });
      }
    }
  });
}

test("only a saved edit receipt produces an applied-change card after restart", t => {
  const { connect, store, send } = fixture(t);
  const proposal = { id: "edit", targetFileId: "a", summary: "Fixed typo", applied: true, confirmed: true, undoable: true };
  for (const edit of [{ status: "no-changes" }, { status: "unsaved", editorChanged: true, reason: "disk full" },
    { status: "saved", suggestion: proposal }]) {
    const id = edit.status;
    send(id, "fix typo");
    store.append("s", { type: "turn.start", payload: { turnId: id, messageId: id } });
    store.append("s", { type: "turn.end", payload: { turnId: id, outcome: "completed", edit } });
    const view = projectUiTask(connect().read("s"));
    assert.deepEqual(view.suggestion, edit.status === "saved" ? proposal : null);
    assert.equal(view.noChanges === true, edit.status === "no-changes");
    if (edit.status === "unsaved") assert.deepEqual([view.outcome, view.error], ["failed", "disk full"]);
  }
});
