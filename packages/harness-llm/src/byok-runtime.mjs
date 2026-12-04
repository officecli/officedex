import { createHash, randomUUID } from "node:crypto";
import { AnthropicAdapter } from "./anthropic.ts";
import { DeepSeekAdapter } from "./deepseek.ts";
import { OpenAIAdapter } from "./openai.ts";
import { ByokError, ByokTransport } from "./byok-transport.ts";

const providers = new Map([
  ["openai", [OpenAIAdapter, "https://api.openai.com/v1"]],
  ["custom", [OpenAIAdapter, undefined]],
  ["anthropic", [AnthropicAdapter, "https://api.anthropic.com/v1"]],
  ["deepseek", [DeepSeekAdapter, "https://api.deepseek.com"]],
]);

/** The Host sends secrets only over its private Desktop IPC channel. */
export function desktopCredentialClient(channel) {
  const pending = new Map();
  function receive(message) {
    if (message?.type !== "desktop:credential") return;
    const request = pending.get(message.id);
    if (request) request.finish(message.ok ? undefined : new Error(message.code || "credential_store_failed"), message);
  }
  function close() {
    channel.off("message", receive);
    channel.off("disconnect", close);
    for (const request of pending.values()) request.finish(new Error("credential_unavailable"));
  }
  channel.on("message", receive);
  channel.once("disconnect", close);
  let disposed = false;
  function send(method, input) {
    if (disposed || !channel.connected) return Promise.reject(new Error("credential_unavailable"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      function finish(error, result) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      }
      const timer = setTimeout(() => finish(new Error("credential_timeout")), 10_000);
      pending.set(id, { finish });
      try {
        channel.send({ type: "host:credential", method, id, ...input }, error => { if (error) finish(error); });
      } catch (error) { finish(error); }
    });
  }
  return {
    get: providerId => send("get", { providerId }),
    set: (providerId, value, expectedRevision) => send("set", { providerId, value, expectedRevision }),
    delete: (providerId, expectedRevision) => send("delete", { providerId, expectedRevision }),
    close() { disposed = true; close(); },
  };
}

export function createByokRuntime({ type, model, baseUrl, protocol }, vault, fetch = globalThis.fetch) {
  const provider = providers.get(type);
  if (!provider) throw new Error("Unsupported model provider");
  const [Adapter, defaultBase] = provider;
  let endpoint;
  try { endpoint = new URL(baseUrl || defaultBase); }
  catch { throw new ByokError("invalid_endpoint"); }
  new ByokTransport(endpoint.href, fetch);
  const canonical = endpoint.href.replace(/\/+$/, "");
  const providerId = createHash("sha256").update(`${type}\n${canonical}`).digest("hex");
  return {
    async status() {
      const { revision, value } = await vault.get(providerId);
      return { revision, configured: Boolean(value) };
    },
    async setKey(value, revision) {
      const saved = await vault.set(providerId, value, revision);
      return { revision: saved.revision, configured: true };
    },
    async clearKey(revision) {
      const saved = await vault.delete(providerId, revision);
      return { revision: saved.revision, configured: false };
    },
    async complete(request) {
      const { value: apiKey } = await vault.get(providerId);
      if (!apiKey) throw new Error("credential_unavailable");
      return new Adapter({ apiKey, model, baseUrl: canonical, protocol, fetch }).complete(request);
    },
  };
}
