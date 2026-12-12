import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelActiveTurns, makeBatch, nextBatchItem, SessionQueue, retryBatch, routeGateAnswer } from "../src/queue.ts";

const msg = id => ({ type: "user.message", payload: { messageId: id, text: id } });
const start = (id, documentType = "docx") => ({ type: "turn.start", payload: { turnId: id, messageId: id, documentType } });
const end = (id, outcome) => ({ type: "turn.end", payload: { turnId: id, outcome } });

test("a restored queue waits for Continue, even after a completed or failed turn", () => {
  for (const outcome of ["completed", "failed"]) {
    const events = [msg("a"), start("a"), msg("b"), end("a", outcome)];
    const restored = new SessionQueue(events);
    assert.equal(restored.next(events, "live").reason, "restored");
    const later = [...events, msg("c")];
    assert.equal(restored.next(later, "live").reason, "restored");
    assert.equal(restored.next(later, "continue").message.messageId, "b");
    assert.equal(new SessionQueue([]).next(events, "live").message.messageId, "b");
  }
});
test("busy document sessions serialize messages and cancellation holds the tail", () => {
  const busy = [msg("a"), start("a"), msg("b")];
  const runtime = new SessionQueue([]);
  assert.equal(runtime.next(busy, "live").reason, "busy");
  const stopped = [...busy, end("a", "stopped")];
  assert.equal(runtime.next(stopped, "live").reason, "stopped");
  assert.equal(runtime.next(stopped, "continue").message.messageId, "b");
});
test("image series allow at most four active turns and cancel together", () => {
  const three = ["a", "b", "c"].flatMap(id => [msg(id), start(id, "img")]);
  const runtime = new SessionQueue([]);
  assert.equal(runtime.next([...three, msg("d")], "live", () => "image").kind, "start");
  assert.equal(runtime.next([...three, msg("d")], "live").reason, "busy");
  const four = [...three, msg("d"), start("d", "img"), msg("e")];
  assert.equal(runtime.next(four, "live", () => "image").reason, "busy");
  assert.deepEqual(cancelActiveTurns(four, "b"), ["a", "b", "c", "d"]);
});
test("a blocked gate receives a valid answer before another turn is eligible", () => {
  const question = { id: "q", options: [{ id: "approve", label: "Start" }], allowFreeform: false };
  const log = [msg("a"), start("a"), { type: "gate.requested", payload: { turnId: "a", gateId: "q", question } }, msg("b")];
  assert.equal(new SessionQueue([]).next(log, "continue").reason, "gate");
  assert.equal(routeGateAnswer(question, { text: "another prompt" }).kind, "choose-option");
  assert.equal(routeGateAnswer(question, { optionId: "unknown" }).kind, "choose-option");
  assert.equal(routeGateAnswer(question, { optionId: "approve" }).optionId, "approve");
  assert.equal(routeGateAnswer({ ...question, allowFreeform: true }, { text: "  proceed  " }).text, "proceed");
});
test("batches deduplicate editable files, continue after failure and retry unfinished items", () => {
  const files = ["a.docx", "b.pptx", "c.xlsx", "x.png", "a.docx"].map(name => ({ fileId: name, name }));
  const batch = makeBatch(files);
  assert.deepEqual(batch.map(i => i.name), ["a.docx", "b.pptx", "c.xlsx"]);
  batch[0].status = "failed";
  assert.equal(nextBatchItem(batch).name, "b.pptx");
  batch[1].status = "running";
  assert.equal(nextBatchItem(batch), undefined);
  assert.throws(() => retryBatch(batch), /running/);
  batch[1].status = "completed";
  assert.deepEqual(retryBatch(batch).map(item => item.status), ["queued", "completed", "queued"]);
  assert.equal(batch[0].status, "failed");
});
