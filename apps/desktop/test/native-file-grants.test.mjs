import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { attachNativeFileGrants } from "../native-file-grants.mjs";

function child() {
  const channel = new EventEmitter();
  channel.connected = true;
  channel.sent = [];
  channel.send = (message, callback) => { channel.sent.push(message); callback(); };
  return channel;
}

const file = resolve(tmpdir(), "report.docx");
const canonical = resolve(tmpdir(), "canonical", "report.docx");

test("the supervised child's grant acknowledgement supplies the canonical path", async t => {
  const channel = child();
  const grants = attachNativeFileGrants(channel, async () => null);
  t.after(grants.close);
  let settled = false;
  const granted = grants.grant(file).finally(() => { settled = true; });
  const [request] = channel.sent;
  assert.deepEqual(request, { type: "desktop:file-grant", id: request.id, path: file });
  channel.emit("message", { type: "host:file-granted", id: "wrong", path: canonical });
  await Promise.resolve();
  assert.equal(settled, false);
  channel.emit("message", { type: "host:file-granted", id: request.id, path: canonical });
  assert.equal(await granted, canonical);
});

test("rejected, unanswered, and disconnected grants fail", async t => {
  const channel = child();
  const grants = attachNativeFileGrants(channel, async () => null, 20);
  t.after(grants.close);
  await assert.rejects(grants.grant("relative.docx"), /absolute/);
  const malformed = grants.grant(file);
  channel.emit("message", { type: "host:file-granted", id: channel.sent.at(-1).id, path: "relative" });
  await assert.rejects(malformed, /rejected/);
  await assert.rejects(grants.grant(file), /timed out/);
  const disconnected = grants.grant(file);
  channel.connected = false;
  channel.emit("disconnect");
  await assert.rejects(disconnected, /unavailable/);
  await assert.rejects(grants.grant(file), /unavailable/);
  assert.equal(channel.listenerCount("message"), 0);
});

test("picker replies use the native result and distinguish cancellation and picker failure", async t => {
  const channel = child();
  const choices = [file, null, "relative.txt"];
  const grants = attachNativeFileGrants(channel, async () => choices.shift());
  t.after(grants.close);
  for (const [id, reply] of [
    ["selected", { path: file }], ["cancelled", { path: null }], ["failed", { error: "Desktop file picker unavailable" }],
  ]) {
    channel.emit("message", { type: "host:pick-file", id, path: canonical });
    await Promise.resolve();
    assert.deepEqual(channel.sent.at(-1), { type: "desktop:file-selected", id, ...reply });
  }
});
