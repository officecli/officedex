import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

// The desktop process owns native file selection. Grants never enter the HTTP API.
export function createFileGrants(channel) {
  const grants = new Map();
  const requests = new Map();
  const unavailable = () => Object.assign(new Error("Desktop file picker unavailable"), { status: 503 });
  async function grant(path) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Expected desktop file path");
    const canonical = await realpath(path);
    const now = Date.now();
    for (const [key, expiry] of grants) if (expiry <= now) grants.delete(key);
    grants.set(canonical, now + 60_000);
    return canonical;
  }
  async function receive(msg) {
    if (msg?.type === "desktop:file-grant") {
      try {
        const path = await grant(msg.path);
        if (channel.connected) channel.send({ type: "host:file-granted", id: msg.id, path });
      } catch {
        if (channel.connected) channel.send({ type: "host:file-granted", id: msg.id, error: "File is unavailable" });
      }
    } else if (msg?.type === "desktop:file-selected") {
      const pending = requests.get(msg.id);
      if (!pending) return;
      try { pending.finish(null, msg.path === null ? null : await grant(msg.path)); }
      catch { pending.finish(unavailable()); }
    }
  }
  channel.on("message", receive);
  return {
    authorizeSource(path) {
      const expiry = grants.get(path);
      grants.delete(path);
      return expiry !== undefined && expiry > Date.now();
    },
    pickSource() {
      if (!channel.connected) return Promise.reject(unavailable());
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(unavailable()), 120_000);
        function finish(error, value) {
          if (!requests.delete(id)) return;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        }
        requests.set(id, { finish });
        channel.send({ type: "host:pick-file", id }, error => { if (error) finish(unavailable()); });
      });
    },
    close() {
      channel.off("message", receive);
      for (const pending of requests.values()) pending.finish(unavailable());
      grants.clear();
    },
  };
}
