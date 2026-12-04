import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createDesktopFiles } from "../desktop-files.mjs";

const filePath = resolve(tmpdir(), "picked.pptx");

class Channel extends EventEmitter {
  connected = true;
  sent = [];
  send(message, callback) {
    this.sent.push(message);
    this.emit("sent", message);
    queueMicrotask(() => callback?.(this.sendError));
  }
}

function setup(t, options) {
  const channel = new Channel();
  const client = createDesktopFiles(channel, {
    pickFile: async () => null,
    pathForFile: () => "",
    ...options,
  });
  t.after(() => client.close());
  return { channel, client };
}

test("answers a Host picker request using only the native callback result", async t => {
  const selected = Promise.withResolvers();
  let prompts = 0;
  const { channel } = setup(t, {
    pickFile(...args) {
      assert.deepEqual(args, []);
      prompts++;
      return selected.promise;
    },
  });
  const reply = once(channel, "sent");
  const message = { type: "host:pick-file", id: "pick", path: resolve(tmpdir(), "untrusted.pptx") };
  channel.emit("message", message);
  channel.emit("message", message);
  assert.equal(prompts, 1);
  selected.resolve(filePath);
  assert.deepEqual((await reply)[0], { type: "desktop:file-selected", id: "pick", path: filePath });
});

test("separates native picker cancellation from an unavailable picker", async t => {
  let mode = "cancel";
  const { channel } = setup(t, {
    async pickFile() {
      if (mode === "cancel") return null;
      if (mode === "invalid") return "relative.pptx";
      throw new Error("Dialog unavailable");
    },
  });
  for (mode of ["cancel", "invalid", "failed"]) {
    const reply = once(channel, "sent");
    channel.emit("message", { type: "host:pick-file", id: mode });
    const selection = mode === "cancel" ? { path: null } : { error: "Desktop file picker unavailable" };
    assert.deepEqual((await reply)[0], { type: "desktop:file-selected", id: mode, ...selection });
  }
});

test("makes grants only from the trusted File adapter and correlates canonical acknowledgements", async t => {
  const first = new File(["first"], "first.pptx");
  const second = new File(["second"], "second.pptx");
  const secondPath = resolve(tmpdir(), "second.pptx");
  const canonical = resolve(tmpdir(), "canonical.pptx");
  const known = new WeakMap([[first, filePath], [second, secondPath]]);
  const { channel, client } = setup(t, { pathForFile: file => known.get(file) });
  await assert.rejects(client.grantFile(filePath), /OS-backed File/);
  await assert.rejects(client.grantFile({ path: filePath }), /OS-backed File/);
  assert.deepEqual(channel.sent, []);

  const a = client.grantFile(first);
  const b = client.grantFile(second);
  await Promise.resolve();
  const [firstGrant, secondGrant] = channel.sent;
  assert.notEqual(firstGrant.id, secondGrant.id);
  assert.deepEqual(channel.sent, [
    { type: "desktop:file-grant", id: firstGrant.id, path: filePath },
    { type: "desktop:file-grant", id: secondGrant.id, path: secondPath },
  ]);
  channel.emit("message", { type: "host:file-granted", id: "unknown", path: secondPath });
  channel.emit("message", { type: "host:file-granted", id: secondGrant.id, path: secondPath });
  channel.emit("message", { type: "host:file-granted", id: firstGrant.id, path: canonical });
  assert.deepEqual(await Promise.all([a, b]), [canonical, secondPath]);
});

test("rejects failed, malformed, and unanswered grant requests", async t => {
  const { channel, client } = setup(t, { pathForFile: () => filePath, grantTimeoutMs: 30 });
  const file = new File([], "picked.pptx");
  for (const response of [{ error: "File is unavailable" }, { path: "relative.pptx" }, {}]) {
    const sent = once(channel, "sent");
    const rejected = assert.rejects(client.grantFile(file), /Host rejected the file grant/);
    const [grant] = await sent;
    channel.emit("message", { type: "host:file-granted", id: grant.id, ...response });
    await rejected;
  }
  channel.sendError = new Error("IPC send failed");
  await assert.rejects(client.grantFile(file), /IPC send failed/);
  delete channel.sendError;
  await assert.rejects(client.grantFile(file), /timed out/);
});

test("disconnect releases pending grants and suppresses an outstanding picker reply", async t => {
  const selected = Promise.withResolvers();
  const { channel, client } = setup(t, { pickFile: () => selected.promise, pathForFile: () => filePath });
  channel.emit("message", { type: "host:pick-file", id: "pick" });
  const sent = once(channel, "sent");
  const rejected = assert.rejects(client.grantFile(new File([], "picked.pptx")), /channel is closed/);
  await sent;
  channel.connected = false;
  channel.emit("disconnect");
  selected.resolve(filePath);
  await rejected;
  assert.equal(channel.listenerCount("message"), 0);
  assert.equal(channel.listenerCount("exit"), 0);
  assert.deepEqual(channel.sent.map(message => message.type), ["desktop:file-grant"]);
});

test("opens a native selection and imports an OS-backed File over real Host IPC", { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-desktop-files-"));
  const child = fork(new URL("../main.mjs", import.meta.url), {
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    await rm(root, { force: true, recursive: true });
  });
  const selected = join(await realpath(root), "picked.pptx");
  const dropped = join(root, "dropped.pptx");
  await Promise.all([writeFile(selected, "selected"), writeFile(dropped, "dropped")]);
  const file = new File([], "dropped.pptx");
  const client = createDesktopFiles(child, {
    pickFile: async () => selected,
    pathForFile: candidate => candidate === file ? dropped : "",
  });
  t.after(() => client.close());
  const token = randomBytes(32).toString("hex");
  const ready = once(child, "message");
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData: join(root, "userdata") });
  const [startup] = await Promise.race([ready, exited.then(([code]) => {
    throw new Error(`Host exited before startup (${code})`);
  })]);
  assert.equal(startup.type, "host:ready");
  const endpoint = `http://127.0.0.1:${startup.port}/v1/files`;
  const post = (route, body) => fetch(`${endpoint}/${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const opened = await post("open-disk");
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).name, "picked.pptx");

  const canonical = await realpath(dropped);
  assert.equal((await post("import-dropped", { path: canonical })).status, 403);
  assert.equal(await client.grantFile(file), canonical);
  const imported = await post("import-dropped", { path: canonical });
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).name, "dropped.pptx");
});
