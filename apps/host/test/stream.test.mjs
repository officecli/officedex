import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.mjs";
import { attachStream } from "../src/stream.mjs";

const token = "a".repeat(64);
const origin = "https://workspace.officedex.local";
const event = (sessionId, seq) => ({
  sessionId, seq, schemaVersion: 1, at: seq, type: "system.message", payload: { text: `${sessionId} ${seq}` },
});
const stored = item => ({ type: "session.event", sessionId: item.sessionId, event: item });
const delta = (sessionId, text) => ({ type: "assistant.delta", sessionId, turnId: "turn", delta: text });
const turnStart = (sessionId, seq, turnId = "ppt") => ({
  ...event(sessionId, seq), type: "turn.start", payload: { turnId, messageId: `msg-${turnId}`, documentType: "pptx" },
});
const turnEnd = (sessionId, seq, turnId = "ppt", outcome = "completed") => ({
  ...event(sessionId, seq), type: "turn.end", payload: { turnId, outcome },
});
const slideFrame = (sessionId, slideIndex, overrides = {}) => ({
  type: "pptx.vibe_ops", sessionId, taskId: "ppt", slideIndex, svg: '<svg xmlns="http://www.w3.org/2000/svg" />', phase: "ready", ...overrides,
});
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

test("accepts upgrades only on the exact stream path", { timeout: 5_000 }, async t => {
  const { base } = await setup(t);
  const protocols = ["officedex", token];
  assert.equal(await rejected(base, "/elsewhere", { protocols }), 404);
  assert.equal(await rejected(base, "/v1/stream?unused=1", { protocols }), 403);
});

test("replays only matching events after the cursor for authorized clients", { timeout: 5_000 }, async t => {
  const { base, publish } = await setup(t, {
    readEvents: sessionId => sessionId === "deck" ? [event("deck", 1), event("other", 2), event("deck", 3)] : [],
  });
  const deck = await connect(base, ["officedex", token]);
  const other = await connect(base, ["officedex", token]);
  const idle = await connect(base, ["officedex", token]);
  subscribe(deck.ws, "deck", 1);
  subscribe(other.ws, "other");
  await Promise.all([waitForMessages(deck, 1), roundTrip(other.ws)]);

  const slide = slideFrame("deck", 0);
  const start = stored(turnStart("deck", 4));
  const artifact = { type: "artifact.changed", fileId: "file", filePath: "/output/deck.pptx", sha256: "b".repeat(64), source: "harness" };
  publish(stored(event("deck", 3)));
  publish(start);
  publish(slide);
  publish(delta("other", "live"));
  publish(artifact);
  await Promise.all([deck, other, idle].map(({ ws }) => roundTrip(ws)));
  assert.deepEqual(deck.messages, [stored(event("deck", 3)), start, { ...slide, epoch: 1, revision: 1 }, artifact]);
  assert.deepEqual(other.messages, [delta("other", "live"), artifact]);
  assert.deepEqual(idle.messages, []);

  send(deck.ws, { type: "session.unsubscribe", sessionId: "deck" });
  await roundTrip(deck.ws);
  publish(delta("deck", "after unsubscribe"));
  await roundTrip(deck.ws);
  assert.equal(deck.messages.length, 4);
});

test("negotiates only officedex and can subscribe immediately after a successful handshake", { timeout: 5_000 }, async t => {
  const { base } = await setup(t, { readEvents: id => [event(id, 1)] });
  const client = await connect(base, ["officedex", token]);
  assert.equal(client.ws.protocol, "officedex");
  subscribe(client.ws, "deck");
  await waitForMessages(client, 1);
  assert.deepEqual(client.messages, [stored(event("deck", 1))]);
});

test("live workbook replays compact current content and preserves early metadata beyond 512 frames",
  { timeout: 5_000 }, async t => {
    const { base, publish } = await setup(t);
    const identity = { sessionId: "book", taskId: "turn", attemptId: "attempt", liveProtocol: 2 };
    const region = (seq, acts) => ({ type: "xlsx.region", ...identity, seq, region: acts });
    publish(region(1, { kind: "workbook_meta", title: "Order report", sheetNames: ["Orders"] }));
    publish(region(2, { kind: "header", sheet: "Orders", index: 0, start: 0, rows: [["Order"]] }));
    for (let i = 1; i <= 520; i++) {
      publish(region(i + 2, { kind: "rows", sheet: "Orders", index: 0, start: i, rows: [[`Order ${i}`]] }));
    }
    publish(region(523, { kind: "rows", sheet: "Orders", index: 0, start: 1, rows: [["Corrected"]] }));
    const client = await connect(base, ["officedex", token]);
    subscribe(client.ws, "book");
    await waitForMessages(client, 523);
    assert.deepEqual(client.messages.slice(0, 2).map(frame => frame.region.kind), ["workbook_meta", "header"]);
    assert.equal(client.messages.filter(frame => frame.region?.start === 1).length, 1);
    assert.equal(client.messages.at(-1).type, "preview.replayed");
    assert.equal(client.messages.at(-1).lastSeq, 523);
  });

test("targeted Word preview replay keeps the newest block and does not advance over a missing input",
  { timeout: 5_000 }, async t => {
    const { base, publish } = await setup(t);
    const identity = { sessionId: "doc", taskId: "turn", attemptId: "attempt", liveProtocol: 2 };
    const block = (seq, text) => ({ type: "docx.doc_block", ...identity, seq,
      op: { kind: "block", blockId: "p0", index: 0, block: { type: "paragraph", text } } });
    publish(block(1, "first"));
    publish(block(2, "second"));
    const client = await connect(base, ["officedex", token]);
    send(client.ws, { type: "session.subscribe", sessionId: "doc",
      previewCursor: { taskId: "turn", attemptId: "attempt", suite: "doc", lastSeq: 2 } });
    await waitForMessages(client, 1);
    assert.deepEqual(client.messages.map(frame => [frame.type, frame.lastSeq]), [["preview.replayed", 2]]);
    client.messages.length = 0;
    publish(block(4, "fourth"));
    send(client.ws, { type: "preview.replay", ...identity, fromSeq: 3 });
    await waitForMessages(client, 2);
    assert.equal(client.messages.at(-1).lastSeq, 2);
    assert.equal(client.messages.at(-1).complete, false);
    publish(block(3, "third, arrives late"));
    send(client.ws, { type: "preview.replay", ...identity, fromSeq: 3 });
    await waitForMessages(client, 5);
    assert.equal(client.messages.at(-2).op?.block.text, "fourth");
    assert.equal(client.messages.at(-1).lastSeq, 4);
    assert.equal(client.messages.at(-1).complete, true);
  });

test("PPT keeps per-page revisions independent of the replay cursor", { timeout: 5_000 }, async t => {
  const { base, publish } = await setup(t, { readEvents: () => [turnStart("deck", 1)] });
  publish(stored(turnStart("deck", 1)));
  const ready = (slideIndex, seq, revision) =>
    slideFrame("deck", slideIndex, { liveProtocol: 2, attemptId: "attempt", seq, revision });
  publish(ready(2, 2, 1));
  publish(ready(0, 4, 1));
  publish(ready(0, 6, 1));
  publish(ready(0, 8, 2));
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, "deck");
  await waitForMessages(client, 3);
  const received = client.messages.filter(frame => frame.type === "pptx.vibe_ops");
  assert.deepEqual(received.map(({ slideIndex, seq, revision, cacheRevision }) =>
    [slideIndex, seq, revision, cacheRevision]), [[2, 2, 1, 1], [0, 8, 2, 3]]);
});

test("PPT draft and repair are live only and never advance the ready replay cursor", { timeout: 5_000 }, async t => {
  const { base, publish } = await setup(t, { readEvents: () => [turnStart("deck", 1)] });
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, "deck");
  await waitForMessages(client, 1);
  publish(stored(turnStart("deck", 1)));
  const frame = (seq, fields) => slideFrame("deck", 0, { liveProtocol: 2, attemptId: "attempt", seq, ...fields });
  const { svg: _svg, ...repair } = frame(3, { phase: "repairing", round: 1 });
  publish(frame(2, { phase: "draft", round: 0 }));
  publish(repair);
  publish(frame(4, { phase: "draft", round: 1, svg: "<not-svg/>" }));
  publish(frame(5, { revision: 1 }));
  publish(frame(6, { phase: "draft", round: 1 }));
  await waitForMessages(client, 4);
  await roundTrip(client.ws);
  const live = client.messages.filter(frame => frame.type === "pptx.vibe_ops");
  assert.deepEqual(live.map(({ phase, round, seq, cacheRevision }) => [phase, round, seq, cacheRevision]),
    [["draft", 0, 2, undefined], ["repairing", 1, 3, undefined], ["ready", undefined, 5, 1]]);

  const reconnect = await connect(base, ["officedex", token]);
  subscribe(reconnect.ws, "deck");
  await waitForMessages(reconnect, 2);
  await roundTrip(reconnect.ws);
  assert.deepEqual(reconnect.messages.filter(frame => frame.type === "pptx.vibe_ops"), [live[2]]);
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

test("a reconnect receives the latest active slide once, after journal catch-up, and only for its conversation",
  { timeout: 5_000 }, async t => {
    const reading = Promise.withResolvers();
    const snapshot = Promise.withResolvers();
    let deckReads = 0;
    const { base, publish } = await setup(t, {
      readEvents(id) {
        if (id !== "deck") return [event(id, 1)];
        if (++deckReads === 1) return [event(id, 1)];
        reading.resolve();
        return snapshot.promise;
      },
    });
    const first = await connect(base, ["officedex", token]);
    subscribe(first.ws, "deck");
    await waitForMessages(first, 1);
    const start = turnStart("deck", 2);
    publish(stored(start));
    publish(slideFrame("deck", 0));
    await waitForMessages(first, 3);
    const closed = once(first.ws, "close");
    first.ws.close();
    await closed;

    const other = await connect(base, ["officedex", token]);
    subscribe(other.ws, "other");
    await waitForMessages(other, 1);
    // Use the same turn ID in the other conversation to exercise both parts of the key.
    const otherStart = stored(turnStart("other", 2));
    const otherSlide = slideFrame("other", 99);
    publish(otherStart);
    publish(otherSlide);
    publish(slideFrame("deck", 1));
    publish(slideFrame("deck", 2));

    const reconnect = await connect(base, ["officedex", token]);
    subscribe(reconnect.ws, "deck", 1);
    await reading.promise;
    const during = stored(event("deck", 3));
    const latest = slideFrame("deck", 4);
    publish(slideFrame("deck", 3));
    publish(during);
    publish(latest);
    snapshot.resolve([event("deck", 1), start, during.event]);
    await waitForMessages(reconnect, 7);
    await Promise.all([roundTrip(reconnect.ws), roundTrip(other.ws)]);
    assert.deepEqual(reconnect.messages, [
      stored(start),
      during,
      { ...slideFrame("deck", 0), epoch: 1, revision: 1 },
      { ...slideFrame("deck", 1), epoch: 1, revision: 2 },
      { ...slideFrame("deck", 2), epoch: 1, revision: 3 },
      { ...slideFrame("deck", 3), epoch: 1, revision: 4 },
      { ...latest, epoch: 1, revision: 5 },
    ]);
    assert.deepEqual(other.messages, [stored(event("other", 1)), otherStart, { ...otherSlide, epoch: 2, revision: 1 }]);

    const live = slideFrame("deck", 5);
    publish(live);
    await waitForMessages(reconnect, 8);
    assert.deepEqual(reconnect.messages.at(-1), { ...live, epoch: 1, revision: 6 });

    // Incremental reconnect with matching { taskId, epoch, revision } cursor only replays newer revisions.
    const incremental = await connect(base, ["officedex", token]);
    send(incremental.ws, {
      type: "session.subscribe",
      sessionId: "deck",
      afterSeq: during.event.seq,
      previewCursor: { taskId: "ppt", epoch: 1, revision: 4 },
    });
    await waitForMessages(incremental, 2);
    await roundTrip(incremental.ws);
    assert.deepEqual(incremental.messages, [
      { ...latest, epoch: 1, revision: 5 },
      { ...live, epoch: 1, revision: 6 },
    ]);

    // Mismatched epoch (e.g. after LRU eviction and cache rebuild) triggers a full snapshot replay.
    const staleEpoch = await connect(base, ["officedex", token]);
    send(staleEpoch.ws, {
      type: "session.subscribe",
      sessionId: "deck",
      afterSeq: during.event.seq,
      previewCursor: { taskId: "ppt", epoch: 999, revision: 5 },
    });
    await waitForMessages(staleEpoch, 6);
    await roundTrip(staleEpoch.ws);
    assert.equal(staleEpoch.messages.length, 6);
  });

test("finishing during journal replay clears the preview and rejects late frames from that turn",
  { timeout: 5_000 }, async t => {
    const snapshot = Promise.withResolvers();
    const start = turnStart("deck", 1);
    const end = turnEnd("deck", 2, "ppt", "stopped");
    let read = 0;
    const { base, publish } = await setup(t, {
      readEvents: () => ++read === 1 ? snapshot.promise : [start, end],
    });
    publish(stored(start));
    publish(slideFrame("deck", 0));
    const client = await connect(base, ["officedex", token]);
    subscribe(client.ws, "deck");
    await roundTrip(client.ws);
    publish(slideFrame("deck", 1));
    publish(stored(end));
    publish(slideFrame("deck", 2));
    snapshot.resolve([start]);
    await waitForMessages(client, 2);
    await roundTrip(client.ws);
    assert.deepEqual(client.messages, [stored(start), stored(end)]);

    const reconnect = await connect(base, ["officedex", token]);
    subscribe(reconnect.ws, "deck", end.seq);
    await roundTrip(reconnect.ws);
    assert.deepEqual(reconnect.messages, []);

    const next = stored(turnStart("deck", 3, "next"));
    const current = slideFrame("deck", 0, { taskId: "next" });
    publish(next);
    publish(stored(end));
    publish(slideFrame("deck", 3));
    publish(current);
    await waitForMessages(reconnect, 2);
    await roundTrip(reconnect.ws);
    assert.deepEqual(reconnect.messages, [next, { ...current, epoch: 2, revision: 1 }]);
  });

test("a finish found in the journal prevents replay even when it is at the requested cursor",
  { timeout: 5_000 }, async t => {
    const start = turnStart("deck", 1);
    const end = turnEnd("deck", 2);
    const { base, publish } = await setup(t, { readEvents: () => [start, end] });
    publish(stored(start));
    publish(slideFrame("deck", 0));
    const client = await connect(base, ["officedex", token]);
    subscribe(client.ws, "deck", end.seq);
    await roundTrip(client.ws);
    publish(slideFrame("deck", 1));
    await roundTrip(client.ws);
    assert.deepEqual(client.messages, []);
  });

test("preview retention caps active conversations and replaces oversize SVGs with a small warning",
  { timeout: 5_000 }, async t => {
    const { base, publish } = await setup(t, { readEvents: id => [turnStart(id, 1)] });
    for (let index = 0; index <= 32; index++) {
      const id = `deck-${index}`;
      publish(stored(turnStart(id, 1)));
      publish(slideFrame(id, 0));
    }
    const live = await connect(base, ["officedex", token]);
    subscribe(live.ws, "deck-32");
    await waitForMessages(live, 2);
    assert.deepEqual(live.messages, [stored(turnStart("deck-32", 1)), { ...slideFrame("deck-32", 0), epoch: 33, revision: 1 }]);
    publish(slideFrame("deck-32", 1, { svg: "\u4e2d".repeat(400_000) }));
    const oversized = {
      type: "pptx.vibe_ops", sessionId: "deck-32", taskId: "ppt", slideIndex: 1, phase: "ready", reason: "svg-too-large", epoch: 33, revision: 2,
    };
    await waitForMessages(live, 3);
    assert.deepEqual(live.messages.at(-1), oversized);

    const reconnect = await connect(base, ["officedex", token]);
    subscribe(reconnect.ws, "deck-0");
    subscribe(reconnect.ws, "deck-32");
    await waitForMessages(reconnect, 4);
    await roundTrip(reconnect.ws);
    assert.deepEqual(reconnect.messages, [
      stored(turnStart("deck-0", 1)),
      stored(turnStart("deck-32", 1)),
      { ...slideFrame("deck-32", 0), epoch: 33, revision: 1 },
      oversized,
    ]);
    const fresh = slideFrame("deck-0", 2);
    publish(fresh);
    await waitForMessages(reconnect, 5);
    assert.deepEqual(reconnect.messages.at(-1), { ...fresh, epoch: 34, revision: 1 });
  });

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let c = 0xffffffff;
  for (let i = 0; i < body.length; i++) {
    c ^= body[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

function paddedValidPngBase64(targetBase64Len) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdr = pngChunk("IHDR", ihdrData);
  const idat = pngChunk("IDAT", Buffer.from([0x00]));
  const iend = pngChunk("IEND", Buffer.alloc(0));
  const targetRaw = Math.max(80, Math.floor((targetBase64Len * 3) / 4));
  const payloadLen = Math.max(0, targetRaw - sig.length - ihdr.length - idat.length - iend.length - 12);
  const text = pngChunk("tEXt", Buffer.alloc(payloadLen, 0x41));
  return Buffer.concat([sig, ihdr, text, idat, iend]).toString("base64");
}

test("preview cache enforces per-task byte budget with explicit new-revision eviction markers and rejects invalid assets",
  { timeout: 5_000 }, async t => {
    const { base, publish } = await setup(t, { readEvents: id => [turnStart(id, 1)] });
    publish(stored(turnStart("budget", 1)));
    // Each valid 1x1 PNG asset is ~3.5 MiB base64; 5 slides exceed the 16 MiB task budget so slide 0 is explicitly evicted with a new revision.
    const bigBase64 = paddedValidPngBase64(3_500_000);
    for (let i = 0; i < 4; i++) {
      publish(slideFrame("budget", i, {
        svg: `<svg><text>Slide ${i}</text></svg>`,
        assets: { "img.png": { data: bigBase64, mimeType: "image/png" } },
      }));
    }
    const incremental = await connect(base, ["officedex", token]);
    send(incremental.ws, {
      type: "session.subscribe",
      sessionId: "budget",
      afterSeq: 1,
      previewCursor: { taskId: "ppt", epoch: 1, revision: 4 },
    });
    await roundTrip(incremental.ws);

    // Slide 4 pushes total over 16 MiB, emitting BOTH slide 0's new-revision eviction marker AND slide 4.
    publish(slideFrame("budget", 4, {
      svg: "<svg><text>Slide 4</text></svg>",
      assets: { "img.png": { data: bigBase64, mimeType: "image/png" } },
    }));
    await waitForMessages(incremental, 2);
    assert.equal(incremental.messages[0].slideIndex, 0);
    assert.equal(incremental.messages[0].reason, "preview-budget-exceeded");
    assert.ok(incremental.messages[0].revision > 4);
    assert.equal(incremental.messages[1].slideIndex, 4);

    // Malformed asset payload (and invalid inline image) emits an explicit `invalid-assets` status frame
    // (no SVG/assets retained); oversized asset payload becomes explicit `svg-too-large`.
    publish(slideFrame("budget", 5, { assets: { "bad.png": { data: "not-base64!", mimeType: "image/png" } } }));
    publish(slideFrame("budget", 5, {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="10" y="24">Keep text</text><image width="10" height="10" href="data:image/png;base64,AAAA"/></svg>',
    }));
    publish(slideFrame("budget", 6, { assets: { "huge.png": { data: paddedValidPngBase64(4_200_000), mimeType: "image/png" } } }));

    const client = await connect(base, ["officedex", token]);
    subscribe(client.ws, "budget");
    await waitForMessages(client, 8);
    await roundTrip(client.ws);
    const replayed = client.messages.filter(m => m.type === "pptx.vibe_ops");
    assert.equal(replayed.length, 7);
    // Replay is ordered strictly by revision ascending (slide 0's eviction revision > slide 3).
    for (let i = 1; i < replayed.length; i++) {
      assert.ok(replayed[i].revision > replayed[i - 1].revision);
    }
    const bySlide = new Map(replayed.map(m => [m.slideIndex, m]));
    assert.equal(bySlide.get(0).reason, "preview-budget-exceeded");
    assert.ok("svg" in bySlide.get(1));
    assert.equal(bySlide.get(5).reason, "invalid-assets");
    assert.equal("svg" in bySlide.get(5), false);
    assert.equal("assets" in bySlide.get(5), false);
    assert.equal(bySlide.get(6).reason, "svg-too-large");
  });

test("same-turn steer reset clears old 8-slide deck and epoch switch during backpressure delivers new epoch first frame",
  { timeout: 15_000 }, async t => {
    const { base, publish } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
    });
    publish(stored(turnStart("steer", 1)));
    // Attempt 1 draws 8 slides in turn "ppt".
    publish({ type: "pptx.vibe_ops", sessionId: "steer", taskId: "ppt", attemptId: "attempt-1", reset: true });
    for (let i = 0; i < 8; i++) {
      publish(slideFrame("steer", i, { attemptId: "attempt-1", svg: `<svg><text>Old ${i}</text></svg>` }));
    }
    // Attempt 2 (same turnId "ppt", steered to 5 slides) publishes explicit reset + 5 slides.
    publish({ type: "pptx.vibe_ops", sessionId: "steer", taskId: "ppt", attemptId: "attempt-2", reset: true });
    for (let i = 0; i < 5; i++) {
      publish(slideFrame("steer", i, { attemptId: "attempt-2", svg: `<svg><text>New ${i}</text></svg>` }));
    }

    // Reconnecting with a bare legacy afterPreviewRevision (no {taskId, epoch, revision}) MUST NOT skip the new epoch!
    const reconnected = await connect(base, ["officedex", token]);
    send(reconnected.ws, { type: "session.subscribe", sessionId: "steer", afterSeq: 1, afterPreviewRevision: 99 });
    await waitForMessages(reconnected, 6); // 1 reset + 5 slides
    await roundTrip(reconnected.ws);
    const previews = reconnected.messages.filter(m => m.type === "pptx.vibe_ops");
    assert.equal(previews.length, 6);
    assert.equal(previews[0].reset, true);
    assert.equal(previews[0].attemptId, "attempt-2");
    assert.deepEqual(previews.slice(1).map(m => m.slideIndex), [0, 1, 2, 3, 4]);
    assert.ok(previews.slice(1).every(m => m.attemptId === "attempt-2"));

    // Epoch switch while a replay is actively pausing for backpressure must still deliver a 1-slide new epoch.
    const { base: bpBase, publish: bpPublish } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 1, stallTimeoutMs: 2_000, pollMs: 10 },
    });
    bpPublish(stored(turnStart("bp", 1)));
    const bigPng = paddedValidPngBase64(256_000);
    bpPublish(slideFrame("bp", 0, { attemptId: "old-a", svg: "<svg><text>Old 0</text></svg>", assets: { "a.png": { data: bigPng, mimeType: "image/png" } } }));
    bpPublish(slideFrame("bp", 1, { attemptId: "old-a", svg: "<svg><text>Old 1</text></svg>", assets: { "a.png": { data: bigPng, mimeType: "image/png" } } }));

    const slow = await connect(bpBase, ["officedex", token]);
    subscribe(slow.ws, "bp");
    // Wait for first frame of old epoch, then immediately switch epoch and publish ONLY 1 slide!
    await waitForMessages(slow, 2);
    bpPublish({ type: "pptx.vibe_ops", sessionId: "bp", taskId: "ppt", attemptId: "new-b", reset: true });
    bpPublish(slideFrame("bp", 0, { attemptId: "new-b", svg: "<svg><text>Single New Slide</text></svg>" }));
    await expectCondition(() => slow.messages.some(m => m.type === "pptx.vibe_ops" && m.attemptId === "new-b" && m.slideIndex === 0));
    const deliveredNew = slow.messages.filter(m => m.type === "pptx.vibe_ops" && m.attemptId === "new-b");
    assert.ok(
      deliveredNew.some(
        m => m.slideIndex === 0 && m.svg === '<svg xmlns="http://www.w3.org/2000/svg"><text>Single New Slide</text></svg>',
      ),
    );

    // Same-epoch eviction during replay backpressure: an evicted slide in the SAME epoch MUST NOT
    // be sent stale after waiting for socket capacity; the eviction marker supersedes it.
    const { base: evBase, publish: evPublish } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 1, stallTimeoutMs: 2_000, pollMs: 10 },
    });
    evPublish(stored(turnStart("evict-bp", 1)));
    const largePng = paddedValidPngBase64(3_500_000);
    // Publish 4 large slides (~14 MiB total, under 16 MiB budget).
    for (let i = 0; i < 4; i++) {
      evPublish(slideFrame("evict-bp", i, {
        svg: `<svg><text>Slide ${i}</text></svg>`,
        assets: { "img.png": { data: largePng, mimeType: "image/png" } },
      }));
    }
    const evClient = await connect(evBase, ["officedex", token]);
    // Subscribe from revision 0; while replay is sending/waiting, push slides 4 and 5 so slides 0 and 1 get evicted in the SAME epoch!
    subscribe(evClient.ws, "evict-bp");
    await waitForMessages(evClient, 2); // turnStart + slide 0
    evPublish(slideFrame("evict-bp", 4, {
      svg: "<svg><text>Slide 4</text></svg>",
      assets: { "img.png": { data: largePng, mimeType: "image/png" } },
    }));
    evPublish(slideFrame("evict-bp", 5, {
      svg: "<svg><text>Slide 5</text></svg>",
      assets: { "img.png": { data: largePng, mimeType: "image/png" } },
    }));
    await expectCondition(() => evClient.messages.some(m => m.type === "pptx.vibe_ops" && m.slideIndex === 5));
    const slide1Evictions = evClient.messages.filter(m => m.type === "pptx.vibe_ops" && m.slideIndex === 1 && m.reason === "preview-budget-exceeded");
    assert.ok(slide1Evictions.length >= 1, "expected slide 1 eviction marker");
    const lastSlide1Idx = evClient.messages.findLastIndex(m => m.type === "pptx.vibe_ops" && m.slideIndex === 1);
    assert.equal(evClient.messages[lastSlide1Idx].reason, "preview-budget-exceeded", "stale evicted slide 1 must not be re-sent after eviction");

    // R23 P2-1 / R22 P2-1 / P3-1: Live `pptx.vibe_ops` burst genuinely exceeding the 12 MiB live
    // previewSendLimit on a corked (non-draining) server socket MUST defer excess frames without `1009`,
    // automatically resume and deliver the deferred last frame when backpressure recovers (WITHOUT
    // requiring a new slide to be published), preserve strict revision order when a small frame arrives
    // while stalled, and deliver real `turnEnd()` on the exact same open WebSocket while clearing cache.
    const liveServerSockets = [];
    const { base: liveBpBase, publish: liveBpPublish, server: liveBpServer } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 1, stallTimeoutMs: 60, pollMs: 10 },
    });
    liveBpServer.on("connection", rawSocket => liveServerSockets.push(rawSocket));
    const liveClient = await connect(liveBpBase, ["officedex", token]);
    let closeCode;
    liveClient.ws.once("close", code => { closeCode = code; });
    subscribe(liveClient.ws, "live-bp");
    await waitForMessages(liveClient, 1);
    const liveServerSocket = liveServerSockets[0];
    assert.ok(liveServerSocket, "expected captured server TCP socket");
    // Each PNG base64 is ~3.8 MiB -> 4 frames = ~15.2 MiB > 12 MiB previewSendLimit (75% of 16 MiB).
    const livePng = paddedValidPngBase64(3_800_000);
    liveBpPublish(stored(turnStart("live-bp", 1)));
    liveServerSocket.cork();
    for (let i = 0; i < 4; i++) {
      liveBpPublish(slideFrame("live-bp", i, {
        svg: `<svg><text>Live BP ${i}</text></svg>`,
        assets: { "img.png": { data: livePng, mimeType: "image/png" } },
      }));
    }
    // Wait past stallTimeoutMs while corked so drainPreviews genuinely stalls & yields without 1009,
    // leaving revision 4 deferred in the cache and >= 4 MiB headroom under maxQueuedBytes.
    await delay(140);
    assert.equal(closeCode, undefined, "stalled live preview drain must NEVER close with 1009");
    assert.ok(
      liveServerSocket.writableLength <= 12 * 1024 * 1024 + 64 * 1024,
      `expected server buffer <= 12 MiB previewSendLimit, got ${liveServerSocket.writableLength}`,
    );
    assert.ok(
      liveServerSocket.writableLength >= 10 * 1024 * 1024,
      `expected first 3 frames (~11.4 MiB) buffered before 4th deferred, got ${liveServerSocket.writableLength}`,
    );
    // R23 P2-1: Simply uncork WITHOUT publishing any 5th slide -> deferred revision 4 MUST auto-resume!
    liveServerSocket.uncork();
    await expectCondition(() =>
      liveClient.messages.filter(m => m.type === "pptx.vibe_ops").length === 4,
    );
    assert.deepEqual(
      liveClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
      [1, 2, 3, 4],
      "deferred last frame (revision 4) must auto-resume after backpressure recovers without a new slide",
    );
    // Publish real production `turnEnd()` (with payload.turnId === "ppt") while corked & verify delivery + cache clear!
    liveServerSocket.cork();
    liveBpPublish(stored(turnEnd("live-bp", 2)));
    liveServerSocket.uncork();
    await expectCondition(() =>
      liveClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
    );
    assert.equal(closeCode, undefined, "live preview backpressure must NEVER close the WebSocket with 1009");
    const afterEndClient = await connect(liveBpBase, ["officedex", token]);
    subscribe(afterEndClient.ws, "live-bp");
    await roundTrip(afterEndClient.ws);
    assert.equal(
      afterEndClient.messages.filter(m => m.type === "pptx.vibe_ops").length,
      0,
      "real turnEnd() must clear cached previews",
    );

    // R22 P2-1 (post-stall ordering): When rev 4 is deferred after stall and a tiny rev 5 arrives
    // while still stalled, rev 5 MUST NOT skip ahead of rev 4; once uncorked both arrive as [1,2,3,4,5].
    const orderServerSockets = [];
    const { base: ordBase, publish: ordPublish, server: ordServer } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 1, stallTimeoutMs: 60, pollMs: 10 },
    });
    ordServer.on("connection", rawSocket => orderServerSockets.push(rawSocket));
    const ordClient = await connect(ordBase, ["officedex", token]);
    subscribe(ordClient.ws, "ord-bp");
    await waitForMessages(ordClient, 1);
    const ordServerSocket = orderServerSockets[0];
    ordPublish(stored(turnStart("ord-bp", 1)));
    ordServerSocket.cork();
    for (let i = 0; i < 4; i++) {
      ordPublish(slideFrame("ord-bp", i, {
        svg: `<svg><text>Ord ${i}</text></svg>`,
        assets: { "img.png": { data: livePng, mimeType: "image/png" } },
      }));
    }
    await delay(140);
    const bufferedBeforeTiny = ordServerSocket.writableLength;
    ordPublish(slideFrame("ord-bp", 4, { svg: "<svg><text>Tiny 4</text></svg>" }));
    // Tiny rev 5 must NOT jump ahead of cached rev 4 while stalled!
    assert.equal(
      ordServerSocket.writableLength,
      bufferedBeforeTiny,
      "tiny revision 5 must not bypass cached revision 4 while stalled",
    );
    ordServerSocket.uncork();
    await expectCondition(() =>
      ordClient.messages.filter(m => m.type === "pptx.vibe_ops").length === 5,
    );
    assert.deepEqual(
      ordClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
      [1, 2, 3, 4, 5],
      "post-stall publish must drain earlier cached revision 4 before revision 5",
    );

    // R22 P2-1 (same-epoch supersede during active live backpressure drain):
    // Cork after turn.start, push 4 x 3.8 MiB slides (revs 1..3 buffered, rev 4 actively waiting
    // inside drainPreviews), supersede rev 4's slide 3 in the SAME epoch (rev 5) + add rev 6,
    // then uncork and assert revisions [1, 2, 3, 5, 6] arrive in strict order without stale rev 4.
    const supServerSockets = [];
    const { base: supBase, publish: supPublish, server: supServer } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 1, stallTimeoutMs: 500, pollMs: 10 },
    });
    supServer.on("connection", rawSocket => supServerSockets.push(rawSocket));
    const supClient = await connect(supBase, ["officedex", token]);
    let supCloseCode;
    supClient.ws.once("close", code => { supCloseCode = code; });
    subscribe(supClient.ws, "sup-bp");
    await waitForMessages(supClient, 1);
    const supServerSocket = supServerSockets[0];
    supPublish(stored(turnStart("sup-bp", 1)));
    supServerSocket.cork();
    for (let i = 0; i < 4; i++) {
      supPublish(slideFrame("sup-bp", i, {
        svg: `<svg><text>Sup ${i}</text></svg>`,
        assets: { "img.png": { data: livePng, mimeType: "image/png" } },
      }));
    }
    await delay(25);
    supPublish(slideFrame("sup-bp", 3, { svg: "<svg><text>Superseded 3</text></svg>" }));
    supPublish(slideFrame("sup-bp", 4, { svg: "<svg><text>After Sup 4</text></svg>" }));
    supServerSocket.uncork();
    await expectCondition(() =>
      supClient.messages.some(m => m.type === "pptx.vibe_ops" && m.slideIndex === 4),
    );
    assert.deepEqual(
      supClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => [m.slideIndex, m.revision]),
      [[0, 1], [1, 2], [2, 3], [3, 5], [4, 6]],
      "same-epoch supersede during live backpressure must re-read deck and deliver revisions 5 & 6 without stale rev 4",
    );
    assert.equal(supCloseCode, undefined);

    // R24 P2-1: Partial drain recovery (buffer drops from ~11.4 MiB to 10 MiB — still ABOVE 8 MiB
    // highWaterBytes, BELOW 12 MiB previewSendLimit) MUST immediately send a deferred small frame
    // without waiting another full stallTimeoutMs (400ms) and without publishing any new slide!
    const partialServerSockets = [];
    const { base: partBase, publish: partPublish, server: partServer } = await setup(t, {
      readEvents: id => [turnStart(id, 1)],
      previewBackpressure: { highWaterBytes: 8 * 1024 * 1024, stallTimeoutMs: 400, pollMs: 15 },
    });
    partServer.on("connection", rawSocket => partialServerSockets.push(rawSocket));
    const partClient = await connect(partBase, ["officedex", token]);
    subscribe(partClient.ws, "partial-bp");
    await waitForMessages(partClient, 1);
    const partServerSocket = partialServerSockets[0];
    partPublish(stored(turnStart("partial-bp", 1)));
    partServerSocket.cork();
    // 3 x 3,950,000 (~11.85 MB <= 12 MiB = 12,582,912) + 1 x 900,000 (~12.75 MB > 12 MiB) -> rev 4 stalls!
    const partBigPng = paddedValidPngBase64(3_950_000);
    const smallPng = paddedValidPngBase64(900_000);
    for (let i = 0; i < 3; i++) {
      partPublish(slideFrame("partial-bp", i, {
        svg: `<svg><text>Part ${i}</text></svg>`,
        assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
      }));
    }
    partPublish(slideFrame("partial-bp", 3, {
      svg: "<svg><text>Part 3 Deferred</text></svg>",
      assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
    }));
    // Wait past 400ms stallTimeoutMs so rev 4 stalls and arms schedulePreviewResume.
    await delay(460);
    const wsState = partServerSocket._writableState;
    const realLengthDescriptor = Object.getOwnPropertyDescriptor(wsState, "length");
    const bufferedBeforePartialDrain = partServerSocket.writableLength;
    assert.ok(
      bufferedBeforePartialDrain >= 11_500_000 && bufferedBeforePartialDrain < 12_100_000,
      `expected only first 3 frames (~11.85 MB) written before partial drain, got ${bufferedBeforePartialDrain}`,
    );
    // Simulate partial drain to 10 MiB (> 8 MiB highWaterBytes, and 10 MiB + 900 KB <= 12 MiB previewSendLimit).
    let simulatedBuffered = 10 * 1024 * 1024;
    let writesAfterPartialDrain = 0;
    const origWrite = partServerSocket.write.bind(partServerSocket);
    partServerSocket.write = (...args) => {
      writesAfterPartialDrain += 1;
      return origWrite(...args);
    };
    Object.defineProperty(wsState, "length", {
      get: () => simulatedBuffered,
      set: v => { simulatedBuffered = v; },
      configurable: true,
    });
    const partialStartedAt = performance.now();
    try {
      partServerSocket.emit("drain");
      await expectCondition(() => writesAfterPartialDrain > 0, 200);
      const partialElapsedMs = performance.now() - partialStartedAt;
      assert.ok(
        partialElapsedMs < 200,
        `partial drain (10 MiB > 8 MiB highWaterBytes) must send deferred rev 4 immediately instead of waiting 400ms, took ${Math.round(partialElapsedMs)}ms`,
      );
    } finally {
      if (realLengthDescriptor) Object.defineProperty(wsState, "length", realLengthDescriptor);
      partServerSocket.write = origWrite;
      partServerSocket.uncork();
    }
    await expectCondition(() =>
      partClient.messages.filter(m => m.type === "pptx.vibe_ops").length === 4,
    );
    assert.deepEqual(
      partClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
      [1, 2, 3, 4],
    );

    // R25 P2-1: Verify BOTH additional partial-drain timings (buffer drops to 10 MiB, > 8 MiB highWaterBytes,
    // <= 12 MiB previewSendLimit) send immediately (< 200ms) instead of waiting another 400ms stallTimeoutMs:
    // (A) partial drain occurs DURING the first waitForSocketCapacity;
    // (B) a new frame arrives right BEFORE partial drain while schedulePreviewResume is armed.
    for (const timing of ["during-first-wait", "new-frame-before-drain"]) {
      const tSockets = [];
      const sid = `partial-${timing}`;
      const { base: tBase, publish: tPublish, server: tServer } = await setup(t, {
        readEvents: id => [turnStart(id, 1)],
        previewBackpressure: { highWaterBytes: 8 * 1024 * 1024, stallTimeoutMs: 400, pollMs: 15 },
      });
      tServer.on("connection", rawSocket => tSockets.push(rawSocket));
      const tClient = await connect(tBase, ["officedex", token]);
      subscribe(tClient.ws, sid);
      await waitForMessages(tClient, 1);
      const tServerSocket = tSockets[0];
      tPublish(stored(turnStart(sid, 1)));
      tServerSocket.cork();
      for (let i = 0; i < 3; i++) {
        tPublish(slideFrame(sid, i, {
          svg: `<svg><text>${timing} ${i}</text></svg>`,
          assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
        }));
      }
      tPublish(slideFrame(sid, 3, {
        svg: `<svg><text>${timing} 3</text></svg>`,
        assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
      }));
      if (timing === "during-first-wait") {
        // Wait only 30ms so drainPreviews is still inside its FIRST 400ms waitForSocketCapacity.
        await delay(30);
      } else {
        // Wait past 400ms so schedulePreviewResume is armed, then publish a new small frame rev 5 BEFORE partial drain!
        await delay(460);
        tPublish(slideFrame(sid, 4, { svg: `<svg><text>${timing} 4</text></svg>` }));
      }
      const tWsState = tServerSocket._writableState;
      const tRealDesc = Object.getOwnPropertyDescriptor(tWsState, "length");
      let tSimBuffered = 10 * 1024 * 1024;
      let tWrites = 0;
      const tOrigWrite = tServerSocket.write.bind(tServerSocket);
      tServerSocket.write = (...args) => {
        tWrites += 1;
        return tOrigWrite(...args);
      };
      Object.defineProperty(tWsState, "length", {
        get: () => tSimBuffered,
        set: v => { tSimBuffered = v; },
        configurable: true,
      });
      const tStart = performance.now();
      try {
        tServerSocket.emit("drain");
        await expectCondition(() => tWrites > 0, 200);
        const tElapsed = performance.now() - tStart;
        assert.ok(
          tElapsed < 200,
          `${timing}: partial drain to 10 MiB must send immediately (< 200ms vs 400ms stall), took ${Math.round(tElapsed)}ms`,
        );
      } finally {
        if (tRealDesc) Object.defineProperty(tWsState, "length", tRealDesc);
        tServerSocket.write = tOrigWrite;
        tServerSocket.uncork();
      }
      const expectedRevs = timing === "during-first-wait" ? [1, 2, 3, 4] : [1, 2, 3, 4, 5];
      await expectCondition(() =>
        tClient.messages.filter(m => m.type === "pptx.vibe_ops").length === expectedRevs.length,
      );
      assert.deepEqual(
        tClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
        expectedRevs,
      );
    }

    // R26 P2-1: Two queued frames (rev 4 + rev 5) during first wait -> partial drain to 10 MiB ->
    // immediate `turn.end` (far before 400ms stallTimeoutMs): BOTH rev 4 AND rev 5 MUST flush
    // immediately before `turn.end` clears cache (never dropping the 2nd queued frame!).
    {
      const qSockets = [];
      const qSid = "partial-two-queued-turn-end";
      const { base: qBase, publish: qPublish, server: qServer } = await setup(t, {
        readEvents: id => [turnStart(id, 1)],
        previewBackpressure: { highWaterBytes: 8 * 1024 * 1024, stallTimeoutMs: 400, pollMs: 15 },
      });
      qServer.on("connection", rawSocket => qSockets.push(rawSocket));
      const qClient = await connect(qBase, ["officedex", token]);
      let qCloseCode;
      qClient.ws.once("close", code => { qCloseCode = code; });
      subscribe(qClient.ws, qSid);
      await waitForMessages(qClient, 1);
      const qServerSocket = qSockets[0];
      qPublish(stored(turnStart(qSid, 1)));
      qServerSocket.cork();
      for (let i = 0; i < 3; i++) {
        qPublish(slideFrame(qSid, i, {
          svg: `<svg><text>Q ${i}</text></svg>`,
          assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
        }));
      }
      // Enqueue TWO frames (rev 4 = 900 KB, rev 5 = tiny) while inside first waitForSocketCapacity.
      qPublish(slideFrame(qSid, 3, {
        svg: "<svg><text>Q 3</text></svg>",
        assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
      }));
      qPublish(slideFrame(qSid, 4, { svg: "<svg><text>Q 4</text></svg>" }));
      await delay(30);
      const qWsState = qServerSocket._writableState;
      const qRealDesc = Object.getOwnPropertyDescriptor(qWsState, "length");
      let qSimBuffered = 10 * 1024 * 1024;
      let qWrites = 0;
      const qOrigWrite = qServerSocket.write.bind(qServerSocket);
      qServerSocket.write = (...args) => {
        qWrites += 1;
        return qOrigWrite(...args);
      };
      Object.defineProperty(qWsState, "length", {
        get: () => qSimBuffered,
        set: v => { qSimBuffered = v; },
        configurable: true,
      });
      try {
        qServerSocket.emit("drain");
        // Wait briefly (< 100ms, well below 400ms stallTimeoutMs) for BOTH rev 4 and rev 5 to flush,
        // then immediately publish `turn.end`!
        await expectCondition(() => qWrites >= 2, 150);
        qPublish(stored(turnEnd(qSid, 2)));
      } finally {
        if (qRealDesc) Object.defineProperty(qWsState, "length", qRealDesc);
        qServerSocket.write = qOrigWrite;
        qServerSocket.uncork();
      }
      await expectCondition(() =>
        qClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
      );
      assert.deepEqual(
        qClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
        [1, 2, 3, 4, 5],
        "both queued frames must flush immediately on partial drain before turn.end clears cache",
      );
      assert.equal(qCloseCode, undefined);
    }

    // R27 P2-1: Same-tick `turn.end` published right after buffer drops to 10 MiB (WITHOUT waiting
    // for async `drain` resume microtask!) MUST synchronously flush all fittable cached frames
    // (`[4, 5]`) before clearing cache and sending `turn.end`.
    {
      const stSockets = [];
      const stSid = "partial-same-tick-turn-end";
      const { base: stBase, publish: stPublish, server: stServer } = await setup(t, {
        readEvents: id => [turnStart(id, 1)],
        previewBackpressure: { highWaterBytes: 8 * 1024 * 1024, stallTimeoutMs: 400, pollMs: 15 },
      });
      stServer.on("connection", rawSocket => stSockets.push(rawSocket));
      const stClient = await connect(stBase, ["officedex", token]);
      let stCloseCode;
      stClient.ws.once("close", code => { stCloseCode = code; });
      subscribe(stClient.ws, stSid);
      await waitForMessages(stClient, 1);
      const stServerSocket = stSockets[0];
      stPublish(stored(turnStart(stSid, 1)));
      stServerSocket.cork();
      for (let i = 0; i < 3; i++) {
        stPublish(slideFrame(stSid, i, {
          svg: `<svg><text>ST ${i}</text></svg>`,
          assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
        }));
      }
      stPublish(slideFrame(stSid, 3, {
        svg: "<svg><text>ST 3</text></svg>",
        assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
      }));
      stPublish(slideFrame(stSid, 4, { svg: "<svg><text>ST 4</text></svg>" }));
      await delay(30);
      const stWsState = stServerSocket._writableState;
      const stRealDesc = Object.getOwnPropertyDescriptor(stWsState, "length");
      let stSimBuffered = 10 * 1024 * 1024;
      Object.defineProperty(stWsState, "length", {
        get: () => stSimBuffered,
        set: v => { stSimBuffered = v; },
        configurable: true,
      });
      try {
        // Emit drain AND publish `turn.end` in the VERY SAME synchronous tick (zero await between)!
        stServerSocket.emit("drain");
        stPublish(stored(turnEnd(stSid, 2)));
      } finally {
        if (stRealDesc) Object.defineProperty(stWsState, "length", stRealDesc);
        stServerSocket.uncork();
      }
      await expectCondition(() =>
        stClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
      );
      assert.deepEqual(
        stClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
        [1, 2, 3, 4, 5],
        "same-tick turn.end after partial drain must synchronously flush fittable frames [4, 5] before clearing cache",
      );
      assert.equal(stCloseCode, undefined);
    }

    // R28 P2-1 / R29 P2-1: Both BEFORE and AFTER `stallTimeoutMs` (when `schedulePreviewResume` is
    // armed on `"drain"`), same-tick `drain` + `turn.end` MUST NOT flush pending previews for
    // `stopped` / `failed` / `cancelled`, while `completed` flushes fittable `[4, 5]` before `turn.end`.
    for (const postStall of [false, true]) {
      for (const outcome of ["stopped", "failed", "cancelled", "completed"]) {
        if (!postStall && (outcome === "cancelled" || outcome === "completed")) continue;
        const noFlushSockets = [];
        const nfSid = `partial-end-${postStall ? "post" : "pre"}-${outcome}`;
        const { base: nfBase, publish: nfPublish, server: nfServer } = await setup(t, {
          readEvents: id => [turnStart(id, 1)],
          previewBackpressure: { highWaterBytes: 8 * 1024 * 1024, stallTimeoutMs: postStall ? 40 : 400, pollMs: 10 },
        });
        nfServer.on("connection", rawSocket => noFlushSockets.push(rawSocket));
        const nfClient = await connect(nfBase, ["officedex", token]);
        let nfCloseCode;
        nfClient.ws.once("close", code => { nfCloseCode = code; });
        subscribe(nfClient.ws, nfSid);
        await waitForMessages(nfClient, 1);
        const nfServerSocket = noFlushSockets[0];
        nfPublish(stored(turnStart(nfSid, 1)));
        nfServerSocket.cork();
        for (let i = 0; i < 3; i++) {
          nfPublish(slideFrame(nfSid, i, {
            svg: `<svg><text>NF ${outcome} ${i}</text></svg>`,
            assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
          }));
        }
        nfPublish(slideFrame(nfSid, 3, {
          svg: `<svg><text>NF ${outcome} 3</text></svg>`,
          assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
        }));
        nfPublish(slideFrame(nfSid, 4, { svg: `<svg><text>NF ${outcome} 4</text></svg>` }));
        await delay(postStall ? 90 : 30);
        const nfWsState = nfServerSocket._writableState;
        const nfRealDesc = Object.getOwnPropertyDescriptor(nfWsState, "length");
        let nfSimBuffered = 10 * 1024 * 1024;
        Object.defineProperty(nfWsState, "length", {
          get: () => nfSimBuffered,
          set: v => { nfSimBuffered = v; },
          configurable: true,
        });
        try {
          nfServerSocket.emit("drain");
          nfPublish(stored(turnEnd(nfSid, 2, "ppt", outcome)));
        } finally {
          if (nfRealDesc) Object.defineProperty(nfWsState, "length", nfRealDesc);
          nfServerSocket.uncork();
        }
        await expectCondition(() =>
          nfClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
        );
        await roundTrip(nfClient.ws);
        const expected = outcome === "completed" ? [1, 2, 3, 4, 5] : [1, 2, 3];
        assert.deepEqual(
          nfClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
          expected,
          `postStall=${postStall} outcome="${outcome}" expected revisions ${JSON.stringify(expected)}`,
        );
        assert.equal(nfCloseCode, undefined);
      }
    }

    // R30 P2-1: After backpressure stall timeout arms `cancelPreviewResume`, if socket buffer recovers
    // BEFORE `drain` fires and a NEW preview frame arrives in the same tick as `turn.end`, the new-frame
    // recovery path MUST share the same deferred microtask check as `drain`/poll:
    // - stopped / failed / cancelled: ONLY already-sent frames [1, 2, 3] + turn.end (no backlogged or new frames)
    // - completed: flush all fittable frames [1, 2, 3, 4, 5, 6] + turn.end
    // - active turn (no turn.end): microtask resumes and flushes [1, 2, 3, 4, 5] immediately.
    for (const outcome of ["stopped", "failed", "cancelled", "completed", null]) {
      const nrServerSockets = [];
      const { base: nrBase, publish: nrPublish, server: nrServer } = await setup(t, {
        previewBackpressure: { highWaterBytes: 12 * 1024 * 1024, stallTimeoutMs: 50, pollMs: 25 },
      });
      nrServer.on("connection", rawSocket => nrServerSockets.push(rawSocket));
      const nrClient = await connect(nrBase, ["officedex", token]);
      let nrCloseCode;
      nrClient.ws.once("close", code => { nrCloseCode = code; });
      const nrSid = `nr-${outcome ?? "active"}`;
      subscribe(nrClient.ws, nrSid);
      await roundTrip(nrClient.ws);
      const nrServerSocket = nrServerSockets[0];
      assert.ok(nrServerSocket, `expected server socket for nr-${outcome ?? "active"}`);
      nrPublish(stored(turnStart(nrSid, 1)));
      nrServerSocket.cork();
      for (let i = 0; i < 3; i++) {
        nrPublish(slideFrame(nrSid, i, {
          svg: `<svg><text>NR ${outcome ?? "active"} ${i}</text></svg>`,
          assets: { "img.png": { data: partBigPng, mimeType: "image/png" } },
        }));
      }
      // Frame 4 (rev 4) stalls and triggers stallTimeoutMs -> arms `cancelPreviewResume`.
      nrPublish(slideFrame(nrSid, 3, {
        svg: `<svg><text>NR ${outcome ?? "active"} 3</text></svg>`,
        assets: { "img.png": { data: smallPng, mimeType: "image/png" } },
      }));
      await delay(90);
      const nrWsState = nrServerSocket._writableState;
      const nrRealDesc = Object.getOwnPropertyDescriptor(nrWsState, "length");
      let nrSimBuffered = 0;
      Object.defineProperty(nrWsState, "length", {
        get: () => nrSimBuffered,
        set: v => { nrSimBuffered = v; },
        configurable: true,
      });
      try {
        // Buffer has recovered (`nrSimBuffered = 0`) WITHOUT emitting `drain`.
        // Publish two new frames (revs 5 and 6) and synchronously publish `turn.end` (when outcome != null).
        nrPublish(slideFrame(nrSid, 4, { svg: `<svg><text>NR ${outcome ?? "active"} 4</text></svg>` }));
        nrPublish(slideFrame(nrSid, 5, { svg: `<svg><text>NR ${outcome ?? "active"} 5</text></svg>` }));
        if (outcome !== null) {
          nrPublish(stored(turnEnd(nrSid, 2, "ppt", outcome)));
        }
      } finally {
        if (nrRealDesc) Object.defineProperty(nrWsState, "length", nrRealDesc);
        nrServerSocket.uncork();
      }
      if (outcome !== null) {
        await expectCondition(() =>
          nrClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
        );
        await roundTrip(nrClient.ws);
        const expected = outcome === "completed" ? [1, 2, 3, 4, 5, 6] : [1, 2, 3];
        assert.deepEqual(
          nrClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
          expected,
          `new-frame same-tick outcome="${outcome}" expected revisions ${JSON.stringify(expected)}`,
        );
      } else {
        await expectCondition(() =>
          nrClient.messages.filter(m => m.type === "pptx.vibe_ops").length === 6,
        );
        assert.deepEqual(
          nrClient.messages.filter(m => m.type === "pptx.vibe_ops").map(m => m.revision),
          [1, 2, 3, 4, 5, 6],
          "active turn with new frames on recovered buffer must still resume via microtask",
        );
      }
      assert.equal(nrCloseCode, undefined);
    }

    // R22 P2-2 + R24 P3-3: Reconnect replay with 16 cached slides (~15.4 MiB) on a corked socket
    // MUST enforce the 12 MiB previewSendLimit (preserving 25% headroom), NEVER close with 1009,
    // and `turnEnd()` ALONE (WITHOUT publishing any new `turn.start`) MUST synchronously cancel the
    // active 4,321ms backpressure wait timer inside `waitForSocketCapacity`.
    const replayGate = Promise.withResolvers();
    const replayServerSockets = [];
    const uniquePollMs = 4_321;
    const { base: repBase, publish: repPublish, server: repServer } = await setup(t, {
      readEvents: async id => {
        await replayGate.promise;
        return [turnStart(id, 1)];
      },
      previewBackpressure: { highWaterBytes: 12 * 1024 * 1024, stallTimeoutMs: uniquePollMs, pollMs: uniquePollMs },
    });
    repServer.on("connection", rawSocket => replayServerSockets.push(rawSocket));
    repPublish(stored(turnStart("replay-bp", 1)));
    const replayPng = paddedValidPngBase64(980_000);
    for (let i = 0; i < 16; i++) {
      repPublish(slideFrame("replay-bp", i, {
        svg: `<svg><text>Replay ${i}</text></svg>`,
        assets: { "img.png": { data: replayPng, mimeType: "image/png" } },
      }));
    }
    const repClient = await connect(repBase, ["officedex", token]);
    let repCloseCode;
    repClient.ws.once("close", code => { repCloseCode = code; });
    subscribe(repClient.ws, "replay-bp");
    await roundTrip(repClient.ws);
    const repServerSocket = replayServerSockets[0];
    assert.ok(repServerSocket, "expected captured reconnect server socket");

    const trackedTimers = new Set();
    let createdUniqueTimers = 0;
    let clearedUniqueTimers = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === uniquePollMs) {
        createdUniqueTimers += 1;
        trackedTimers.add(handle);
      }
      return handle;
    };
    globalThis.clearTimeout = handle => {
      if (trackedTimers.delete(handle)) clearedUniqueTimers += 1;
      return origClearTimeout(handle);
    };
    try {
      repServerSocket.cork();
      replayGate.resolve();
      // Wait until frames 1..12 fill up to 12 MiB and frame 13 actively registers its 4,321ms wait timer.
      await expectCondition(() => createdUniqueTimers >= 1);
      assert.equal(clearedUniqueTimers, 0, "backpressure wait timer must still be active before turn.end");
      assert.equal(repCloseCode, undefined, "actively waiting reconnect replay must NEVER close with 1009");
      assert.ok(
        repServerSocket.writableLength <= 12 * 1024 * 1024 + 64 * 1024,
        `reconnect replay must respect 12 MiB previewSendLimit, got ${repServerSocket.writableLength}`,
      );
      // Publish ONLY real turnEnd() (NO new turn.start!) -> MUST synchronously cancel the active wait timer!
      repPublish(stored(turnEnd("replay-bp", 2)));
      assert.equal(
        clearedUniqueTimers,
        createdUniqueTimers,
        "turn.end alone must immediately cancel the active reconnect backpressure wait timer",
      );
      repServerSocket.uncork();
      await expectCondition(() =>
        repClient.messages.some(m => m.type === "session.event" && m.event.type === "turn.end"),
      );
      assert.equal(repCloseCode, undefined, "turn.end after capped reconnect replay must NOT trigger 1009");
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

async function expectCondition(check, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(check(), "Condition was not met before timeout");
}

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

test("the production gateway returns 401 or 403 before upgrading unauthorized stream requests", { timeout: 5_000 }, async t => {
  let reads = 0;
  const gateway = await startGateway({ token, routes: [], readEvents: () => { reads++; return []; } });
  t.after(() => gateway.close());
  const base = `ws://127.0.0.1:${gateway.port}`;
  const protocols = ["officedex", token];
  for (const [options, status] of [
    [{}, 401],
    [{ protocols: ["officedex"] }, 401],
    [{ protocols: ["officedex", "b".repeat(64)] }, 403],
    [{ protocols: [token] }, 403],
    [{ protocols, origin: "https://other.example" }, 403],
    [{ protocols, headers: { host: "localhost" } }, 403],
  ]) {
    assert.equal(await rejected(base, "/v1/stream", options), status);
  }
  assert.equal(reads, 0);
  const client = await connect(base, protocols);
  assert.equal(client.ws.protocol, "officedex");
  subscribe(client.ws, "deck");
  await roundTrip(client.ws);
  assert.equal(reads, 1);
});

test("the reserved workspace subscription receives artifact changes without session replay or dispatch", { timeout: 5_000 }, async t => {
  const reads = [];
  const { base, publish } = await setup(t, { readEvents: id => {
    reads.push(id);
    return [event(id, 1)];
  } });
  const id = "workspace-artifacts";
  const client = await connect(base, ["officedex", token]);
  subscribe(client.ws, id);
  await roundTrip(client.ws);

  assert.throws(() => publish(toolRequest("call", id)), /No editor is subscribed/);
  publish(stored(event(id, 2)));
  publish({ type: "pptx.vibe_ops", sessionId: id, taskId: "deck", slideIndex: 0, svg: "<svg />", phase: "ready" });
  const artifact = { type: "artifact.changed", fileId: "file", filePath: "/output/deck.pptx",
    sha256: "b".repeat(64), source: "officecli" };
  publish(artifact);
  await waitForMessages(client, 1);
  await roundTrip(client.ws);
  assert.deepEqual(client.messages, [artifact]);
  assert.deepEqual(reads, []);

  send(client.ws, { type: "session.unsubscribe", sessionId: id });
  await roundTrip(client.ws);
  publish(artifact);
  await roundTrip(client.ws);
  assert.deepEqual(client.messages, [artifact]);
  await expectPolicyClose(client.ws, { type: "session.subscribe", sessionId: "WORKSPACE-ARTIFACTS" });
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
  const second = await connect(base, ["officedex", token]);
  const disconnected = [authenticated, second].map(({ ws }) => once(ws, "close"));
  await close();
  await Promise.all(disconnected);
  await close();
  assert.equal(server.listenerCount("upgrade"), 0);
});
