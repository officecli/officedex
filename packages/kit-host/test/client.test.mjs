import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { KitClient } from "../src/client.mjs";
import { decoder, jsonFrame, JSON_LIMIT, STREAM_LIMIT, streamHeader } from "../src/frames.mjs";

function peer(t, options) {
  const child = new EventEmitter();
  child.stdio = Array.from({ length: 5 }, () => new PassThrough());
  [child.stdin, child.stdout, child.stderr] = child.stdio;
  child.kill = () => { child.killed = true; };
  const client = new KitClient(child, options);
  t.after(() => { client.close(); });
  const reply = value => child.stdout.write(jsonFrame(value));
  const ready = () => reply({ ready: true, protocolVersion: "5" });
  return { client, child, ready, reply };
}

test("close waits for the Kit process and its pipes before work directory cleanup", async t => {
  const { client, child } = peer(t);
  let done = false;
  const closed = client.close();
  closed.then(() => { done = true; });
  assert.equal(child.killed, true);
  assert.equal(client.close(), closed);
  child.emit("exit", 0, null);
  await setImmediate();
  assert.equal(done, false);
  child.emit("close", 0, null);
  await closed;
  assert.equal(done, true);
});

test("waits for a valid proactive handshake before writing flat UTF-8 commands", async t => {
  const { client, child, ready, reply } = peer(t);
  const commands = [];
  child.stdin.on("data", decoder(false, cmd => {
    commands.push(cmd);
    reply({ id: cmd.id, ok: true });
  }));
  const request = client.request("open", { path: "\u4e2d.docx" });
  await setImmediate();
  assert.deepEqual(commands, []);
  ready();
  await request;
  assert.deepEqual(commands, [{ id: "1", op: "open", path: "\u4e2d.docx" }]);
});

test("rejects wrong version and every queued request", async t => {
  const { client, reply, child } = peer(t);
  const request = client.request("new");
  reply({ ready: true, protocolVersion: 5 });
  await assert.rejects(client.ready, /invalid kit ready/);
  await assert.rejects(request, /invalid kit ready/);
  assert.ok(child.killed);
});

for (const first of ["bytes", "json"]) {
  test(`reassembles a fragmented 5 MiB stream with ${first} first`, async t => {
    const { client, ready, child, reply } = peer(t);
    const id = 0xfffffffffffffff1n;
    const body = Buffer.alloc(5 * 1024 * 1024, 0xa5);
    child.stdin.on("data", decoder(false, cmd => {
      const json = () => reply({ id: cmd.id, ok: true, stream: String(id), length: body.length });
      if (first === "json") json();
      const pipe = child.stdio[4];
      for (const byte of streamHeader(id, body.length)) pipe.write(Buffer.of(byte));
      for (let at = 0; at < body.length; at += 8191) pipe.write(body.subarray(at, at + 8191));
      if (first === "bytes") json();
    }));
    ready();
    const { bytes } = await client.request("font-read", { resourceId: "sample" });
    assert.deepEqual(bytes, body);
  });
}

test("drains a full upload transaction before sending another command", async t => {
  const { client, child, ready, reply } = peer(t);
  const trace = [];
  child.stdio[3].on("data", decoder(true, (id, bytes) => {
    assert.equal(id, 99n);
    trace.push(bytes.toString());
  }));
  child.stdin.on("data", decoder(false, cmd => {
    trace.push(cmd.op);
    reply({ ok: true, id: cmd.id, stream: "99" });
  }));
  ready();
  await Promise.all([client.store({ documentId: "d", extension: "png" }, Buffer.from("image")), client.request("save", { documentId: "d" })]);
  assert.deepEqual(trace, ["begin-media-write", "image", "finish-media-write", "save"]);
});

test("reports operation errors without losing the transport", async t => {
  const { client, child, ready, reply } = peer(t);
  child.stdin.on("data", decoder(false, cmd => {
    reply(cmd.op === "open" ? { id: cmd.id, ok: false, code: "not-found", error: "missing" } : { id: cmd.id, ok: true });
  }));
  ready();
  await assert.rejects(client.request("open"), { code: "not-found" });
  await assert.rejects(client.request("open", { workingRevision: 1 }), /reserved/);
  assert.equal((await client.request("new")).ok, true);
});

for (const [stream, length] of [["123", 1], ["124", 0]]) {
  test(`rejects incorrect binary association (${stream}, ${length})`, async t => {
    const { client, child, ready, reply } = peer(t);
    child.stdin.on("data", decoder(false, cmd => {
      child.stdio[4].write(streamHeader(123n, 0));
      reply({ id: cmd.id, ok: true, stream, length });
    }));
    ready();
    await assert.rejects(client.request("open-media-read"), /mismatch/);
    assert.ok(child.killed);
  });
}

test("rejects oversized frames from headers alone", () => {
  const json = Buffer.alloc(4);
  json.writeUInt32BE(JSON_LIMIT + 1);
  assert.throws(() => decoder(false, assert.fail)(json), /too large/);
  const binary = Buffer.alloc(16);
  binary.writeBigUInt64BE(BigInt(STREAM_LIMIT + 1), 8);
  assert.throws(() => decoder(true, assert.fail)(binary), /too large/);
});

test("times out if binary metadata arrives without bytes", async t => {
  const { client, child, ready, reply } = peer(t, { timeoutMs: 50 });
  child.stdin.on("data", decoder(false, cmd => reply({ id: cmd.id, ok: true, stream: "16", length: 1 })));
  ready();
  await assert.rejects(client.request("font-read"), /timed out/);
  assert.ok(child.killed);
});
