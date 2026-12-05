import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileFingerprint, isAssetId } from "../../../packages/contracts/src/native-assets.ts";

// The desktop process owns native file selection. Grants never enter the HTTP API.
export function createFileGrants(channel) {
  const grants = new Map();
  const templateGrants = new Map();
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
        let path;
        if (msg.templateFingerprint !== undefined) {
          path = msg.path;
          if (!isAssetId(msg.id) || typeof path !== "string" || !isAbsolute(path) ||
              typeof msg.templateFingerprint !== "string" || await realpath(path) !== path ||
              fileFingerprint(await lstat(path, { bigint: true })) !== msg.templateFingerprint) {
            throw new Error("Template source changed");
          }
          const now = Date.now();
          for (const [id, grant] of templateGrants) if (grant.expiry <= now) templateGrants.delete(id);
          if (templateGrants.size >= 256) throw new Error("Too many pending template grants");
          templateGrants.set(msg.id, { path, fingerprint: msg.templateFingerprint, expiry: now + 60_000 });
        } else {
          path = await grant(msg.path);
        }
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
    consumeTemplateSource(id, path) {
      const grant = templateGrants.get(id);
      templateGrants.delete(id);
      if (grant?.path === path && grant.expiry > Date.now()) return grant.fingerprint;
    },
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
      templateGrants.clear();
    },
  };
}
