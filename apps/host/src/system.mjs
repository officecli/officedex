import { randomUUID } from "node:crypto";

export function isAllowedExternalUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    if (url.protocol === "mailto:") return true;
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function createHostSystem(channel) {
  const pending = new Map();
  let closed = false;
  const unavailable = () => Object.assign(new Error("Desktop system service unavailable"), { status: 503 });

  function receive(message) {
    if (message?.type !== "desktop:open-external") return;
    pending.get(message.id)?.(message.ok === true ? null : unavailable());
  }

  function close() {
    closed = true;
    channel?.off?.("message", receive);
    channel?.off?.("disconnect", close);
    for (const finish of pending.values()) finish(unavailable());
  }

  channel?.on?.("message", receive);
  channel?.once?.("disconnect", close);

  function openExternal(url) {
    if (closed || !channel?.connected || pending.size >= 8) return Promise.reject(unavailable());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(unavailable()), 15_000);
      timer.unref();
      function finish(error) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      pending.set(id, finish);
      try {
        channel.send({ type: "host:open-external", id, url }, error => {
          if (error) finish(unavailable());
        });
      } catch {
        finish(unavailable());
      }
    });
  }

  return {
    close,
    openExternal,
    async route({ method, pathname, body }) {
      if (pathname !== "/v1/system/open-external") return;
      if (method !== "POST") return { status: 405 };
      if (!body || typeof body !== "object" || Array.isArray(body) || !isAllowedExternalUrl(body.url)) {
        return { status: 400 };
      }
      await openExternal(body.url);
      return { status: 204 };
    },
  };
}
