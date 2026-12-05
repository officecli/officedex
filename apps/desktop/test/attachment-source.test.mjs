import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import { createAttachmentSource } from "../../host/src/attachment-source.mjs";
import { attachmentSourceGuard } from "../attachment-source.mjs";

test("Desktop flushes the original before granting a write or canvas refresh", async t => {
  const host = new EventEmitter();
  const desktop = new EventEmitter();
  host.send = (message, done) => { desktop.emit("message", message); done?.(); };
  desktop.send = (message, done) => { host.emit("message", message); done?.(); };
  desktop.connected = true;
  const file = resolve("source.docx");
  const doc = { fileId: "file", file, state: { dirty: false } };
  let pendingChanges = true;
  const commands = [];
  const port = new EventEmitter();
  port.postMessage = ({ id, method }) => {
    commands.push(method);
    queueMicrotask(() => port.emit("message", {
      data: { id, ok: true, result: method === "attachment.lock" ? { dirty: pendingChanges } : null },
    }));
  };
  const guard = attachmentSourceGuard(new Map([["session", doc]]), () => port, new Map());
  guard.attach(desktop);
  const hostSource = createAttachmentSource(host);
  t.after(() => { hostSource.close(); desktop.emit("disconnect"); });

  const writes = [];
  await assert.rejects(hostSource.withCleanSource(doc.fileId, file, () => writes.push("commit")), { status: 409 });
  await guard.refreshWhenClean(doc.fileId, file, () => writes.push("reload"));
  assert.deepEqual(writes, []);
  assert.deepEqual(commands, ["attachment.lock", "attachment.unlock", "attachment.lock", "attachment.unlock"]);

  pendingChanges = false;
  await hostSource.withCleanSource(doc.fileId, file, () => {
    assert.equal(guard.isLocked(doc.fileId, file), true);
    writes.push("commit");
  });
  await guard.refreshWhenClean(doc.fileId, file, () => {
    assert.equal(guard.isLocked(doc.fileId, file), true);
    writes.push("reload");
  });
  assert.deepEqual(writes, ["commit", "reload"]);
  assert.equal(guard.isLocked(doc.fileId, file), false);

  const started = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const refresh = guard.refreshWhenClean(doc.fileId, file, () => {
    started.resolve();
    return refreshing.promise;
  });
  await started.promise;
  const apply = hostSource.withCleanSource(doc.fileId, file, () => writes.push("apply"));
  await Promise.resolve();
  assert.deepEqual(writes, ["commit", "reload"]);
  refreshing.resolve();
  await refresh;
  await apply;
  assert.deepEqual(writes, ["commit", "reload", "apply"]);
});
