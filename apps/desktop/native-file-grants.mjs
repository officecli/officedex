import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

function isNativePath(value) {
  return typeof value === "string" && !value.includes("\0") && isAbsolute(value);
}

/** Bind the file picker and grants to the supervised Host child's private IPC. */
export function attachNativeFileGrants(child, pickSource, timeoutMs = 5_000) {
  const pending = new Map();
  let closed = false;
  let selectionId;

  function send(message, callback) {
    if (closed || !child.connected) {
      callback(new Error("Host file channel is unavailable"));
      return;
    }
    try { child.send(message, callback); }
    catch (error) { callback(error); }
  }

  async function pick(id) {
    if (selectionId === id) return;
    if (selectionId !== undefined) {
      send({ type: "desktop:file-selected", id, error: "Desktop file picker is already open" }, () => {});
      return;
    }
    selectionId = id;
    try {
      const path = await pickSource();
      if (path !== null && !isNativePath(path)) throw new Error("Invalid native file selection");
      send({ type: "desktop:file-selected", id, path }, () => {});
    } catch {
      send({ type: "desktop:file-selected", id, error: "Desktop file picker unavailable" }, () => {});
    } finally {
      selectionId = undefined;
    }
  }

  function receive(message) {
    const id = message?.id;
    if (typeof id !== "string" || !id || id.length > 128) return;
    if (message.type === "host:pick-file") {
      if (!closed && child.connected) void pick(id);
    } else if (message.type === "host:file-granted") {
      pending.get(id)?.(message.error || !isNativePath(message.path)
        ? new Error("Host rejected the file grant")
        : null, message.path);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    child.off("message", receive).off("disconnect", close).off("exit", close);
    for (const finish of pending.values()) finish(new Error("Host file channel is unavailable"));
  }

  child.on("message", receive).once("disconnect", close).once("exit", close);
  async function requestGrant(path, templateFingerprint) {
    if (!isNativePath(path)) throw new Error("Expected an absolute native file path");
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => finish(new Error("Host file grant timed out")), timeoutMs);
      function finish(error, grantedPath) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ path: grantedPath, sourceGrant: id });
      }
      pending.set(id, finish);
      // A successful IPC send only queues the message. The file is usable after the reply.
      send({ type: "desktop:file-grant", id, path, ...(templateFingerprint !== undefined && { templateFingerprint }) }, error => {
        if (error) finish(error);
      });
    });
  }
  return {
    async grant(path) { return (await requestGrant(path)).path; },
    grantTemplate: requestGrant,
    close,
  };
}
