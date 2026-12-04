import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedPages, hasDrawingContent, outlineAnswer, outlineForRetry, outlineReviewQuestion, settleOutline } from "../src/outline.ts";
import { projectUiTask } from "../src/projection.ts";

test("approved pages retain edited titles and order; omitted pages stay deleted", () => {
  const edited = [{ slide: 3, title: "Results" }, { slide: 1, title: "Next steps" }];
  const answer = outlineAnswer(edited);
  assert.deepEqual(JSON.parse(answer).sections, [{ id: "3", slide: 1, title: "Results" }, { id: "1", slide: 2, title: "Next steps" }]);
  const question = outlineReviewQuestion("plan", { text: "Review your outline", approve: "Start" });
  assert.equal(question.allowFreeform, false);
  const events = [
    ["session.created", { title: "Deck", folderId: "folder" }],
    ["user.message", { messageId: "m", text: "Prepare slides" }],
    ["turn.start", { turnId: "t", messageId: "m", documentType: "pptx" }],
    ["gate.requested", { turnId: "t", kind: "pptx_outline_gate", gateId: "plan", question }],
    ["gate.resolved", { turnId: "t", gateId: "plan", answer }],
    ["turn.end", { turnId: "t", outcome: "completed" }],
  ].map(([type, payload], i) => ({ type, payload, at: i, seq: i + 1, sessionId: "s", schemaVersion: 1 }));
  assert.deepEqual(outlineForRetry(events, "s", "Prepare slides"), approvedPages(answer));
  assert.equal(outlineForRetry(events, "other", "Prepare slides"), undefined);
  assert.equal(outlineForRetry(events, "s", "different prompt"), undefined);
  assert.deepEqual(projectUiTask(events).outline.map(p => [p.title, p.state]), [["Results", "ready"], ["Next steps", "ready"]]);
  const retryGate = [
    ["turn.start", { turnId: "retry", retryOf: "t", messageId: "m", documentType: "pptx" }],
    ["gate.requested", { turnId: "retry", kind: "pptx_outline_gate", gateId: "new-plan", question,
      outline: [{ slide: 1, title: "Unedited worker outline", state: "queued" }] }],
  ].map(([type, payload], i) => ({ type, payload, sessionId: "s", seq: events.length + i + 1, at: 7 + i }));
  assert.deepEqual(projectUiTask([...events, ...retryGate]).outline.map(page => page.title), ["Results", "Next steps"]);
  assert.equal(outlineAnswer(), "");
});

test("failed and stopped turns settle outstanding pages without drawing an outline", () => {
  const pages = ["ready", "generating", "repairing", "queued"].map((state, i) => ({ slide: i + 1, title: String(i), state }));
  assert.deepEqual(settleOutline(pages, "failed").map(p => p.state), ["ready", "failed", "failed", "canceled"]);
  assert.deepEqual(settleOutline(pages, "stopped").map(p => p.state), ["ready", "canceled", "canceled", "canceled"]);
  assert.equal(hasDrawingContent([{ op: "slide.begin" }, { op: "outline" }]), false);
  for (const op of ["shape.add", "diagram.add", "slide.svg"]) assert.equal(hasDrawingContent([{ op }]), true);
});
