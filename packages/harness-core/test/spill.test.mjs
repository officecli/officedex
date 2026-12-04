import assert from "node:assert/strict";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createSessionDisk } from "../src/session-disk.ts";
import { SessionStore } from "../src/session-store.ts";
import { createSpillStore, isSafeSpillCallId, SPILL_THRESHOLD_BYTES } from "../src/spill.ts";

const large = "x".repeat(32 * 1024 + 1);

async function setup(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "officedex-spill-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = join(root, "session");
  await fs.mkdir(dir);
  return { root, dir, store: createSpillStore(dir, fs) };
}

test("keeps at most 32 KiB of UTF-8 inline without touching the filesystem", async () => {
  const store = createSpillStore("/unused-session", {});
  assert.equal(SPILL_THRESHOLD_BYTES, 32768);
  for (const text of ["", "x".repeat(32767), "x".repeat(32768), "\u{1F600}".repeat(8192)]) {
    assert.deepEqual(await store.prepare("call-1", text), { text });
  }
});

test("persists only a bounded UTF-8 preview and relative reference in the event", async t => {
  const { root, dir } = await setup(t);
  let reads = 0;
  const store = createSpillStore(dir, {
    ...fs,
    readFile(path) {
      reads++;
      return fs.readFile(path);
    },
  });
  const session = new SessionStore(createSessionDisk(root, syncFs, DatabaseSync), () => 123);
  session.append("session", { type: "session.created", payload: { title: "Test", folderId: "local" } });

  const previewPrefix = "\uFEFF" + "x".repeat(1020);
  const text = previewPrefix + "\u{1F600}".repeat(7936) + "tail-only";
  const result = await store.prepare("call-1", text);
  assert.deepEqual(result, {
    text: `${previewPrefix}\n[Tool result spilled: ${Buffer.byteLength(text)} UTF-8 bytes]`,
    spill: "spill/call-1.txt",
  });
  session.append("session", {
    type: "tool.result",
    payload: { turnId: "turn-1", callId: "call-1", ...result },
  });

  const { payload } = session.read("session")[1];
  assert.equal(payload.text, result.text);
  assert.equal(payload.spill, result.spill);
  assert.doesNotMatch(await fs.readFile(join(dir, "session.v1.jsonl"), "utf8"), /tail-only/);
  assert.equal(reads, 0);
  assert.equal(await store.read(payload.callId, payload.spill), text);
  assert.equal(reads, 1);
  assert.equal(await fs.readFile(join(dir, result.spill), "utf8"), text);
});

test("keeps matching call IDs in separate sessions and rejects foreign references", async t => {
  const { root, dir, store } = await setup(t);
  const otherDir = join(root, "other");
  const other = createSpillStore(otherDir, fs);
  await fs.mkdir(otherDir);
  const [first, second] = await Promise.all([
    store.prepare("same", large),
    other.prepare("same", large + "other"),
  ]);
  assert.equal(first.spill, second.spill);
  assert.equal(await store.read("same", second.spill), large);
  assert.equal(await other.read("same", first.spill), large + "other");
  for (const ref of ["../other/spill/same.txt", "spill/../spill/same.txt", "spill\\same.txt",
    "spill/another.txt", join(otherDir, second.spill)]) {
    await assert.rejects(store.read("same", ref), /Invalid spill reference/);
  }
  assert.deepEqual(await fs.readdir(join(dir, "spill")), ["same.txt"]);
});

test("rejects unsafe filenames before performing any filesystem operations", async () => {
  const store = createSpillStore("/unused-session", {});
  for (const id of ["call_1-2", "a", "a".repeat(128), "com10"]) {
    assert.equal(isSafeSpillCallId(id), true);
  }
  for (const id of ["", ".", "..", "../outer", "a/b", "a\\b", "C:drive", "nul", "COM1",
    "a.txt", "line\n", "a".repeat(129), undefined]) {
    assert.equal(isSafeSpillCallId(id), false);
    await assert.rejects(store.prepare(id, large), /Invalid spill call id/);
    await assert.rejects(store.read(id, `spill/${id}.txt`), /Invalid spill call id/);
  }
});

test("rejects linked session and spill directories", async t => {
  const { root, dir, store } = await setup(t);
  const otherDir = join(root, "other");
  const alias = join(root, "alias");
  await fs.mkdir(otherDir);
  await fs.symlink(otherDir, alias, "junction");
  await fs.symlink(otherDir, join(dir, "spill"), "junction");

  for (const candidate of [store, createSpillStore(`${alias}/`, fs)]) {
    await assert.rejects(candidate.prepare("call", large), /Invalid spill directory/);
    await assert.rejects(candidate.read("call", "spill/call.txt"), /Invalid spill directory/);
  }
  assert.deepEqual(await fs.readdir(otherDir), []);
});

test("publishes concurrent calls independently and rejects duplicate writes", async t => {
  const { dir, store } = await setup(t);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.prepare(`call-${i}`, large + i)));
  const readers = createSpillStore(dir, fs);
  await Promise.all(results.map(async ({ spill }, i) => {
    assert.equal(await readers.read(`call-${i}`, spill), large + i);
  }));

  const duplicates = await Promise.allSettled([store.prepare("dup", large), readers.prepare("dup", large + "second")]);
  const winner = duplicates[0].status === "fulfilled" ? 0 : 1;
  assert.equal(duplicates[winner].status, "fulfilled");
  assert.equal(duplicates[1 - winner].status, "rejected");
  assert.equal(duplicates[1 - winner].reason.code, "EEXIST");
  assert.equal(await readers.read("dup", "spill/dup.txt"), winner === 0 ? large : large + "second");
  assert.equal((await fs.readdir(join(dir, "spill"))).length, 9);
});

test("a partial staging write is invisible, and a failed write can be retried", async t => {
  const { dir, store } = await setup(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const interrupted = createSpillStore(dir, {
    ...fs,
    async writeFile(path, bytes, options) {
      await fs.writeFile(path, bytes.subarray(0, 16), options);
      started.resolve();
      await finish.promise;
      throw failure;
    },
  });
  const failed = assert.rejects(interrupted.prepare("call", large), { code: "ENOSPC" });
  try {
    await Promise.race([started.promise, failed]);
    await assert.rejects(store.read("call", "spill/call.txt"), { code: "ENOENT" });
  } finally {
    finish.resolve();
    await failed;
  }
  assert.deepEqual(await fs.readdir(join(dir, "spill")), []);
  const result = await store.prepare("call", large);
  assert.equal(await store.read("call", result.spill), large);
});

test("flushes staged bytes before linking, then syncs both directories before returning", async t => {
  const { dir } = await setup(t);
  const spillDir = join(dir, "spill");
  const steps = [];
  const store = createSpillStore(dir, {
    ...fs,
    async writeFile(path, bytes, options) {
      assert.deepEqual(options, { flag: "wx", mode: 0o600, flush: true });
      await fs.writeFile(path, bytes, options);
      steps.push("file flushed");
    },
    async link(source, target) {
      assert.deepEqual(steps, ["file flushed"]);
      await fs.link(source, target);
      steps.push("linked");
    },
    async open(path, flags) {
      assert.ok([dir, spillDir].includes(normalize(path)));
      const directory = normalize(path) === spillDir ? "spill" : "session";
      const handle = await fs.open(path, flags);
      return {
        async sync() {
          await handle.sync();
          steps.push(`${directory} synced`);
        },
        async close() {
          await handle.close();
          steps.push(`${directory} closed`);
        },
      };
    },
  });
  const result = await store.prepare("call", large);
  assert.deepEqual(steps, ["file flushed", "linked", "spill synced", "spill closed", "session synced", "session closed"]);
  assert.equal(await store.read("call", result.spill), large);
});

test("a staging flush failure prevents publication", async t => {
  const { dir } = await setup(t);
  const failure = Object.assign(new Error("file sync failed"), { code: "EIO" });
  const store = createSpillStore(dir, {
    ...fs,
    async writeFile(path, bytes, options) {
      assert.equal(options.flush, true);
      await fs.writeFile(path, bytes, { ...options, flush: false });
      throw failure;
    },
    link() { assert.fail("linked after a failing file sync"); },
  });
  await assert.rejects(store.prepare("call", large), error => error === failure);
  assert.deepEqual(await fs.readdir(join(dir, "spill")), []);
});

for (const directory of ["spill", "session"]) {
  test(`a ${directory} directory flush failure closes the handle and allows retry`, async t => {
    const { dir, store } = await setup(t);
    const target = directory === "spill" ? join(dir, "spill") : dir;
    const published = join(dir, "spill", "call.txt");
    const failure = Object.assign(new Error("directory sync failed"), { code: "EIO" });
    let closed = false;
    const failing = createSpillStore(dir, {
      ...fs,
      async open(path, flags) {
        const handle = await fs.open(path, flags);
        if (normalize(path) !== target) return handle;
        return {
          async sync() {
            assert.equal(await fs.readFile(published, "utf8"), large);
            throw failure;
          },
          async close() {
            await handle.close();
            closed = true;
          },
        };
      },
    });
    await assert.rejects(failing.prepare("call", large), error => error === failure);
    assert.equal(closed, true);
    await assert.rejects(store.read("call", "spill/call.txt"), { code: "ENOENT" });
    const result = await store.prepare("call", large);
    assert.equal(await store.read("call", result.spill), large);
  });
}

test("propagates read failures and rejects non-files and malformed UTF-8", async t => {
  const { dir, store } = await setup(t);
  await assert.rejects(store.read("missing", "spill/missing.txt"), { code: "ENOENT" });
  const result = await store.prepare("call", large);
  const blocked = createSpillStore(dir, {
    ...fs,
    readFile() { return Promise.reject(Object.assign(new Error("access denied"), { code: "EACCES" })); },
  });
  await assert.rejects(blocked.read("call", result.spill), { code: "EACCES" });
  await fs.writeFile(join(dir, result.spill), Uint8Array.of(0xff));
  await assert.rejects(store.read("call", result.spill), TypeError);
  await fs.mkdir(join(dir, "spill/directory.txt"));
  await assert.rejects(store.read("directory", "spill/directory.txt"), /Invalid spill file/);
});
