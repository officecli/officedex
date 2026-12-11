import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { compactSession, estimateMessageTokens } from "../src/compaction.ts";
import { deriveModelMessages, projectUiTask } from "../src/projection.ts";
import { createSessionDisk } from "../src/session-disk.ts";
import { SessionStore } from "../src/session-store.ts";

const session = { type: "session.created", payload: { title: "Budget", folderId: "local" } };
const system = text => ({ type: "system.message", payload: { text } });
const user = (id, text, extra) => ({ type: "user.message", payload: { messageId: `u-${id}`, text, ...extra } });
const start = id => ({ type: "turn.start", payload: { turnId: id, messageId: `u-${id}` } });
const end = id => ({ type: "turn.end", payload: { turnId: id, outcome: "completed" } });
const assistant = (turnId, text, calls) => ({ type: "assistant.message", payload: { turnId, text, calls } });
const call = (callId, name = "read") => ({ callId, name, args: { sheet: "Budget" } });
const result = (turnId, callId, text) => ({ type: "tool.result", payload: { turnId, callId, text } });
const exchange = (id, prompt, answer) => [user(id, prompt), start(id), assistant(id, answer), end(id)];
const eventsFor = (...inputs) => inputs.map((input, index) =>
  ({ ...input, sessionId: "compaction", schemaVersion: 1, seq: index + 1, at: index }));
const big = word => word.repeat(1500);
const sum = messages => messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
const gate = {
  type: "gate.requested",
  payload: { turnId: "live", gateId: "gate", kind: "question",
    question: { id: "gate", text: "Which sheet?", options: [], allowFreeform: true } },
};

test("under budget returns the normal projection and reports the estimate", () => {
  const events = eventsFor(session, system("Preserve formulas"), ...exchange("t", "Add totals", "Totals added"));
  const messages = deriveModelMessages(events);
  assert.deepEqual(compactSession(events, { tokenBudget: sum(messages) }), {
    messages, beforeTokens: sum(messages), afterTokens: sum(messages), overBudget: false,
    offloadedImages: 0, prunedToolResults: 0,
  });
});

test("summarizes old settled turns and retains the latest instructions and recent history", () => {
  const instructions = "  Never overwrite\nexisting formulas.  ";
  const old = exchange("old", "Group rows by month", big("Details. "));
  const events = eventsFor(session, system(instructions), ...old, system("Keep currency as USD."),
    ...exchange("recent", "Use this format", "Format confirmed"), user("live", "Apply it"), start("live"));
  const options = { tokenBudget: 192, summaryTokenBudget: 80 };
  const compacted = compactSession(events, options);
  assert.equal(compacted.event.payload.throughSeq, 6);
  const summary = compacted.event.payload.summary;
  assert.match(summary, /Group rows by month/);
  assert.ok(estimateMessageTokens({ role: "assistant", content: summary }) <= options.summaryTokenBudget);
  assert.deepEqual(compacted.messages, [
    { role: "system", content: instructions },
    { role: "assistant", content: summary },
    { role: "system", content: "Keep currency as USD." },
    { role: "user", content: "Use this format" },
    { role: "assistant", content: "Format confirmed" },
    { role: "user", content: "Apply it" },
  ]);
  assert.equal(compacted.afterTokens, sum(compacted.messages));
  assert.ok(compacted.beforeTokens > options.tokenBudget);
  assert.equal(compacted.overBudget, false);
});

test("advancing compaction retains the authoritative previous summary verbatim", () => {
  const priorSummary = `${"Earlier decisions. ".repeat(14)}\nAlways use the fiscal calendar ending June 30.`;
  const events = eventsFor(session, system("Keep formulas intact."),
    ...exchange("old", "Make a report", "Report created"),
    ...exchange("completed", "Add a totals row", big("Totals added. ")),
    { type: "compaction.applied", payload: { throughSeq: 6, summary: "Superseded summary" } },
    { type: "compaction.applied", payload: { throughSeq: 6, summary: priorSummary } },
    user("live", "Apply the same rules"), start("live"));
  assert.ok(!JSON.stringify(events.filter(event => event.type !== "compaction.applied")).includes("June 30"));
  const options = { tokenBudget: 240, keepRecentTurns: 1, summaryTokenBudget: 160 };
  const compacted = compactSession(events, options);
  assert.equal(compacted.event.payload.throughSeq, 10);
  assert.ok(compacted.event.payload.summary.startsWith(priorSummary + "\n"));
  assert.match(compacted.event.payload.summary, /Add a totals row/);
  assert.doesNotMatch(compacted.event.payload.summary, /Superseded summary|Make a report/);
  assert.equal(compacted.overBudget, false);
  const replay = JSON.parse(JSON.stringify(eventsFor(...events, compacted.event)));
  assert.deepEqual(compactSession(replay, options).messages, compacted.messages);
  assert.equal(compactSession(replay, options).event, undefined);
  const underBudget = compactSession(events, { ...options, tokenBudget: sum(deriveModelMessages(events)) });
  assert.deepEqual(underBudget.messages, deriveModelMessages(events));
  assert.equal(underBudget.event, undefined);
  const summaryCap = estimateMessageTokens({ role: "assistant", content: priorSummary });
  const withoutRoomToAdvance = compactSession(events, { ...options, summaryTokenBudget: summaryCap });
  assert.equal(withoutRoomToAdvance.event, undefined);
  assert.equal(withoutRoomToAdvance.overBudget, true);
  assert.deepEqual(withoutRoomToAdvance.messages, deriveModelMessages(events));
});

test("offloads older images from the request while preserving other attachments and active images", () => {
  const image = { fileId: "old-image", name: "before.PNG" };
  const pdf = { fileId: "pdf", name: "spec.pdf", mimeType: "application/pdf" };
  const liveImage = { fileId: "live-image", name: "after", mimeType: "image/png" };
  const reference = { fileId: "pdf", label: "selection", text: "A1" };
  const events = eventsFor(session, user("old", "Before", { attachments: [image, pdf], mentions: ["pdf"], reference }),
    start("old"), assistant("old", "Compared"), end("old"), user("live", "After", { attachments: [liveImage] }),
    start("live"), { type: "turn.intervene", payload: { turnId: "live", text: "Compare side by side" } });
  const original = structuredClone(events);
  const compacted = compactSession(events, { tokenBudget: 1400 });
  assert.equal(compacted.overBudget, false);
  assert.equal(compacted.event, undefined);
  assert.equal(compacted.offloadedImages, 1);
  assert.match(compacted.messages[0].content, /"fileId":"old-image"/);
  assert.deepEqual(compacted.messages[0].attachments, [pdf]);
  assert.deepEqual(compacted.messages[0].mentions, ["pdf"]);
  assert.deepEqual(compacted.messages[0].reference, reference);
  assert.deepEqual(compacted.messages[2].attachments, [liveImage]);
  assert.deepEqual(events, original);
});

test("prunes tool results oldest first while retaining every call and result in provider order", () => {
  const a = call("a");
  const b = call("b", "inspect");
  const size = big("Column data. ");
  const events = eventsFor(session, user("live", "Read sheet"), start("live"),
    assistant("live", "Inspecting", [a, b]), result("live", "b", size), result("live", "a", size));
  const compacted = compactSession(events, { tokenBudget: 600, estimateTokens: message => Math.ceil(message.content.length / 40) });
  assert.equal(compacted.overBudget, false);
  assert.equal(compacted.prunedToolResults, 1);
  assert.deepEqual(compacted.messages[1].calls, [a, b]);
  assert.match(compacted.messages[2].content, /Full result recorded in the session/);
  assert.deepEqual(compacted.messages.slice(2).map(message => message.callId), ["a", "b"]);
  assert.equal(compacted.messages[3].content, size);
  assert.equal(deriveModelMessages(events)[2].content, size);
});

test("does not compact across an interleaved live turn or a late tool result", () => {
  const a = call("a");
  const events = eventsFor(session, ...exchange("safe", "Use USD", big("Old. ")),
    user("late", "Read report"), start("late"), assistant("late", "Reading", [a]), end("late"),
    user("live", "Keep these notes"), start("live"), result("late", "a", "No issues"), gate);
  const compacted = compactSession(events, { tokenBudget: 180, keepRecentTurns: 0, summaryTokenBudget: 48 });
  assert.equal(compacted.event.payload.throughSeq, 5);
  assert.deepEqual(compacted.messages.slice(-4).map(message => message.role), ["user", "assistant", "tool", "user"]);
  assert.equal(compacted.messages.at(-2).callId, "a");
  assert.equal(compacted.overBudget, false);
});

test("reports an impossible budget while keeping system and live messages verbatim", () => {
  const events = eventsFor(session, system(big("Required.")), user("live", big("Current.")), start("live"), gate);
  const compacted = compactSession(events, { tokenBudget: 32, keepRecentTurns: 0 });
  assert.equal(compacted.overBudget, true);
  assert.equal(compacted.event, undefined);
  assert.equal(compacted.afterTokens, compacted.beforeTokens);
  assert.deepEqual(compacted.messages, deriveModelMessages(events));
  assert.throws(() => compactSession(events, { tokenBudget: 0 }), RangeError);
  assert.throws(() => compactSession(events, { tokenBudget: 32, estimateTokens: () => NaN }), RangeError);
});

test("reopening the append-only journal restores the same context, pending gate, and queued input", t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-compaction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  const log = path.join(root, "case", "session.v1.jsonl");
  const queuedImage = { fileId: "queued-image", name: "queue.png" };
  for (const input of [session, system("Use USD"), ...exchange("old", "Make a budget", big("Budget notes. ")),
    user("live", "Update it"), start("live"), gate, user("queued", "After this", { attachments: [queuedImage] })]) {
    store.append("case", input);
  }
  const diskBefore = fs.readFileSync(log);
  const events = store.read("case");
  const options = { tokenBudget: 130, keepRecentTurns: 1 };
  const compacted = compactSession(events, options);
  assert.equal(compacted.overBudget, false);
  assert.ok(compacted.event);
  assert.deepEqual(fs.readFileSync(log), diskBefore);
  store.append("case", compacted.event, events.length);
  assert.deepEqual(fs.readFileSync(log).subarray(0, diskBefore.length), diskBefore);

  const restarted = new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  const replay = restarted.read("case");
  const restored = compactSession(replay, options);
  assert.equal(restored.event, undefined);
  assert.deepEqual(restored.messages, compacted.messages);
  assert.equal(replay.at(-1).seq, events.at(-1).seq + 1);
  assert.deepEqual(projectUiTask(replay), { ...projectUiTask(events), journalSeq: replay.at(-1).seq });
  assert.equal(projectUiTask(replay).question.id, "gate");
  assert.ok(!restored.messages.some(message => message.content === "After this"));
  restarted.append("case", { type: "gate.resolved", payload: { turnId: "live", gateId: "gate", answer: "Sheet 2" } });
  restarted.append("case", end("live"));
  restarted.append("case", start("queued"));
  const continued = compactSession(restarted.read("case"), { ...options, tokenBudget: 1400 });
  assert.deepEqual(continued.messages.at(-1), {
    role: "user", content: "After this", attachments: [queuedImage],
  });
  assert.deepEqual(continued.messages.at(-2), { role: "user", content: "Sheet 2" });
});

test("protectActiveTurn prunes older settled tool results before touching active turn tool results", () => {
  const oldCall = call("old-call", "inspect");
  const liveCall = call("live-call", "inspect");
  const bigOld = big("Old data. ");
  const bigLive = "Current slide geometry: x=100, y=200, text='Q4 Revenue'";
  const events = eventsFor(
    session,
    user("old", "Inspect old"), start("old"), assistant("old", "Reading old", [oldCall]), result("old", "old-call", bigOld), end("old"),
    user("live", "Inspect current"), start("live"), assistant("live", "Reading live", [liveCall]), result("live", "live-call", bigLive),
  );
  const compacted = compactSession(events, {
    tokenBudget: 80,
    keepRecentTurns: 2,
    protectActiveTurn: true,
    estimateTokens: m => Math.ceil(m.content.length / 4),
  });
  const oldTool = compacted.messages.find(m => m.role === "tool" && m.callId === "old-call");
  const liveTool = compacted.messages.find(m => m.role === "tool" && m.callId === "live-call");
  assert.match(oldTool.content, /Tool output shortened/);
  assert.equal(liveTool.content, bigLive);
});
