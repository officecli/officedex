import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OfflineService } from "../src/offline-service.mjs";
import { ResourceCache } from "../src/resources.mjs";

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-kit-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("verified resources share a byte-bounded LRU and callers cannot mutate cached bytes", async t => {
  const root = await directory(t);
  const files = {};
  for (const name of ["aa", "bb", "cc", "large"]) {
    await writeFile(join(root, name), name);
    files[name] = "sha256-" + createHash("sha256").update(name).digest("base64");
  }
  await writeFile(join(root, "catalog.json"), JSON.stringify({ format: 1, files }));
  const cache = await ResourceCache.open(root, 4);
  (await cache.read("aa")).fill(0);
  await cache.read("bb");
  assert.equal(String(await cache.read("aa")), "aa");
  await cache.read("cc");
  assert.equal(cache.byteLength, 4);
  await writeFile(join(root, "bb"), "changed");
  await assert.rejects(cache.read("bb"), /hash mismatch/);
  await assert.rejects(cache.read("../aa"), /Unknown/);
  await cache.read("large");
  assert.equal(cache.byteLength, 4);
});

async function fixture(t) {
  const userData = await directory(t);
  const file = join(userData, "sample.docx");
  await writeFile(file, "original");
  const documents = new Map();
  const calls = [];
  const clients = [];
  function launch() {
    const client = {
      ready: Promise.resolve({ capabilities: ["documentClose"] }),
      close: async () => { client.failed = true; },
      async request(op, fields) {
        calls.push({ op, ...fields });
        let doc = documents.get(fields.documentId ?? fields.path);
        if (op === "open") {
          if (!doc) {
            const content = await readFile(fields.path, "utf8");
            doc = { content, saved: content, documentId: fields.path, unsaved: false };
            documents.set(fields.path, doc);
          }
          return { ...doc };
        }
        if (op === "change") {
          doc.content = fields.body;
          doc.unsaved = true;
          if (client.crash) {
            client.failed = true;
            throw Object.assign(new Error("Kit crashed before reply"), { unknown: true });
          }
          return { ok: true };
        }
        if (op === "content") return { ...doc };
        if (op === "save") {
          const target = fields.target ?? doc.file ?? doc.documentId;
          if (doc.saved !== await readFile(target, "utf8")) throw Object.assign(new Error("disk changed"), { code: "file-changed" });
          await writeFile(target, doc.content);
          doc.file = target;
          doc.saved = doc.content;
          doc.unsaved = false;
        }
        if (op === "export") await writeFile(fields.target, doc.content);
        if (op === "import") {
          doc.content = doc.saved = await readFile(doc.documentId, "utf8");
          doc.unsaved = false;
          return { ...doc };
        }
        if (op === "open-media-read") return { bytes: Buffer.from("ab"), length: 2, offset: 3, totalLength: 9 };
        return { ok: true };
      },
    };
    clients.push(client);
    return client;
  }
  const service = new OfflineService({ userData, launch });
  t.after(() => service.close());
  return { service, file, calls, clients, userData };
}

test("shared views drain edits before backup and save; media stays bound to its session", async t => {
  const { service, file, calls, userData } = await fixture(t);
  const first = await service.open(file);
  const second = await service.open(file);
  const otherFile = join(userData, "other.docx");
  await writeFile(otherFile, "other");
  const other = await service.open(otherFile);
  const change = service.change(first.sessionId, "new");
  const { backup } = await service.save(second.sessionId);
  await change;
  assert.equal(await readFile(backup, "utf8"), "original");
  assert.equal(await readFile(file, "utf8"), "new");
  assert.equal((await service.content(other.sessionId)).content, "other");
  const response = await service.media(other.sessionId, { reference: "r", range: "bytes=3-4" });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Content-Range"), "bytes 3-4/9");
  assert.equal(await response.text(), "ab");
  assert.equal(calls.at(-1).documentId, other.documentId);
  await service.closeSession(first.sessionId);
  assert.ok(!calls.some(c => c.op === "close"));
  await assert.rejects(service.content(first.sessionId), /Unknown/);
  await service.closeSession(second.sessionId);
  assert.equal(calls.at(-1).op, "close");
});

test("external replacements retain the dirty draft; restore creates a fresh independent copy", async t => {
  const { service, file, calls } = await fixture(t);
  const { sessionId } = await service.open(file);
  const { backup } = await service.save(sessionId);
  await service.change(sessionId, "editor version");
  await writeFile(file, "external version");
  await assert.rejects(service.save(sessionId), { code: "file-changed" });
  await assert.rejects(service.importDisk(sessionId), { code: "file-changed" });
  assert.ok(!calls.some(c => c.op === "import"));
  const [draft] = await service.listDrafts();
  assert.match(draft.id, /^[a-f0-9]{16}-sample\.docx$/);
  const copy = await service.restoreDraft(draft.id);
  assert.equal(await readFile(copy, "utf8"), "editor version");
  assert.notEqual(copy, await service.restoreDraft(draft.id));
  assert.equal(await readFile(file, "utf8"), "external version");
  assert.equal(await readFile(backup, "utf8"), "original");
  assert.equal((await service.importDisk(sessionId, { useDisk: true })).content, "external version");
  assert.equal((await service.listDrafts())[0].id, draft.id);
});

test("a save follows a library rename only while the indexed file is unchanged", async t => {
  const { file, service, userData } = await fixture(t);
  const dest = join(await realpath(userData), "after.docx");
  const { sessionId } = await service.open(file);
  await service.change(sessionId, "first edit");
  await rename(file, dest);
  await service.save(sessionId, dest);
  assert.equal(await readFile(dest, "utf8"), "first edit");
  await service.change(sessionId, "next edit");
  const next = join(await realpath(userData), "next.docx");
  await rename(dest, next);
  await writeFile(next, "external change");
  await assert.rejects(service.save(sessionId, next), /changed on disk/);
  assert.equal(await readFile(next, "utf8"), "external change");
  assert.equal((await service.content(sessionId)).content, "next edit");
});

test("export and discard leave the bound file intact", async t => {
  const { service, file, userData, calls } = await fixture(t);
  const { sessionId } = await service.open(file);
  await service.change(sessionId, "pending edit");
  await assert.rejects(service.exportCopy(sessionId, file), /open document/);
  const copy = join(userData, "copy.docx");
  await service.exportCopy(sessionId, copy);
  assert.equal(await readFile(copy, "utf8"), "pending edit");
  assert.equal((await service.content(sessionId)).unsaved, true);
  const second = await service.open(file);
  await assert.rejects(service.discard(sessionId), /Another editor/);
  await service.closeSession(second.sessionId);
  await service.discard(sessionId);
  assert.equal(calls.at(-1).op, "discard");
  await assert.rejects(service.content(sessionId), /Unknown document session/);
  assert.equal(await readFile(file, "utf8"), "original");
});

test("reconnect recovers persisted content without replaying an unacknowledged edit", async t => {
  const { service, file, calls, clients } = await fixture(t);
  const { sessionId } = await service.open(file);
  clients[0].crash = true;
  await assert.rejects(service.change(sessionId, "committed before crash"), { unknown: true });
  await assert.rejects(service.save(sessionId), /Reopen/);
  assert.equal((await service.content(sessionId)).content, "committed before crash");
  assert.equal(clients.length, 2);
  assert.equal(calls.filter(c => c.op === "change").length, 1);
  await service.closeSession(sessionId);
  const reopened = await service.open(file);
  assert.equal(reopened.unsaved, true);
  await service.save(reopened.sessionId);
  assert.equal(await readFile(file, "utf8"), "committed before crash");
});
