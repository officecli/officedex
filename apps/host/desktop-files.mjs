import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

function nativePath(value) {
  return typeof value === "string" && !value.includes("\0") && isAbsolute(value);
}

/** Bind the private Host child IPC. Desktop supplies a native picker (absolute path or null)
 * and a trusted resolver for an OS-backed File. */
export function createDesktopFiles(channel, { pickFile, pathForFile, grantTimeoutMs = 10_000 }) {
  const grants = new Map();
  const picks = new Set();
  let closed = false;

  function connected() {
    return !closed && channel.connected;
  }

  function send(message, callback) {
    if (!connected()) {
      callback(new Error("Host file channel is closed"));
      return;
    }
    try { channel.send(message, callback); }
    catch (error) { callback(error); }
  }

  function finishGrant(id, error, path) {
    const pending = grants.get(id);
    if (!pending) return;
    grants.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(path);
  }

  async function selectFile(id) {
    let selection;
    try {
      const path = await pickFile();
      if (path !== null && !nativePath(path)) throw new Error("Invalid picker result");
      selection = { path };
    } catch {
      selection = { error: "Desktop file picker unavailable" };
    } finally {
      picks.delete(id);
    }
    if (connected()) send({ type: "desktop:file-selected", id, ...selection }, () => {});
  }

  function receive(message) {
    const id = message?.id;
    if (typeof id !== "string" || !id.length || id.length > 128) return;
    if (message.type === "host:pick-file") {
      if (!connected() || picks.has(id)) return;
      picks.add(id);
      void selectFile(id);
    } else if (message.type === "host:file-granted" && grants.has(id)) {
      if (message.error || !nativePath(message.path)) {
        finishGrant(id, new Error("Host rejected the file grant"));
      } else {
        finishGrant(id, null, message.path);
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    channel.off("message", receive);
    channel.off("disconnect", close);
    channel.off("exit", close);
    for (const id of grants.keys()) finishGrant(id, new Error("Host file channel is closed"));
    picks.clear();
  }

  channel.on("message", receive);
  channel.once("disconnect", close);
  channel.once("exit", close);

  return {
    // The adapter must resolve an OS-backed File. Renderer-supplied paths are never read here.
    async grantFile(file) {
      if (!connected()) throw new Error("Host file channel is closed");
      if (file === null || typeof file !== "object") throw new Error("Expected an OS-backed File");
      const path = await pathForFile(file);
      if (!nativePath(path)) throw new Error("Expected an OS-backed File");
      if (!connected()) throw new Error("Host file channel is closed");
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finishGrant(id, new Error("Host file grant timed out")), grantTimeoutMs);
        grants.set(id, { timer, resolve, reject });
        send({ type: "desktop:file-grant", id, path }, error => {
          if (error) finishGrant(id, error);
        });
      });
    },
    close,
  };
}
