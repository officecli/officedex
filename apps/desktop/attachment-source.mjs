import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isAttachmentEditId } from "../../packages/contracts/src/editor-bridge.ts";
import { editorCommand } from "./workspace-editor.mjs";

export function attachmentSourceGuard(docs, getPort, opening) {
  const held = new Map();
  const lockFor = (fileId, file) => [...held.values()].find(entry => entry.fileId === fileId || entry.file === file);

  function reserve(id, fileId, file, refreshing = false) {
    if (held.has(id) || lockFor(fileId, file) || opening.has(fileId) || opening.has(file)) return;
    const entry = { id, fileId, file, ports: [], released: Promise.withResolvers(), releasing: false, refreshing };
    held.set(id, entry);
    return entry;
  }

  async function inspect(entry) {
    try {
      for (const [sessionId, doc] of docs) {
        if (doc.preview || (doc.fileId !== entry.fileId && doc.file !== entry.file)) continue;
        if (doc.state?.dirty) return "dirty";
        const port = getPort(sessionId);
        if (!port || !doc.state || entry.releasing) return "unavailable";
        entry.ports.push(port);
        const result = await editorCommand(port, { method: "attachment.lock" });
        if (getPort(sessionId) !== port || entry.releasing) return "unavailable";
        if (result?.dirty !== false) return "dirty";
      }
      return entry.releasing ? "unavailable" : "clean";
    } catch {
      return "unavailable";
    }
  }

  async function release(entry) {
    if (entry.releasing) return entry.released.promise;
    entry.releasing = true;
    // Keep new opens out until every frame has processed the unlock.
    await Promise.allSettled(entry.ports.map(port => editorCommand(port, { method: "attachment.unlock" })));
    held.delete(entry.id);
    entry.released.resolve();
  }

  function attach(child) {
    const leases = new Map();
    const waiting = new Set();
    function releaseChildLease(id) {
      waiting.delete(id);
      const entry = leases.get(id);
      if (!entry) return;
      leases.delete(id);
      void release(entry);
    }
    async function acquire(message) {
      const { id, fileId, filePath: file } = message;
      if (!isAttachmentEditId(id) || typeof fileId !== "string" || !fileId ||
          typeof file !== "string" || !isAbsolute(file) || held.has(id) || waiting.has(id)) return;
      const current = lockFor(fileId, file);
      if (current?.refreshing || current?.releasing) {
        waiting.add(id);
        await current.released.promise;
        if (!waiting.delete(id) || !child.connected) return;
      }
      const entry = reserve(id, fileId, file);
      if (entry) leases.set(id, entry);
      const code = entry ? await inspect(entry) : "unavailable";
      if (entry && (code !== "clean" || !child.connected)) releaseChildLease(id);
      if (child.connected) child.send({ type: "desktop:attachment-source", id, code }, error => {
        if (error) releaseChildLease(id);
      });
    }
    const receive = message => {
      if (message?.type === "host:attachment-source") void acquire(message);
      if (message?.type === "host:attachment-source-release") releaseChildLease(message.id);
    };
    child.on("message", receive);
    child.once("disconnect", () => {
      child.off("message", receive);
      waiting.clear();
      for (const id of leases.keys()) releaseChildLease(id);
    });
  }
  return {
    attach,
    isLocked: (fileId, file) => Boolean(lockFor(fileId, file)),
    async waitForRefresh(fileId, file) {
      const entry = lockFor(fileId, file);
      if (entry?.refreshing || entry?.releasing) await entry.released.promise;
    },
    async refreshWhenClean(fileId, file, action) {
      await lockFor(fileId, file)?.released.promise;
      const entry = reserve(randomUUID(), fileId, file, true);
      if (!entry) return;
      try {
        if (await inspect(entry) === "clean") return await action();
      } finally {
        await release(entry);
      }
    },
  };
}
