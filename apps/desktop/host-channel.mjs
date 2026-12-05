import { randomBytes } from "node:crypto";
import { createCredentialStore, requireCredentialEncryption } from "./credential-store.mjs";

export function protectSecret(storage, method, value) {
  requireCredentialEncryption(storage);
  if (typeof value !== "string" || !value.length) throw new Error("Expected a credential value");
  if (method === "encrypt") return storage.encryptString(value).toString("base64");
  if (method === "decrypt") {
    const ciphertext = Buffer.from(value, "base64");
    if (!ciphertext.length || ciphertext.toString("base64") !== value) throw new Error("Invalid encrypted credential");
    return storage.decryptString(ciphertext);
  }
  throw new Error("Unknown credential operation");
}

export function attachUpdateChannel(child, updates) {
  async function onMessage(message) {
    if (!child.connected || message?.type !== "host:update" || typeof message.id !== "string" ||
        !["status", "download", "cancel", "install"].includes(message.action)) return;
    let result;
    try {
      result = { ok: true, value: await updates.request(message.action, message.authorization) };
    } catch {
      result = { ok: false };
    }
    if (child.connected) child.send({ type: "desktop:update", id: message.id, ...result }, () => {});
  }
  child.on("message", onMessage);
  child.once("disconnect", () => {
    child.off("message", onMessage);
    updates.close();
  });
}

export async function connectHost(supervisor, entry, userData, storage, onExit, { currentVersion, updates } = {}) {
  const token = randomBytes(32).toString("hex");
  const credentials = createCredentialStore(userData, storage);
  const { child, bootstrapSent, stop } = supervisor.launchHost(entry, {
    type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData, currentVersion, nativeUpdates: Boolean(updates),
  });
  if (updates) attachUpdateChannel(child, updates);
  if (onExit) child.once("exit", onExit);
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Host startup timed out")), 30000);
    const onExit = () => finish(new Error("Host exited during startup"));
    const onError = error => finish(error);
    const onMessage = msg => {
      if (msg?.type !== "host:ready") return;
      if (!Number.isInteger(msg.port) || msg.port < 1 || msg.port > 65535) finish(new Error("Invalid loopback port"));
      else finish(null, { origin: `http://127.0.0.1:${msg.port}`, token });
    };
    function finish(error, result) {
      clearTimeout(timer);
      child.off("exit", onExit).off("error", onError).off("message", onMessage);
      if (error) reject(error);
      else resolve(result);
    }
    child.once("exit", onExit).once("error", onError).on("message", onMessage);
    bootstrapSent.catch(onError);
  });
  // Only the supervised child can access credential values through this channel.
  const onCredential = msg => {
    if (!child.connected || msg?.type !== "host:credential" || typeof msg.id !== "string") return;
    const durable = ["get", "set", "delete"].includes(msg.method);
    let result;
    try {
      if (msg.method === "get") result = { ok: true, ...credentials.get(msg.providerId) };
      else if (msg.method === "set") result = { ok: true, ...credentials.set(msg.providerId, msg.value, msg.expectedRevision) };
      else if (msg.method === "delete") result = { ok: true, ...credentials.delete(msg.providerId, msg.expectedRevision) };
      else result = { ok: true, value: protectSecret(storage, msg.method, msg.value) };
    } catch (error) {
      result = { ok: false, error: "Credential operation failed" };
      if (durable) result.code = ["credential_unavailable", "credential_conflict", "invalid_credential"].includes(error?.code)
        ? error.code : "credential_store_failed";
    }
    if (child.connected) child.send({ type: "desktop:credential", id: msg.id, ...result }, () => {});
  };
  child.on("message", onCredential);
  child.once("disconnect", () => child.off("message", onCredential));
  try { return await ready; }
  catch (error) { await stop(); throw error; }
}
