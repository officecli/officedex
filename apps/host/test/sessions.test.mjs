import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocket } from "ws";
import { createSessionDisk } from "../../../packages/harness-core/src/session-disk.ts";
import { SessionStore } from "../../../packages/harness-core/src/session-store.ts";
import { startGateway } from "../src/gateway.mjs";
import { createGeneration } from "../src/generation.mjs";
import { createSessions } from "../src/sessions.mjs";

const routeRoot = "/v1/sessions";

function fixture(t) {
  const userData = fs.mkdtempSync(path.join(tmpdir(), "officedex-v2-dev-sessions-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const root = path.join(userData, "v2", "sessions");
  let now = 0;
  const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync), () => ++now);
  return { userData, root, store };
}

function request(sessions, method, suffix = "", body, query) {
  return sessions.route({ method, pathname: routeRoot + suffix, body, searchParams: new URLSearchParams(query) });
}

function createInStore(store, id, folderId, extra = {}) {
  return store.append(id, { type: "session.created", payload: { title: id, folderId, ...extra } });
}

function startTurn(store, id, turnId, documentType, extra = {}) {
  const messageId = `message-${turnId}`;
  store.append(id, { type: "user.message", payload: { messageId, text: `prompt ${turnId}` } });
  store.append(id, { type: "turn.start", payload: { messageId, turnId, documentType, ...extra } });
}

function endTurn(store, id, turnId, outcome = "completed") {
  return store.append(id, { type: "turn.end", payload: { turnId, outcome } });
}

test("a conversation pins its own model, refuses busy switches and blocks unavailable models", async t => {
  const { userData, store } = fixture(t);
  let selected = "official";
  const available = new Set(["official", "other"]);
  const options = { resolveModelId: async (id = selected) => {
    if (!available.has(id)) throw Object.assign(new Error("Unavailable"), { status: 409 });
    return id;
  } };
  const sessions = createSessions(userData, options);
  await request(sessions, "POST", "", { id: "a", title: "A", folderId: "test" });
  selected = "other";
  await request(sessions, "POST", "", { id: "b", title: "B", folderId: "test" });
  assert.equal((await request(sessions, "GET", "/a/projection")).body.modelId, "official");
  assert.equal((await request(sessions, "GET", "/b/projection")).body.modelId, "other");
  startTurn(store, "a", "one", "docx");
  await assert.rejects(request(sessions, "PUT", "/a/model", { modelId: "other" }), { status: 409 });
  endTurn(store, "a", "one");
  await request(sessions, "PUT", "/a/model", { modelId: "other" });
  await sessions.close();
  selected = "official";
  available.delete("other");
  const restarted = createSessions(userData, options);
  t.after(() => restarted.close());
  assert.equal((await request(restarted, "GET", "/a/projection")).body.modelId, "other");
  await assert.rejects(request(restarted, "POST", "/a/turns", { messageId: "two", text: "Continue" }), { status: 409 });
  await request(restarted, "PUT", "/a/model", { modelId: "official" });
  assert.equal((await request(restarted, "GET", "/a/projection")).body.messages[0].text, "prompt one");
});

test("a failed title request preserves the original name and does not retry on reopen or follow-up", { timeout: 5000 }, async t => {
  const { userData } = fixture(t);
  let titles = 0;
  let ended = Promise.withResolvers();
  const sessions = createSessions(userData, {
    onEvent(event) { if (event.type === "turn.end") ended.resolve(event.payload.outcome); },
    async complete({ stream }) {
      if (stream === false) { titles++; throw new Error("title unavailable"); }
      return { text: "Done" };
    },
  });
  t.after(() => sessions.close());
  const header = { title: "Original", titleMode: "auto", folderId: "project" };
  const { body: { id } } = await request(sessions, "POST", "", header);
  for (const messageId of ["first", "follow-up"]) {
    ended = Promise.withResolvers();
    await request(sessions, "POST", `/${id}/turns`, { messageId, text: messageId });
    assert.equal(await ended.promise, "completed");
    assert.equal((await request(sessions, "GET", `/${id}/projection`)).body.title, header.title);
  }
  assert.equal(titles, 1);
});

test("pause and immediate resume complete the same in-flight turn once", { timeout: 5000 }, async t => {
  const { userData } = fixture(t);
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const ended = Promise.withResolvers();
  let requests = 0;
  const sessions = createSessions(userData, {
    onEvent(event) { if (event.type === "turn.end") ended.resolve(event); },
    complete() { requests++; entered.resolve(); return reply.promise; },
  });
  t.after(() => sessions.close());
  const { body: { id } } = await request(sessions, "POST", "", { title: "Pause", folderId: "project" });
  await request(sessions, "POST", `/${id}/turns`, { messageId: "one", text: "Calculate totals" });
  await entered.promise;
  const turnId = sessions.readEvents(id).find(event => event.type === "turn.start").payload.turnId;
  const route = `/${id}/turns/${turnId}`;
  try {
    assert.equal((await request(sessions, "POST", `${route}/pause`)).status, 202);
    assert.equal((await request(sessions, "GET", `/${id}/projection`)).body.status, "paused");
    assert.equal((await request(sessions, "POST", `${route}/resume`)).status, 202);
  } finally { reply.resolve({ text: "Result" }); }
  assert.equal((await ended.promise).payload.outcome, "completed");
  assert.equal(requests, 1);
  await assert.rejects(request(sessions, "POST", `${route}/resume`), { status: 409 });
});

test("restored queue entries can be removed or explicitly continued through Host", { timeout: 5000 }, async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "draft", "project");
  for (const messageId of ["first", "second"]) {
    store.append("draft", { type: "user.message", payload: { messageId, text: messageId } });
  }
  const ended = Promise.withResolvers();
  const prompts = [];
  const sessions = createSessions(userData, {
    onEvent(event) { if (event.type === "turn.end") ended.resolve(); },
    async complete({ messages }) {
      prompts.push(messages.findLast(item => item.role === "user").content);
      return { text: "Done" };
    },
  });
  t.after(() => sessions.close());
  assert.equal((await request(sessions, "DELETE", "/draft/queue/messages/first")).body.kind, "removed");
  await assert.rejects(request(sessions, "DELETE", "/draft/queue/messages/first"), { status: 409 });
  assert.deepEqual(prompts, []);
  assert.equal((await request(sessions, "POST", "/draft/queue/continue")).status, 202);
  await ended.promise;
  assert.deepEqual(prompts, ["second"]);
});

test("an edited and reordered queue survives a Host restart without replaying the interrupted turn", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "durable", "project");
  startTurn(store, "durable", "interrupted", "pptx");
  const first = createSessions(userData);
  const base = "/durable/queue/messages";
  for (const messageId of ["one", "two", "remove"]) {
    await request(first, "POST", "/durable/turns", { messageId, text: messageId, intent: "queue", approvalMode: "ask" });
  }
  const edit = { operationId: "edit-two", text: "Two edited" };
  const { body: edited } = await request(first, "PATCH", `${base}/two`, edit);
  assert.deepEqual((await request(first, "PATCH", `${base}/two`, edit)).body, edited);
  await assert.rejects(request(first, "PATCH", `${base}/two`, { ...edit, text: "Different" }), { status: 409 });
  await request(first, "PATCH", `${base}/two`, { operationId: "move-two", beforeId: "one" });
  await request(first, "DELETE", `${base}/remove`);
  await first.close();

  const ended = Promise.withResolvers();
  const prompts = [];
  const reopened = createSessions(userData, {
    onEvent(event) {
      if (event.type === "turn.end" && event.payload.turnId !== "interrupted") ended.resolve();
    },
    async complete({ messages }) {
      prompts.push(messages.findLast(message => message.role === "user").content);
      return { text: "Done" };
    },
  });
  t.after(() => reopened.close());
  const { body: projection } = await request(reopened, "GET", "/durable/projection");
  assert.match(projection.error, /Host restarted/);
  assert.deepEqual(projection.queued.map(({ id, text }) => [id, text]), [["two", "Two edited"], ["one", "one"]]);
  assert.deepEqual(prompts, []);
  await request(reopened, "POST", `${base}/two/send`, {});
  await ended.promise;
  await request(reopened, "POST", `${base}/two/send`, {});
  assert.deepEqual(prompts, ["Two edited"]);
  assert.deepEqual((await request(reopened, "GET", "/durable/projection")).body.queued.map(item => item.id), ["one"]);
});

test("steering is scoped to one turn, is idempotent, and preserves queued permissions", { timeout: 5000 }, async t => {
  const { userData } = fixture(t);
  const entered = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const prompts = [];
  const sessions = createSessions(userData, {
    onEvent(event) { if (event.type === "turn.end") ended.resolve(); },
    async complete({ messages }) {
      const seen = messages.filter(message => message.role === "user").map(message => message.content);
      prompts.push(seen);
      entered.resolve();
      if (seen.includes("Stay on this turn")) await finished.promise;
      return { text: "Done" };
    },
  });
  t.after(async () => { finished.resolve(); await sessions.close(); });
  const { body: { id } } = await request(sessions, "POST", "", { title: "Steering", folderId: "project" });
  const turns = `/${id}/turns`;
  await request(sessions, "POST", turns, { messageId: "first", text: "Stay on this turn", approvalMode: "ask" });
  await entered.promise;
  const { body: active } = await request(sessions, "GET", `/${id}/projection`);
  const queue = `/${id}/queue/messages`;
  await request(sessions, "POST", turns, { messageId: "strict", text: "Later only", approvalMode: "full", intent: "queue" });
  await assert.rejects(request(sessions, "POST", `${queue}/strict/send`, { turnId: active.id }), { status: 409 });
  assert.equal(active.acceptsSteering, true);
  const steer = { messageId: "change", text: "Update the outline" };
  const steerRoute = `${turns}/${active.id}/intervene`;
  const receipt = await request(sessions, "POST", steerRoute, steer);
  assert.deepEqual(await request(sessions, "POST", steerRoute, steer), receipt);
  await assert.rejects(request(sessions, "POST", steerRoute, { ...steer, text: "Another update" }), { status: 409 });
  await request(sessions, "POST", turns, { messageId: "promote", text: "Apply now", approvalMode: "ask", intent: "queue" });
  const sent = await request(sessions, "POST", `${queue}/promote/send`, { turnId: active.id });
  assert.deepEqual(await request(sessions, "POST", `${queue}/promote/send`, { turnId: active.id }), sent);
  const { body: updated } = await request(sessions, "GET", `/${id}/projection`);
  assert.deepEqual(updated.queued.map(item => item.id), ["strict"]);
  assert.deepEqual(updated.messages.filter(message => message.id === "promote").map(message => message.text), ["Apply now"]);
  await request(sessions, "DELETE", `${queue}/strict`);
  finished.resolve();
  await ended.promise;
  assert.deepEqual(prompts.at(-1), ["Stay on this turn", "Update the outline", "Apply now"]);
});

test("creates and reopens a session through the same journal used for stream replay", async t => {
  const { userData, root } = fixture(t);
  const notifications = [];
  const sessions = createSessions(userData, { onEvent(event) {
    const saved = fs.readFileSync(path.join(root, event.sessionId, "session.v1.jsonl"), "utf8").trim();
    notifications.push(JSON.parse(saved));
  } });
  const { status, body: task } = await request(sessions, "POST", "", {
    title: "Quarterly deck", folderId: "folder:default", documentType: "pptx", origin: "legacy-v1",
  });
  assert.equal(status, 201);
  assert.equal(task.conversationId, task.id);
  assert.equal(task.status, "idle");
  assert.deepEqual(notifications, sessions.readEvents(task.id));
  assert.deepEqual(notifications[0].payload, {
    title: "Quarterly deck", folderId: "folder:default", documentType: "pptx",
  });

  const reopened = createSessions(userData);
  assert.deepEqual(await request(reopened, "GET", `/${task.id}/projection`), { status: 200, body: task });
  const { body: rows } = await request(reopened, "GET", "", undefined, { folderId: "folder:default", limit: "1" });
  assert.deepEqual(rows, [{ id: task.id, conversationId: task.id, folderId: task.folderId, title: task.title,
    status: "idle", phase: "", updatedAt: notifications[0].at, runTaskIds: [] }]);
});

test("lists recent conversations by last change and expands individual runs on request", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "deck", "local", { origin: "legacy-v1" });
  startTurn(store, "deck", "draft", "pptx");
  endTurn(store, "deck", "draft", "failed");
  createInStore(store, "pictures", "other");
  startTurn(store, "pictures", "first-image", "img");
  startTurn(store, "pictures", "second-image", "img");
  endTurn(store, "pictures", "second-image");
  startTurn(store, "deck", "retry", "pptx", { retryOf: "draft" });
  store.append("deck", { type: "step.start", payload: { turnId: "retry", stepId: "draw", label: "Drawing" } });
  const last = endTurn(store, "deck", "retry");

  const sessions = createSessions(userData);
  const list = async query => (await request(sessions, "GET", "", undefined, query)).body;
  const rows = await list();
  assert.deepEqual(rows.map(row => row.id), ["deck", "pictures"]);
  assert.deepEqual(rows[0], { id: "deck", conversationId: "deck", title: "deck", folderId: "local",
    status: "done", phase: "Drawing", outcome: "completed", updatedAt: last.at, runTaskIds: ["draft", "retry"] });
  assert.deepEqual(rows[1].image.runs.map(run => run.taskId), ["first-image", "second-image"]);
  assert.deepEqual((await list({ folderId: "other", limit: "1" })).map(row => row.id), ["pictures"]);
  assert.deepEqual(await list({ folderId: "missing" }), []);
  assert.deepEqual(await list({ limit: "0" }), []);
  assert.deepEqual((await list({ individualRuns: "true" })).map(row => [row.id, row.status, row.outcome]), [
    ["retry", "done", "completed"], ["second-image", "done", "completed"],
    ["first-image", "writing", undefined], ["draft", "done", "failed"],
  ]);
  const { body: projection } = await request(sessions, "GET", "/deck/projection");
  assert.equal(projection.id, "retry");
  assert.equal(projection.conversationId, "deck");
  assert.equal(projection.logicalTaskId, "draft");
});

test("keeps the workspace artifact subscription out of the conversation API", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "workspace-artifacts", "local");
  createInStore(store, "deck", "local");
  const sessions = createSessions(userData);

  assert.deepEqual((await request(sessions, "GET")).body.map(row => row.id), ["deck"]);
  for (const id of ["workspace-artifacts", "WORKSPACE-ARTIFACTS", "workspace%2Dartifacts"]) {
    await assert.rejects(request(sessions, "GET", `/${id}/projection`), { status: 400 });
    await assert.rejects(request(sessions, "POST", `/${id}/turns`, {
      messageId: "m", text: "Generate", generation: { kind: "pptx" },
    }), { status: 400 });
  }
  assert.throws(() => sessions.readEvents("workspace-artifacts"), /Invalid session id/);
  assert.equal(store.read("workspace-artifacts").length, 1);
});

test("turn input persists once, stays unclaimed, and is held after restart", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "s", "local");
  const emitted = [];
  const sessions = createSessions(userData, { onEvent(event) { emitted.push(event); } });
  const input = {
    messageId: "m1", text: "Summarize the selection", mentions: ["f"],
    attachments: [{ fileId: "f", name: "Budget.xlsx", mimeType: "application/vnd.example.sheet", path: "not-persisted" }],
    reference: { fileId: "f", label: "A1:A5", text: "Revenue" },
  };
  const accepted = await request(sessions, "POST", "/s/turns", input);
  assert.deepEqual(accepted, { status: 202, body: { kind: "accepted", seq: 2 } });
  assert.deepEqual(await request(sessions, "POST", "/s/turns", input), accepted);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0].payload.attachments, [{
    fileId: "f", name: "Budget.xlsx", mimeType: "application/vnd.example.sheet",
  }]);
  assert.deepEqual(emitted[0].payload.reference, input.reference);
  assert.deepEqual(emitted[0].payload.mentions, input.mentions);
  assert.equal(sessions.queueAction("s").kind, "start");
  assert.deepEqual((await request(sessions, "GET", "/s/projection")).body.queued, [{ id: "m1", text: input.text }]);
  await assert.rejects(request(sessions, "POST", "/s/turns", { ...input, text: "Different" }), { status: 409 });

  const reopened = createSessions(userData);
  assert.deepEqual(await request(reopened, "POST", "/s/turns", input), accepted);
  assert.deepEqual(reopened.queueAction("s"), { kind: "hold", reason: "restored" });
  const second = await request(reopened, "POST", "/s/turns", { messageId: "m2", text: "Follow-up" });
  assert.equal(second.body.seq, 3);
  assert.deepEqual(reopened.queueAction("s"), { kind: "hold", reason: "restored" });
  assert.equal(reopened.queueAction("s", "continue").message.messageId, "m1");
  assert.deepEqual(reopened.readEvents("s").map(event => event.type), ["session.created", "user.message", "user.message"]);
});

test("a stale generation revision returns HTTP 409 and the same input can be retried", { timeout: 5_000 }, async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "deck", "local", { documentType: "pptx" });
  const append = SessionStore.prototype.append;
  t.mock.method(SessionStore.prototype, "append", function (id, input, expectedSeq) {
    if (input.type === "user.message" && expectedSeq === 1) {
      append.call(store, id, { type: "system.message", payload: { text: "Concurrent update" } });
    }
    return append.call(this, id, input, expectedSeq);
  });

  let runs = 0;
  const ended = Promise.withResolvers();
  const sessions = createSessions(userData, {
    onEvent: event => { if (event.type === "turn.end") ended.resolve(event.payload); },
    async generate() {
      runs++;
      return { artifact: { id: "file", path: "/generated.pptx", name: "generated.pptx" }, announce() {} };
    },
  });
  t.after(() => sessions.close());
  const token = randomBytes(32).toString("hex");
  const gateway = await startGateway({ token, routes: [sessions.route], readEvents: sessions.readEvents });
  t.after(() => gateway.close());
  const post = () => fetch(`http://127.0.0.1:${gateway.port}${routeRoot}/deck/turns`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messageId: "m", text: "Generate", generation: { kind: "pptx" } }),
  });

  assert.equal((await post()).status, 409);
  assert.deepEqual(sessions.readEvents("deck").map(event => event.type), ["session.created", "system.message"]);
  assert.equal(runs, 0);
  const retried = await post();
  assert.equal(retried.status, 202);
  assert.deepEqual(await retried.json(), { kind: "accepted", seq: 3 });
  assert.equal((await ended.promise).outcome, "completed");
  assert.equal(runs, 1);
});

test("resolves the requested outline gate without creating a turn or republishing a replayed reply", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "s", "local");
  startTurn(store, "s", "deck", "pptx");
  store.append("s", { type: "gate.requested", payload: {
    turnId: "deck", gateId: "outline:1", kind: "pptx_outline_gate",
    question: { id: "outline:1", text: "Review", allowFreeform: false, options: [{ id: "approve", label: "Approve" }] },
  } });
  const notified = [];
  const sessions = createSessions(userData, { onEvent(event) { notified.push(event); } });
  const route = "/s/gates/outline%3A1/resolve";
  assert.deepEqual(await request(sessions, "POST", "/s/turns", { messageId: "next", text: "Follow-up" }), {
    status: 200, body: { kind: "choose-option", gateId: "outline:1" },
  });
  assert.deepEqual(await request(sessions, "POST", route, { messageId: "next", optionId: "unknown" }), {
    status: 200, body: { kind: "choose-option", gateId: "outline:1" },
  });
  assert.deepEqual(notified, []);

  const reply = { messageId: "reply", optionId: "approve", outline: [{ slide: 3, title: "Reordered", state: "ready" }] };
  const accepted = await request(sessions, "POST", route, reply);
  assert.deepEqual(accepted, { status: 202, body: { kind: "accepted", seq: 5 } });
  const reopened = createSessions(userData, { onEvent(event) { notified.push(event); } });
  assert.deepEqual(await request(reopened, "POST", route, reply), accepted);
  await assert.rejects(request(reopened, "POST", route, { ...reply, outline: [] }), { status: 409 });
  await assert.rejects(request(reopened, "POST", route, { ...reply, messageId: "stale" }), { status: 409 });
  assert.equal(notified.length, 1);
  assert.equal(notified[0].type, "gate.resolved");
  assert.equal(notified[0].payload.replyId, "reply");
  const { body: projection } = await request(reopened, "GET", "/s/projection");
  assert.equal(projection.question, null);
  assert.equal(projection.status, "working");
  assert.deepEqual(projection.outline, [{ slide: 1, title: "Reordered", state: "queued" }]);
  assert.equal(reopened.readEvents("s").at(-1).type, "gate.resolved");
});

test("the Host sends a typed network refusal as a tool result and replays its record after reopening", { timeout: 5000 }, async t => {
  const { userData } = fixture(t);
  const waiting = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const requests = [];
  const reason = "不用联网，用我粘贴的内容";
  let reviews = 0;
  const sessions = createSessions(userData, {
    onEvent(event) {
      if (event.type === "gate.requested") waiting.resolve(event.payload);
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
    agentScripts: {
      names: ["script_run_with_network"],
      available: () => ({ definitions: [], files: [] }),
      review() {
        assert.equal(++reviews, 1);
        return { kind: "sandbox_escalation", approveOption: "run-script-once-test", question: {
          id: "", text: "Allow?", allowFreeform: false, approvalScope: { network: true },
          details: [{ label: "Purpose", value: "Check the update" }],
          options: [{ id: "run-script-once-test", label: "Allow" }, { id: "reject", label: "Reject" }],
        } };
      },
      execute() { assert.fail("A refused request must not execute"); },
    },
    async complete({ messages }) {
      requests.push(messages);
      return requests.length === 1
        ? { text: "", calls: [{ callId: "network", name: "script_run_with_network", args: {} }] }
        : { text: "Proceeding with the supplied text." };
    },
  });
  t.after(() => sessions.close());
  const { body: { id } } = await request(sessions, "POST", "", { title: "Check update", folderId: "project" });
  await request(sessions, "POST", `/${id}/turns`, { messageId: "first", text: "Check the update" });
  const { gateId, turnId } = await waiting.promise;
  const route = `/${id}/gates/${encodeURIComponent(gateId)}/resolve`;
  const reply = { messageId: "decline", optionId: "reject", text: reason };
  const accepted = await request(sessions, "POST", route, reply);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await request(sessions, "POST", route, reply), accepted);
  await assert.rejects(request(sessions, "POST", route, { ...reply, text: "Different" }), { status: 409 });
  assert.deepEqual(await ended.promise, { turnId, outcome: "completed" });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].filter(message => message.role === "tool"), [{
    role: "tool", callId: "network", content: `User declined this request and said: ${JSON.stringify(reason)}`,
  }]);
  assert.equal(sessions.readEvents(id).filter(event => event.type === "turn.start").length, 1);
  const reopened = createSessions(userData);
  t.after(() => reopened.close());
  const { body: task } = await request(reopened, "GET", `/${id}/projection`);
  assert.equal(task.question, null);
  assert.equal(task.networkDeclined, true);
  assert.equal(task.resolvedApprovals[0].gateId, gateId);
  assert.equal(task.resolvedApprovals[0].reason, reason);
  assert.equal(task.messages.filter(message => message.id === "decline" && message.role === "user" && message.text === reason).length, 1);
});

test("presentation plan journals reviews and sends edited outlines in original slide IDs", { timeout: 5000 }, async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "plan", "local", { documentType: "pptx" });
  const turn = "/plan/turns";
  const brief = Promise.withResolvers();
  const outline = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const artifact = { id: "file", path: "/generated.pptx", name: "generated.pptx" };
  const answers = [];
  const published = [];
  let runs = 0;
  const generate = createGeneration({
    library: { stageGeneration: () => ({
      directory: userData, close() {}, register: () => ({ artifact, sha256: "digest" }),
    }) },
    publish: message => published.push(message),
    openRunner: async () => ({
      async generatePptx({ generationMode }, { signal, onInput }) {
        runs++;
        assert.equal(generationMode, "plan");
        const confirm = await onInput({ type: "task.question", signal, payload: {
          kind: "pptx_brief", question: "Review the brief.", brief: { audience: { value: "Board" }, pages: 3 },
          options: [{ label: "Start" }], allow_freeform: true,
        } });
        answers.push({ confirm, last: store.read("plan").at(-1) });
        const approve = await onInput({
          type: "task.question", signal, payload: { kind: "pptx_outline_gate", question: "Review the outline." },
          outline: { slides: [{ slide: 1, headline: "Intro" }, { slide: 2, headline: "Costs" }, { slide: 3, headline: "Decisions" }] },
        });
        answers.push({ approve, last: store.read("plan").at(-1) });
        return { filePath: artifact.path, documentType: "pptx" };
      },
    }),
  });
  const sessions = createSessions(userData, { generate, onEvent(event) {
    if (event.type === "gate.requested") {
      (event.payload.kind === "pptx_brief" ? brief : outline).resolve(event.payload);
    }
    if (event.type === "turn.end") ended.resolve(event.payload);
  } });
  t.after(() => sessions.close());
  const body = { messageId: "m", text: "Generate", generation: { kind: "pptx", generationMode: "plan" } };
  const accepted = await request(sessions, "POST", turn, body);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await request(sessions, "POST", turn, body), accepted);
  await assert.rejects(request(sessions, "POST", turn, { ...body, generation: { kind: "pptx", generationMode: "fast" } }), { status: 409 });
  const first = await brief.promise;
  const firstRoute = `/plan/gates/${encodeURIComponent(first.gateId)}/resolve`;
  assert.equal(store.read("plan").find(event => event.type === "user.message").payload.generation.generationMode, "plan");
  assert.deepEqual(first.question.details, [{ label: "Audience", value: "Board" }, { label: "Pages", value: "3" }]);
  assert.deepEqual(answers, []);
  const reset = { type: "pptx.vibe_ops", sessionId: "plan", taskId: first.turnId, attemptId: published[0]?.attemptId, reset: true };
  assert.ok(reset.attemptId);
  assert.deepEqual(published, [reset]);
  const briefReply = { messageId: "brief-reply", text: '{"audience":"Investors"}' };
  const append = SessionStore.prototype.append;
  const failSave = t.mock.method(SessionStore.prototype, "append", function (id, input, seq) {
    if (input.type === "gate.resolved") throw new Error("Session revision conflict");
    return append.call(this, id, input, seq);
  });
  await assert.rejects(request(sessions, "POST", firstRoute, briefReply), { status: 409 });
  assert.deepEqual(answers, []);
  assert.equal(store.read("plan").at(-1).type, "gate.requested");
  failSave.mock.restore();
  const briefReceipt = await request(sessions, "POST", firstRoute, briefReply);
  assert.equal(briefReceipt.status, 202);
  const second = await outline.promise;
  assert.equal(second.turnId, first.turnId);
  assert.notEqual(second.gateId, first.gateId);
  assert.deepEqual(await request(sessions, "POST", firstRoute, briefReply), briefReceipt);
  assert.equal(answers[0].last.type, "gate.resolved");
  assert.deepEqual(answers[0].confirm, { optionId: undefined, answer: briefReply.text });
  const secondRoute = `/plan/gates/${encodeURIComponent(second.gateId)}/resolve`;
  const projection = (await request(sessions, "GET", "/plan/projection")).body;
  assert.deepEqual(projection.outline.map(page => page.title), ["Intro", "Costs", "Decisions"]);
  assert.deepEqual(published, [reset]);
  await assert.rejects(request(sessions, "POST", secondRoute, {
    messageId: "invalid", optionId: "approve", outline: [{ slide: 4, title: "Unknown" }],
  }), { status: 400 });
  assert.equal((await request(sessions, "POST", secondRoute, {
    messageId: "outline-reply", optionId: "approve", outline: [{ slide: 3, title: "Decision first" }, { slide: 1, title: "Intro last" }],
  })).status, 202);
  assert.deepEqual(await ended.promise, { turnId: first.turnId, outcome: "completed" });
  assert.equal(answers[1].last.type, "gate.resolved");
  assert.deepEqual(answers[1].approve, {
    optionId: "approve", answer: JSON.stringify({ slides: [
      { slide: 3, headline: "Decision first" }, { slide: 1, headline: "Intro last" },
    ] }),
  });
  assert.equal(runs, 1);
  assert.deepEqual(published.map(frame => frame.type), ["pptx.vibe_ops", "artifact.changed"]);
  assert.equal(store.read("plan").filter(event => event.type === "gate.resolved").length, 2);
});

test("an interrupted generation gate can be stopped after restart", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "plan", "local", { documentType: "pptx" });
  startTurn(store, "plan", "deck", "pptx");
  const gateId = "deck:generation:review";
  store.append("plan", { type: "gate.requested", payload: {
    turnId: "deck", gateId, kind: "question",
    question: { id: gateId, text: "Review", allowFreeform: true, options: [{ id: "approve", label: "Approve" }] },
  } });
  const generate = t.mock.fn();
  const sessions = createSessions(userData, { generate });
  t.after(() => sessions.close());
  assert.equal((await request(sessions, "GET", "/plan/projection")).body.question.id, gateId);
  await assert.rejects(request(sessions, "POST", `/plan/gates/${encodeURIComponent(gateId)}/resolve`, {
    messageId: "stale", optionId: "approve",
  }), { status: 409, message: /Generation was interrupted/ });
  assert.deepEqual(await request(sessions, "POST", "/plan/turns/deck/cancel"), { status: 200, body: { kind: "stopped" } });
  assert.equal((await request(sessions, "GET", "/plan/projection")).body.question, null);
  assert.equal(store.read("plan").at(-1).payload.outcome, "stopped");
  assert.equal(generate.mock.callCount(), 0);
});

test("rejects malformed input and avoids creating sessions for read or write misses", async t => {
  const { userData, root, store } = fixture(t);
  const sessions = createSessions(userData);
  for (const id of ["%ZZ", "%2e%2e", "a%2fb", "CON"]) {
    await assert.rejects(request(sessions, "GET", `/${id}/projection`), { status: 400 });
  }
  await assert.rejects(request(sessions, "POST", "", { folderId: "local", title: "" }), { status: 400 });
  for (const id of ["", "../escape", "CON", "workspace-artifacts"]) {
    await assert.rejects(request(sessions, "POST", "", { id, folderId: "local", title: "Draft" }), { status: 400 });
  }
  const custom = await request(sessions, "POST", "", { id: "conv-draft-1", folderId: "local", title: "Draft" });
  assert.equal(custom.status, 201);
  assert.equal(custom.body.id, "conv-draft-1");
  assert.equal(custom.body.conversationId, "conv-draft-1");
  await assert.rejects(request(sessions, "POST", "", { id: "conv-draft-1", folderId: "local", title: "Duplicate" }), { status: 409 });
  fs.rmSync(path.join(root, "conv-draft-1"), { recursive: true, force: true });
  await assert.rejects(request(sessions, "GET", "", undefined, { limit: "-1" }), { status: 400 });
  assert.deepEqual(await request(sessions, "GET", "/unknown/projection"), { status: 200, body: null });
  assert.deepEqual(sessions.readEvents("unknown"), []);
  await assert.rejects(request(sessions, "POST", "/unknown/turns", { messageId: "m", text: "Hello" }), { status: 404 });
  assert.deepEqual(fs.readdirSync(root), []);

  createInStore(store, "real", "local");
  fs.symlinkSync(path.join(root, "real"), path.join(root, "alias"), "junction");
  assert.deepEqual(sessions.readEvents("alias"), []);
  assert.equal((await request(sessions, "GET")).body.length, 1);
  await assert.rejects(request(sessions, "POST", "/real/turns", {
    messageId: "m", text: "Hello", attachments: [{ fileId: "f", name: "file", mimeType: false }],
  }), { status: 400 });
  assert.equal(sessions.readEvents("real").length, 1);
  assert.equal(await sessions.route({ method: "GET", pathname: "/v1/files" }), undefined);
});

test("rejects linked session storage roots before opening any journals", t => {
  const { userData, root } = fixture(t);
  const moved = path.join(userData, "moved-sessions");
  fs.renameSync(root, moved);
  fs.symlinkSync(moved, root, "junction");
  assert.throws(() => createSessions(userData), { status: 403 });
  assert.deepEqual(fs.readdirSync(moved), []);
});

test("a callback failure cannot fail an already durable submission", async t => {
  const { userData, store } = fixture(t);
  createInStore(store, "s", "local");
  const sessions = createSessions(userData, { onEvent() { throw new Error("transport unavailable"); } });
  assert.equal((await request(sessions, "POST", "/s/turns", { messageId: "m", text: "Hello" })).status, 202);
  assert.equal(sessions.readEvents("s").at(-1).payload.text, "Hello");
});

test("gateway replays the session journal then publishes the new durable input over WebSocket", { timeout: 5_000 }, async t => {
  const { userData } = fixture(t);
  const token = randomBytes(32).toString("hex");
  const sessions = createSessions(userData, { onEvent: event =>
    gateway.publish({ type: "session.event", sessionId: event.sessionId, event }) });
  const gateway = await startGateway({ token, routes: [sessions.route], readEvents: sessions.readEvents });
  t.after(() => gateway.close());
  const host = `127.0.0.1:${gateway.port}`;
  const post = (suffix, body) => fetch(`http://${host}${routeRoot}${suffix}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const created = await post("", { title: "Notes", folderId: "local" });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const socket = new WebSocket(`ws://${host}/v1/stream`, ["officedex", token]);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const replayed = once(socket, "message");
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id, afterSeq: 0 }));
  assert.deepEqual(JSON.parse((await replayed)[0]), { type: "session.event", sessionId: id, event: sessions.readEvents(id)[0] });

  const published = once(socket, "message");
  const response = await post(`/${id}/turns`, { messageId: "m", text: "Write notes" });
  assert.equal(response.status, 202);
  assert.deepEqual(JSON.parse((await published)[0]), { type: "session.event", sessionId: id, event: sessions.readEvents(id)[1] });
});

test("streams live reasoning deltas over WebSocket and persists reasoning onto the projected step", { timeout: 5_000 }, async t => {
  const { userData } = fixture(t);
  const token = randomBytes(32).toString("hex");
  const ended = Promise.withResolvers();
  let gateway;
  const sessions = createSessions(userData, {
    publish: msg => gateway.publish(msg),
    onEvent: event => {
      gateway.publish({ type: "session.event", sessionId: event.sessionId, event });
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
    complete: async req => {
      req.onDelta?.({ reasoning: "Checking totals. " });
      req.onDelta?.({ reasoning: "Formatting reply." });
      req.onDelta?.({ reasoning: "x".repeat(20_000) });
      return { text: "All done." };
    },
  });
  t.after(() => sessions.close());
  gateway = await startGateway({ token, routes: [sessions.route], readEvents: sessions.readEvents });
  t.after(() => gateway.close());

  const host = `127.0.0.1:${gateway.port}`;
  const req = (method, suffix, body) => fetch(`http://${host}${routeRoot}${suffix}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const { id } = await (await req("POST", "", { title: "Reasoning", folderId: "local" })).json();
  const socket = new WebSocket(`ws://${host}/v1/stream`, ["officedex", token]);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const received = [];
  socket.on("message", raw => received.push(JSON.parse(raw.toString())));
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id, afterSeq: 0 }));
  await new Promise(resolve => setTimeout(resolve, 40));

  const res = await req("POST", `/${id}/turns`, { messageId: "m1", text: "Summarize" });
  assert.equal(res.status, 202);
  await ended.promise;
  await new Promise(resolve => setTimeout(resolve, 60));

  const deltas = received.filter(msg => msg.type === "assistant.delta");
  assert.ok(deltas.length >= 1);
  const streamed = deltas.map(d => d.reasoningDelta).join("");
  assert.equal(streamed.length, 16_384);
  assert.ok(streamed.startsWith("Checking totals. Formatting reply."));
  assert.ok(deltas[0].stepId);
  assert.ok(deltas[0].attemptId);
  let expectedOffset = 0;
  for (const delta of deltas) {
    assert.equal(delta.reasoningOffset, expectedOffset);
    expectedOffset += delta.reasoningDelta.length;
  }

  const projection = await (await req("GET", `/${id}/projection`)).json();
  assert.equal(projection.steps[0].reasoning.length, 16_384);
  assert.equal(projection.steps[0].reasoning, streamed);
  assert.equal(projection.phase, "");
});

test("stops publishing live reasoning deltas while paused but retains persisted reasoning on resume", { timeout: 5_000 }, async t => {
  const { userData } = fixture(t);
  const token = randomBytes(32).toString("hex");
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ended = Promise.withResolvers();
  let gateway;
  const sessions = createSessions(userData, {
    publish: msg => gateway.publish(msg),
    onEvent: event => {
      gateway.publish({ type: "session.event", sessionId: event.sessionId, event });
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
    complete: async req => {
      started.resolve(req);
      return await release.promise;
    },
  });
  t.after(() => sessions.close());
  gateway = await startGateway({ token, routes: [sessions.route], readEvents: sessions.readEvents });
  t.after(() => gateway.close());

  const host = `127.0.0.1:${gateway.port}`;
  const req = (method, suffix, body) => fetch(`http://${host}${routeRoot}${suffix}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const { id } = await (await req("POST", "", { title: "Pause Reasoning", folderId: "local" })).json();
  const socket = new WebSocket(`ws://${host}/v1/stream`, ["officedex", token]);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const deltas = [];
  socket.on("message", raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "assistant.delta") deltas.push(msg);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id, afterSeq: 0 }));
  await new Promise(resolve => setTimeout(resolve, 40));

  await req("POST", `/${id}/turns`, { messageId: "m1", text: "Analyze" });
  const modelReq = await started.promise;
  const turnId = (await (await req("GET", `/${id}/projection`)).json()).id;
  await req("POST", `/${id}/turns/${turnId}/pause`);
  modelReq.onDelta?.({ reasoning: "Private while paused. ".repeat(30) });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(deltas.length, 0);

  release.resolve({ text: "Finished after resume." });
  await new Promise(resolve => setTimeout(resolve, 40));
  await req("POST", `/${id}/turns/${turnId}/resume`);
  await ended.promise;
  const projection = await (await req("GET", `/${id}/projection`)).json();
  assert.ok(projection.steps[0].reasoning.startsWith("Private while paused."));
});

test("POST /v1/sessions/:id/move moves idle/completed sessions, updates folder filters without bumping recency, and rejects busy sessions", { timeout: 5000 }, async t => {
  const { userData } = fixture(t);
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const sessions = createSessions(userData, {
    onEvent(event) { if (event.type === "turn.end") ended.resolve(event); },
    complete() { entered.resolve(); return reply.promise; },
  });
  t.after(() => sessions.close());

  const { body: { id } } = await request(sessions, "POST", "", { title: "Move me", folderId: "folder-a" });
  await request(sessions, "POST", `/${id}/turns`, { messageId: "m1", text: "Hello" });
  await entered.promise;

  // Active turn cannot be moved (409).
  await assert.rejects(() => request(sessions, "POST", `/${id}/move`, { folderId: "folder-b" }), { status: 409 });

  reply.resolve({ text: "Done" });
  await ended.promise;

  const [before] = (await request(sessions, "GET", "", undefined, { folderId: "folder-a" })).body;
  assert.equal(before.conversationId, id);

  // Move completed session to folder-b.
  const moved = await request(sessions, "POST", `/${id}/move`, { folderId: "folder-b" });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.folderId, "folder-b");

  // Folder filter reflects the move and updatedAt is preserved.
  assert.deepEqual((await request(sessions, "GET", "", undefined, { folderId: "folder-a" })).body, []);
  const afterList = (await request(sessions, "GET", "", undefined, { folderId: "folder-b" })).body;
  assert.equal(afterList.length, 1);
  assert.equal(afterList[0].conversationId, id);
  assert.equal(afterList[0].folderId, "folder-b");
  assert.equal(afterList[0].updatedAt, before.updatedAt);

  // Validation errors.
  await assert.rejects(() => request(sessions, "POST", `/${id}/move`, { folderId: "   " }), { status: 400 });
  await assert.rejects(() => request(sessions, "POST", "/missing-session/move", { folderId: "folder-b" }), { status: 404 });
});
