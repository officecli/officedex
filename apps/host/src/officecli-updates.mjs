import { randomUUID } from "node:crypto";

const routes = new Map([
  ["/v1/runtime/officecli/status", ["GET", "status"]],
  ["/v1/runtime/officecli/check", ["POST", "check"]],
  ["/v1/runtime/officecli/apply", ["POST", "apply"]],
  ["/v1/runtime/officecli/cancel", ["POST", "cancel"]],
]);

export function createOfficeCliUpdateRoutes(channel, { supported }) {
  const pending = new Map();
  let closed = false;
  const unavailable = () => Object.assign(new Error("OfficeCLI update service unavailable"), { status: 503 });

  function receive(message) {
    if (message?.type !== "desktop:officecli-update") return;
    pending.get(message.id)?.(message.ok === true ? null : unavailable(), message.value);
  }

  function close() {
    closed = true;
    channel.off("message", receive).off("disconnect", close);
    for (const finish of pending.values()) finish(unavailable());
  }
  if (supported) channel.on("message", receive).once("disconnect", close);

  function request(action, version, refresh = false) {
    if (closed || !channel.connected || pending.size >= 8) throw unavailable();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      // Cancel waits for the installer to exit and release its temporary files.
      const timeout = action === "apply" || action === "cancel" ? 195_000 : 55_000;
      const timer = setTimeout(() => finish(unavailable()), timeout);
      timer.unref();
      function finish(error, value) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      }
      pending.set(id, finish);
      try {
        channel.send({ type: "host:officecli-update", id, action, version, ...(refresh ? { refresh: true } : {}) }, error => {
          if (error) finish(unavailable());
        });
      } catch { finish(unavailable()); }
    });
  }

  return {
    close,
    async route({ method, pathname, searchParams, body }) {
      const route = routes.get(pathname);
      if (!route) return;
      const [expectedMethod, action] = route;
      if (method !== expectedMethod) return { status: 405 };
      if (!supported) return action === "status" ? { status: 200, body: { supported: false } } : { status: 404 };
      if (action === "apply" && (typeof body?.version !== "string" || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(body.version))) {
        return { status: 400 };
      }
      const refresh = action === "status" && searchParams?.get("refresh") === "1";
      return { status: 200, body: await request(action, action === "apply" ? body.version : undefined, refresh) };
    },
  };
}
