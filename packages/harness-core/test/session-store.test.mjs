import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { once } from "node:events";
import { createSessionDisk } from "../src/session-disk.ts";
import { SessionStore } from "../src/session-store.ts";

const create = { type: "session.created", payload: { title: "Example", folderId: "local" } };
const message = { type: "user.message", payload: { messageId: "m1", text: "文档\nsecond line" } };
function setup(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-session-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync), () => 123);
  store.append("case", create);
  return { root, store, log: path.join(root, "case/session.v1.jsonl") };
}

test("approval revocations validate the key and timestamp and allow an explicit reset", t => {
  const { store } = setup(t);
  const revoke = payload => store.append("case", { type: "approval.revoked", payload });
  for (const invalid of [{ grantKey: "" }, { grantKey: 1 }, { key: "misnamed" }, { revokedAt: -1 }]) {
    assert.throws(() => revoke(invalid), /Invalid/);
  }
  revoke({ grantKey: "local_scripts", revokedAt: 12 });
  revoke({});
  assert.deepEqual(store.read("case").slice(1).map(e => e.payload), [{ grantKey: "local_scripts", revokedAt: 12 }, {}]);
});

test("append-only JSONL round trips Unicode and assigns consecutive revisions", t => {
  const { log, store } = setup(t);
  const original = fs.readFileSync(log);
  assert.equal(store.append("case", message, 1).seq, 2);
  assert.deepEqual(fs.readFileSync(log).subarray(0, original.length), original);
  assert.deepEqual(store.read("case").map(e => [e.seq, e.type, e.at]), [[1, "session.created", 123], [2, "user.message", 123]]);
  assert.deepEqual(store.read("case")[1].payload, message.payload);
  assert.equal(fs.readFileSync(log, "utf8").trimEnd().split("\n").length, 2);
  assert.throws(() => store.append("case", message, 1), /conflict/);
  assert.throws(() => store.append("case", create), /Invalid/);
  assert.equal(store.read("case").length, 2);
});

test("repairing an incomplete UTF-8 tail preserves every committed byte", t => {
  const { log, store } = setup(t);
  const original = fs.readFileSync(log);
  fs.appendFileSync(log, Buffer.from([123, 34, 0xe6, 0x96]));
  assert.equal(store.read("case").length, 1);
  assert.deepEqual(fs.readFileSync(log), original);
  const second = store.append("case", message);
  fs.truncateSync(log, fs.statSync(log).size - 1);
  assert.deepEqual(store.read("case")[1], second);
  assert.equal(fs.readFileSync(log).at(-1), 10);
});

test("append repairs a torn journal without truncating through the append handle", t => {
  const { root, log } = setup(t);
  const original = fs.readFileSync(log);
  fs.appendFileSync(log, '{"type":');
  const modes = new Map();
  const disk = createSessionDisk(root, {
    ...fs,
    openSync(file, flags, mode) {
      const fd = fs.openSync(file, flags, mode);
      modes.set(fd, flags);
      return fd;
    },
    ftruncateSync(fd, length) {
      assert.equal(modes.get(fd), "r+");
      fs.ftruncateSync(fd, length);
    },
  }, DatabaseSync);
  const store = new SessionStore(disk);
  const next = store.append("case", message, 1);
  assert.deepEqual(fs.readFileSync(log).subarray(0, original.length), original);
  assert.deepEqual(store.read("case")[1], next);
});

test("a corrupt committed line, version mismatch or sequence gap fails without rewriting", t => {
  const { log, store } = setup(t);
  const base = fs.readFileSync(log);
  const event = { ...message, schemaVersion: 1, sessionId: "case", seq: 2, at: 123 };
  for (const tail of ["broken\n", JSON.stringify({ ...event, schemaVersion: 2 }), JSON.stringify({ ...event, seq: 4 })]) {
    const bytes = Buffer.concat([base, Buffer.from(tail)]);
    fs.writeFileSync(log, bytes);
    assert.throws(() => store.append("case", message), /Corrupt|Invalid/);
    assert.deepEqual(fs.readFileSync(log), bytes);
  }
});

test("refuses path components and links to another session", t => {
  const { root, store } = setup(t);
  for (const id of ["../case", ".", "Case/name", "aux", "case\\other", ""]) {
    assert.throws(() => store.read(id), /Invalid session id/);
  }
  fs.symlinkSync(path.join(root, "case"), path.join(root, "alias"), "dir");
  assert.throws(() => store.read("alias"), /Invalid session directory/);
});

test("rejects invalid event bodies before appending", t => {
  const { store, log } = setup(t);
  const original = fs.readFileSync(log);
  for (const event of [
    { type: "turn.end", payload: { turnId: "t", outcome: "unknown" } },
    { type: "turn.start", payload: { turnId: "t", messageId: "m", batch: [{ fileId: "a", name: "A" }, { fileId: "a", name: "B" }] } },
    { type: "turn.end", payload: { turnId: "t", outcome: "failed", checkpoint: { path: "checkpoint", retryable: true, readyPages: 3, totalPages: 1 } } },
    { type: "turn.end", payload: { turnId: "t", outcome: "completed", edit: { status: "saved", suggestion: {} } } },
    { type: "step.end", payload: { turnId: "t", stepId: "s", item: { fileId: "a", status: "unknown" } } },
    { type: "step.end", payload: { turnId: "t", stepId: "s", outline: [{ slide: 0, title: "Title", state: "ready" }] } },
    { type: "tool.call", payload: { turnId: "t", callId: "c", name: "schema", args: [] } },
    { type: "assistant.message", payload: { turnId: "t", text: "", calls: [null] } },
    { type: "compaction.applied", payload: { summary: "overshoots", throughSeq: 2 } },
  ]) assert.throws(() => store.append("case", event), /Invalid/);
  assert.deepEqual(fs.readFileSync(log), original);
});

const imports = `
  import * as fs from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  import { SessionStore } from ${JSON.stringify(new URL("../src/session-store.ts", import.meta.url).href)};
  import { createSessionDisk } from ${JSON.stringify(new URL("../src/session-disk.ts", import.meta.url).href)};
  const store = new SessionStore(createSessionDisk(process.argv[1], fs, DatabaseSync));
`;
test("independent writer processes never reuse a sequence number", async t => {
  const { root, store } = setup(t);
  const script = imports + `for (let i=0; i<16; i++) store.append("case", {type:"system.message",payload:{text:process.pid+"-"+i}});`;
  await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script, root])));
  const events = store.read("case");
  assert.deepEqual(events.map(e => e.seq), Array.from({ length: 65 }, (_, i) => i + 1));
  assert.equal(new Set(events.slice(1).map(e => e.payload.text)).size, 64);
});

test("process death releases the lock and the next writer repairs the journal", async t => {
  const { root, store } = setup(t);
  const program = imports + `
    createSessionDisk(process.argv[1], fs, DatabaseSync).withLock("case", file => {
      file.append(new TextEncoder().encode('{"schemaVersion":'));
      file.sync();
      fs.writeSync(1, "locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
    });`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", program, root],
    { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill());
  const exit = once(child, "exit");
  await once(child.stdout, "data");
  child.kill("SIGKILL");
  await exit;
  assert.equal(store.append("case", message, 1).seq, 2);
  assert.equal(store.read("case").length, 2);
});
