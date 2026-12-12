import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { DEFAULT_BROWSER_SETTINGS } from "../../renderer/bridge/codec";
import { createShellPort } from "./createShellPort";

it("uses the authenticated loopback connection for native workspace and settings surfaces", async () => {
  const token = randomBytes(32).toString("hex");
  const calls: string[] = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const routes: Record<string, unknown> = {
      "/v1/folders": [{ id: "folder-native", name: "Local files", path: "/tmp/library" }],
      "/v1/files": [],
      "/v1/models": [{ id: "custom", name: "Local model", provider: "custom" }],
      "/v1/models/test": { ok: true, httpStatus: 200, url: "", latencyMs: 1 },
      "/v1/settings": { ...DEFAULT_BROWSER_SETTINGS, defaultWorkspaceDir: "/tmp/library",
        llmProvider: { type: "custom", model: "local", baseUrl: "", apiKey: "" } },
      "/v1/auth/whoami": { mode: "account", userId: "local-owner", privateField: "not-for-display" },
      "/v1/setup": { version: 1, status: "pending", step: "welcome", startMode: "agent" },
      "/v1/support/capability": { enabled: true },
      "/v1/update/status": { currentVersion: "2.0.0-test", mandatory: true, phase: "ready",
        downloadedPath: "/tmp/update", release: { version: "2.0.1-test" } },
    };
    calls.push(`${req.method} ${req.url}`);
    if (!Object.hasOwn(routes, req.url ?? "")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(routes[req.url!]));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    vi.stubGlobal("documents", { connection: async () => ({ origin: `http://127.0.0.1:${port}`, token }) });
    const ui = createShellPort();
    expect((await ui.folders.list())[0].id).toBe("folder-native");
    expect(await ui.files.list()).toEqual([]);
    expect((await ui.models.list())[0].name).toBe("Local model");
    expect((await ui.settings.get()).selectedModelId).toBe("custom");
    expect((await ui.models.probe("configured")).ok).toBe(true);
    expect(await ui.account.current()).toEqual({ mode: "account", userId: "local-owner" });
    expect((await ui.setup.getSetupState()).status).toBe("pending");
    expect(await ui.support.canReport()).toBe(true);
    expect(await ui.update.status()).toMatchObject({ mandatory: true, release: { version: "2.0.1-test" } });
    expect(calls).toEqual(["GET /v1/folders", "GET /v1/files", "GET /v1/models",
      "GET /v1/settings", "POST /v1/models/test", "GET /v1/auth/whoami", "GET /v1/setup",
      "GET /v1/support/capability", "GET /v1/update/status"]);
  } finally {
    vi.unstubAllGlobals();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
