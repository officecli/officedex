import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { attachTemplateReader } from "../../desktop/template-reader.mjs";
import { requestTemplateFacts } from "../src/template-facts-client.mjs";

class Channel extends EventEmitter {
  connected = true;
  sent = [];

  send(message, callback) {
    this.sent.push(message);
    this.emit("sent", message);
    queueMicrotask(() => callback?.(this.sendError));
  }

  disconnect() {
    this.connected = false;
    this.emit("disconnect");
  }
}

async function staging(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "officedex-template-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const templateRoot = join(root, "v2", "pptx-templates");
  const dir = join(templateRoot, ".import-abcdef");
  const source = join(dir, "source.pptx");
  await mkdir(dir, { recursive: true });
  await writeFile(source, "fixture");
  return { root, templateRoot, source };
}

test("requests template facts over real Node IPC and releases the Desktop document session", { timeout: 5_000 }, async t => {
  const { root, source } = await staging(t);
  const client = new URL("../src/template-facts-client.mjs", import.meta.url);
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { requestTemplateFacts } from ${JSON.stringify(client.href)};
    const facts = await requestTemplateFacts(process.argv[1], AbortSignal.timeout(3_000));
    process.send({ type: "test:facts", facts }, () => process.disconnect());
  `, "--", source], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  const closed = [];
  const bytes = Buffer.from("original image bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const reference = `mop-asset:/media/${digest}.png`;
  const content = JSON.stringify({ blocks: [{ type: "slides", data: [{
    type: "slide", attrs: { logicalId: "slide-a" }, data: [{ type: "picture", attrs: { resource: { uri: reference } } }],
  }] }] });
  attachTemplateReader(child, root, {
    async open(path) {
      assert.equal(path, source);
      return { suite: "presentation", sessionId: "template-session", content };
    },
    async media(sessionId, request) {
      assert.equal(sessionId, "template-session");
      assert.equal(request.reference, reference);
      assert.equal(request.purpose, "download");
      return new Response(bytes);
    },
    async closeSession(id) { closed.push(id); },
  });
  const [request] = await once(child, "message");
  assert.deepEqual(request, { type: "host:template-facts", id: request.id, staging: ".import-abcdef" });
  const [reply] = await Promise.race([
    once(child, "message"),
    exited.then(([code]) => { throw new Error(`Template IPC child exited early (${code})`); }),
  ]);
  assert.equal(reply.type, "test:facts");
  assert.equal(reply.facts.pageCount, 1);
  assert.equal(reply.facts.slides[0].id, "slide-a");
  assert.equal(await readFile(join(dirname(source), "source.mop", "content.json"), "utf8"), content);
  assert.deepEqual(await readFile(join(dirname(source), "source.mop", "media", `${digest}.png`)), bytes);
  assert.deepEqual(closed, ["template-session"]);
  assert.deepEqual(await exited, [0, null]);
});

test("Desktop refuses invalid staging paths and closes sessions after invalid content", async t => {
  const { root, templateRoot, source } = await staging(t);
  const channel = new Channel();
  const opened = [];
  const closed = [];
  attachTemplateReader(channel, root, {
    async open(path) {
      opened.push(path);
      return { suite: "presentation", sessionId: "invalid-deck", content: "{}" };
    },
    async closeSession(id) { closed.push(id); },
  });
  const alias = join(templateRoot, ".import-alias0");
  const linked = join(templateRoot, ".import-linked");
  await mkdir(alias);
  await mkdir(linked);
  await symlink(source, join(alias, "source.pptx"), "file");
  await link(source, join(linked, "source.pptx"));
  for (const name of ["../outside", ".import-missin", ".import-alias0", ".import-linked"]) {
    const reply = once(channel, "sent");
    channel.emit("message", { type: "host:template-facts", id: name, staging: name });
    assert.deepEqual((await reply)[0], { type: "desktop:template-facts", id: name, ok: false });
  }
  assert.deepEqual(opened, []);
  await rm(join(linked, "source.pptx"));
  const reply = once(channel, "sent");
  channel.emit("message", { type: "host:template-facts", id: "empty", staging: ".import-abcdef" });
  assert.deepEqual((await reply)[0], { type: "desktop:template-facts", id: "empty", ok: false });
  assert.deepEqual(opened, [source]);
  assert.deepEqual(closed, ["invalid-deck"]);
  channel.disconnect();
  assert.equal(channel.listenerCount("message"), 0);
});

test("the template IPC client pairs concurrent replies and cleans up failed requests", async () => {
  const channel = new Channel();
  const source = join(tmpdir(), ".import-abcdef", "source.pptx");
  const signal = new AbortController().signal;
  const first = requestTemplateFacts(source, signal, channel);
  const second = requestTemplateFacts(source, signal, channel);
  const [a, b] = channel.sent;
  assert.notEqual(a.id, b.id);
  const respond = (id, facts, ok = true) => channel.emit("message", { type: "desktop:template-facts", id, ok, facts });
  respond("unrelated", { pageCount: 9 });
  respond(b.id, { pageCount: 2 });
  respond(a.id, { pageCount: 1 });
  assert.deepEqual(await Promise.all([first, second]), [{ pageCount: 1 }, { pageCount: 2 }]);

  const malformed = requestTemplateFacts(source, signal, channel);
  respond(channel.sent.at(-1).id, { pageCount: 0 });
  await assert.rejects(malformed, /Unable to read/);
  const controller = new AbortController();
  const cancelled = requestTemplateFacts(source, controller.signal, channel);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  channel.sendError = new Error("IPC send failure");
  await assert.rejects(requestTemplateFacts(source, signal, channel), /reader is unavailable/);
  channel.sendError = undefined;
  const disconnected = requestTemplateFacts(source, signal, channel);
  channel.disconnect();
  await assert.rejects(disconnected, /reader is unavailable/);
  assert.equal(channel.listenerCount("message"), 0);
  assert.equal(channel.listenerCount("disconnect"), 0);
});
