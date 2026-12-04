import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { attachStream } from "../src/stream.mjs";

const token = "a".repeat(64);
const origin = "https://workspace.officedex.local";
const event = (sessionId, seq) => ({
  sessionId, seq, schemaVersion: 1, at: seq, type: "system.message", payload: { text: `${sessionId} ${seq}` },
});
const stored = item => ({ type: "session.event", sessionId: item.sessionId, event: item });
const delta = (sessionId, text) => ({ type: "assistant.delta", sessionId, turnId: "turn", delta: text });
const toolRequest = (callId, sessionId = "deck", timeoutMs = 5_000) => ({
  type: "client_tool.request", callId, sessionId, targetFileId: "file", tool: "presentation.snapshot", args: {}, timeoutMs,
});
const toolResult = callId => ({ type: "client_tool.result", callId, ok: true, result: { changed: false } });

async function setup(t, options = {}) {
  const server = createServer((_req, res) => res.end());
  const stream = attachStream(server, {
    authorizeRequest: req => req.headers.host === `127.0.0.1:${server.address().port}` && req.headers.origin === origin ? 0 : 403,
    validToken: candidate => candidate === token,
    readEvents: () => [],
    ...options,
  });
  t.after(async () => {
    await stream.close();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `ws://127.0.0.1:${server.address().port}`;
  return { ...stream, base, server };
}

async function connect(base, protocols) {
  const ws = new WebSocket(`${base}/v1/stream`, protocols, { origin });
  const messages = [];
  ws.on("error", () => {}); // An assertion below observes the associated close code.
  ws.on("message", bytes => messages.push(JSON.parse(bytes.toString())));
  await once(ws, "open");
  return { ws, messages };
}

function send(ws, message) {
  ws.send(JSON.stringify(message));
}

function subscribe(ws, sessionId, afterSeq) {
  send(ws, { type: "session.subscribe", sessionId, afterSeq });
}

async function roundTrip(ws) {
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
}

async function waitForMessages({ ws, messages }, count) {
  while (messages.length < count) await once(ws, "message");
}

async function expectPolicyClose(ws, message) {
  const closed = once(ws, "close");
  send(ws, message);
  assert.equal((await closed)[0], 1008);
}

async function rejected(base, path, { protocols, ...options } = {}) {
  const ws = new WebSocket(`${base}${path}`, protocols, { origin, ...options });
  ws.on("error", () => {});
  const [request, response] = await once(ws, "unexpected-response");
  response.resume();
  request.destroy();
  return response.statusCode;
}

test("validates the upgrade path and the injected Host and Origin policy", { timeout: 5_000 }, async t => {
  const { base } = await setup(t);
  assert.equal(await rejected(base, "/elsewhere"), 404);
  assert.equal(await rejected(base, "/v1/stream", { origin: "https://other.example" }), 403);
  assert.equal(await rejected(base, "/v1/stream", { headers: { host: "localhost" } }), 403);
  assert.equal(await rejected(base, `/v1/stream?token=${token}`), 400);
  assert.equal(await rejected(base, "/v1/stream", { protocols: ["officedex", "wrong-token"] }), 403);
  assert.equal(await rejected(base, "/v1/stream", { protocols: [token] }), 403);
});

test("accepts the Shell's first-frame handshake and replays only matching events after the cursor", { timeout: 5_000 }, async t => {
  const { base, publish } = await setup(t, {
    readEvents: sessionId => sessionId === "deck" ? [event("deck", 1), event("other", 2), event("deck", 3)] : [],
  });
  const deck = await connect(base);
  const other = await connect(base);
  const idle = await connect(base, ["officedex", token]);
  send(deck.ws, { type: "auth", token });
  subscribe(deck.ws, "deck", 1);
  send(other.ws, { type: "auth", token });
  subscribe(other.ws, "other");
  await Promise.all([waitForMessages(deck, 1), roundTrip(other.ws)]);

  const slide = { type: "pptx.vibe_ops", sessionId: "deck", taskId: "ppt", slideIndex: 0, svg: "<svg />", phase: "ready" };
  const artifact = { type: "artifact.changed", fileId: "file", filePath: "/output/deck.pptx", sha256: "b".repeat(64), source: "harness" };
  publish(stored(event("deck", 3)));
  publish(stored(event("deck", 4)));
  publish(slide);
  publish(delta("other", "live"));
  publish(artifact);
  await Promise.all([deck, other, idle].map(({ ws }) => roundTrip(ws)));
  assert.deepEqual(deck.messages, [stored(event("deck", 3)), stored(event("deck", 4)), slide, artifact]);
  assert.deepEqual(other.messages, [delta("other", "live"), artifact]);
  assert.deepEqual(idle.messages, []);

  send(deck.ws, { type: "session.unsubscribe", sessionId: "deck" });
  await roundTrip(deck.ws);
  publish(delta("deck", "after unsubscribe"));
  await roundTrip(deck.ws);
  assert.equal(deck.messages.length, 4);
});

test("negotiates only officedex with either a first-frame or a protocol token", { timeout: 5_000 }, async t => {
  const { base } = await setup(t, { readEvents: id => [event(id, 1)] });
  for (const protocols of [["officedex"], ["officedex", token]]) {
    const client = await connect(base, protocols);
    assert.equal(client.ws.protocol, "officedex");
    if (protocols.length === 1) send(client.ws, { type: "auth", token });
    subscribe(client.ws, "deck");
    await waitForMessages(client, 1);
    assert.deepEqual(client.messages, [stored(event("deck", 1))]);
  }
});

test("queues live frames during replay and delivers overlapping persisted events once", { timeout: 5_000 }, async t => {
  const reading = Promise.withResolvers();
  const snapshot = Promise.withResolvers();
  const { base, publish } = await setup(t, {
    readEvents() {
      reading.resolve();
      return snapshot.promise;
    },
  });
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, "deck", 1);
  await reading.promise;
  publish(stored(event("deck", 2)));
  publish(delta("deck", "while reading"));
  publish(stored(event("deck", 3)));
  await roundTrip(client.ws);
  assert.deepEqual(client.messages, []);

  snapshot.resolve([event("deck", 1), event("deck", 2)]);
  await waitForMessages(client, 3);
  assert.deepEqual(client.messages, [stored(event("deck", 2)), delta("deck", "while reading"), stored(event("deck", 3))]);
});

test("unsubscribe discards unfinished replay and its queued live frames", { timeout: 5_000 }, async t => {
  const snapshot = Promise.withResolvers();
  const { base, publish } = await setup(t, { readEvents: () => snapshot.promise });
  const { ws, messages } = await connect(base, ["officedex", token]);
  subscribe(ws, "deck");
  await roundTrip(ws);
  publish(delta("deck", "queued"));
  send(ws, { type: "session.unsubscribe", sessionId: "deck" });
  await roundTrip(ws);
  snapshot.resolve([event("deck", 1)]);
  await roundTrip(ws);
  assert.deepEqual(messages, []);
});

test("a failed replay closes the subscription's connection", { timeout: 5_000 }, async t => {
  const snapshot = Promise.withResolvers();
  const { base, publish } = await setup(t, { readEvents: () => snapshot.promise });
  const { ws, messages } = await connect(base, ["officedex", token]);
  const closed = once(ws, "close");
  subscribe(ws, "deck");
  await roundTrip(ws);
  publish(delta("deck", "queued"));
  snapshot.reject(new Error("journal unavailable"));
  assert.equal((await closed)[0], 1011);
  assert.deepEqual(messages, []);
});

test("rejects missing and invalid first-frame authentication without reading events", { timeout: 5_000 }, async t => {
  let reads = 0;
  const { base } = await setup(t, { readEvents: () => { reads++; return []; } });
  for (const protocols of [undefined, ["officedex"]]) {
    for (const message of [{ type: "auth", token: "incorrect" }, { type: "session.subscribe", sessionId: "deck" }]) {
      const { ws } = await connect(base, protocols);
      await expectPolicyClose(ws, message);
    }
  }
  const { ws } = await connect(base);
  assert.equal((await once(ws, "close"))[0], 1008);
  assert.equal(reads, 0);
});

test("accepts tool results for delivered requests and supplies the verified session to the handler", { timeout: 5_000 }, async t => {
  const results = [];
  const { base, publish } = await setup(t, { onToolResult: (msg, sessionId) => { results.push([msg, sessionId]); } });
  const client = await connect(base, ["officedex", token]);
  const { ws } = client;
  subscribe(ws, "deck");
  await roundTrip(ws);
  const requests = [toolRequest("call-1"), toolRequest("call-2")];
  requests.forEach(publish);
  await waitForMessages(client, requests.length);
  assert.deepEqual(client.messages, requests);
  const ok = toolResult("call-1");
  const failed = { type: "client_tool.result", callId: "call-2", ok: false, error: { code: "closed", message: "Closed" } };
  send(ws, ok);
  send(ws, failed);
  await roundTrip(ws);
  assert.deepEqual(results, [[ok, "deck"], [failed, "deck"]]);
});

test("validates client tool result and subscription shapes", { timeout: 5_000 }, async t => {
  const { base, publish } = await setup(t, { onToolResult: () => assert.fail("invalid result reached the handler") });
  for (const invalid of [
    { ...toolResult("call-1"), ok: 1 },
    { type: "client_tool.result", callId: "call-2", ok: false, error: { code: "closed" } },
    { type: "session.subscribe", sessionId: "", afterSeq: 0 },
    { type: "session.subscribe", sessionId: "deck", afterSeq: 1.5 },
  ]) {
    const client = await connect(base, ["officedex", token]);
    if (invalid.type === "client_tool.result") {
      subscribe(client.ws, "deck");
      await roundTrip(client.ws);
      publish(toolRequest(invalid.callId));
      await waitForMessages(client, 1);
    }
    await expectPolicyClose(client.ws, invalid);
  }
});

test("rejects replies from a different session or a connection that joined after delivery", { timeout: 5_000 }, async t => {
  const results = [];
  const { base, publish } = await setup(t, { onToolResult: result => { results.push(result); } });
  const [recipient, other, late] = await Promise.all(Array.from({ length: 3 }, () => connect(base, ["officedex", token])));
  subscribe(recipient.ws, "deck");
  subscribe(other.ws, "other");
  await Promise.all([roundTrip(recipient.ws), roundTrip(other.ws)]);
  publish(toolRequest("call"));
  await waitForMessages(recipient, 1);
  subscribe(late.ws, "deck");
  await roundTrip(late.ws);

  const result = toolResult("call");
  await expectPolicyClose(other.ws, result);
  await expectPolicyClose(late.ws, result);
  assert.deepEqual(results, []);
  send(recipient.ws, result);
  await roundTrip(recipient.ws);
  assert.deepEqual(results, [result]);
});

test("rejects replies after unsubscribe and resubscribe on the same socket", { timeout: 5_000 }, async t => {
  const results = [];
  const { base, publish } = await setup(t, { onToolResult: result => { results.push(result); } });
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, "deck");
  await roundTrip(client.ws);
  publish(toolRequest("call"));
  await waitForMessages(client, 1);

  send(client.ws, { type: "session.unsubscribe", sessionId: "deck" });
  subscribe(client.ws, "deck");
  await roundTrip(client.ws);
  await expectPolicyClose(client.ws, toolResult("call"));
  assert.deepEqual(results, []);
});

test("refuses ambiguous editor recipients while preserving replay and non-tool fanout", { timeout: 5_000 }, async t => {
  const replay = stored(event("deck", 1));
  const { base, publish } = await setup(t, { readEvents: () => [replay.event] });
  const edit = { ...toolRequest("write"), tool: "presentation.addTextBox", args: { slide: 0, text: "New" } };
  assert.throws(() => publish(edit), /No editor is subscribed/);
  const clients = await Promise.all(Array.from({ length: 2 }, () => connect(base, ["officedex", token])));
  for (const client of clients) subscribe(client.ws, "deck");
  await Promise.all(clients.map(client => waitForMessages(client, 1)));
  assert.throws(() => publish(edit), /Multiple editors are subscribed/);
  const live = stored(event("deck", 2));
  publish(live);
  await Promise.all(clients.map(client => waitForMessages(client, 2)));
  for (const client of clients) assert.deepEqual(client.messages, [replay, live]);

  send(clients[1].ws, { type: "session.unsubscribe", sessionId: "deck" });
  await roundTrip(clients[1].ws);
  publish(edit);
  await waitForMessages(clients[0], 3);
  assert.deepEqual(clients[0].messages, [replay, live, edit]);
  assert.deepEqual(clients[1].messages, [replay, live]);
});

test("consumes a request once even while the handler awaits", { timeout: 5_000 }, async t => {
  const handled = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const results = [];
  const { base, publish } = await setup(t, {
    async onToolResult(result) {
      results.push(result);
      handled.resolve();
      await finish.promise;
    },
  });
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, "deck");
  await roundTrip(client.ws);
  publish(toolRequest("call"));
  await waitForMessages(client, 1);
  const result = toolResult("call");
  send(client.ws, result);
  try {
    await handled.promise;
    await expectPolicyClose(client.ws, result);
    assert.deepEqual(results, [result]);
  } finally {
    finish.resolve();
  }
});

test("refuses to dispatch editor commands until the subscriber finishes replay", { timeout: 5_000 }, async t => {
  const snapshot = Promise.withResolvers();
  const results = [];
  const { base, publish } = await setup(t, {
    readEvents: () => snapshot.promise,
    onToolResult: result => { results.push(result); },
  });
  const { ws, messages } = await connect(base, ["officedex", token]);
  subscribe(ws, "deck");
  await roundTrip(ws);
  assert.throws(() => publish(toolRequest("queued")), /still connecting/);
  await expectPolicyClose(ws, toolResult("queued"));
  snapshot.resolve([]);
  assert.deepEqual(messages, []);
  assert.deepEqual(results, []);
});

test("refuses results for expired requests and when the handler is absent", { timeout: 5_000 }, async t => {
  const results = [];
  for (const handler of [result => { results.push(result); }, undefined]) {
    const { base, publish } = await setup(t, { onToolResult: handler });
    const client = await connect(base, ["officedex", token]);
    subscribe(client.ws, "deck");
    await roundTrip(client.ws);
    publish(toolRequest("call", "deck", handler ? 200 : 5_000));
    await waitForMessages(client, 1);
    if (handler) await delay(220);
    await expectPolicyClose(client.ws, toolResult("call"));
  }
  assert.deepEqual(results, []);
});

test("enforces the inbound payload limit and cleans up active clients and the upgrade listener", { timeout: 5_000 }, async t => {
  const { base, server, close } = await setup(t);
  const { ws } = await connect(base, ["officedex", token]);
  const limited = once(ws, "close");
  send(ws, { type: "client_tool.result", callId: "call", ok: true, result: "x".repeat(1024 * 1024) });
  assert.equal((await limited)[0], 1009);

  const authenticated = await connect(base, ["officedex", token]);
  const waiting = await connect(base);
  const disconnected = [authenticated, waiting].map(({ ws }) => once(ws, "close"));
  await close();
  await Promise.all(disconnected);
  await close();
  assert.equal(server.listenerCount("upgrade"), 0);
});
