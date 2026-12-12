import { expect, it, vi } from "vitest";
import { createHostHttp } from "../../services/hostHttp";
import { createHostPreferences } from "../../services/preferences";
import { DEFAULT_BROWSER_SETTINGS } from "../../renderer/bridge/codec";

const connection = { origin: "http://127.0.0.1:59111", token: "a".repeat(64) };

it("reads one settings snapshot for simultaneous callers and sends patches to the authenticated Host", async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
    ...DEFAULT_BROWSER_SETTINGS, defaultWorkspaceDir: "/tmp/workspace", usageAnalyticsEnabled: false,
  }));
  const preferences = createHostPreferences(createHostHttp(async () => connection, send));
  const [settings, workspace] = await Promise.all([preferences.read(), preferences.defaultWorkspaceDir()]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(settings).not.toHaveProperty("defaultWorkspaceDir");
  expect(workspace).toBe("/tmp/workspace");
  await preferences.write({ usageAnalyticsEnabled: false });
  const [url, init] = send.mock.calls[1];
  expect(String(url)).toBe(`${connection.origin}/v1/settings`);
  expect(init).toMatchObject({
    method: "PATCH", redirect: "error", credentials: "omit",
    headers: { Authorization: `Bearer ${connection.token}` },
    body: '{"usageAnalyticsEnabled":false}',
  });
});

it("rejects invalid destinations before any request is sent", async () => {
  const send = vi.fn<typeof fetch>();
  const request = createHostHttp(async () => connection, send);
  await expect(request("GET", "https://example.test/v1/settings")).rejects.toThrow();
  await expect(request("GET", "/v1/../settings")).rejects.toThrow();
  const external = createHostHttp(async () => ({ ...connection, origin: "http://example.test:59111" }), send);
  await expect(external("GET", "/v1/settings")).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("reads the persisted settings after a no-content write", async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ ...DEFAULT_BROWSER_SETTINGS, usageAnalyticsEnabled: false }));
  const preferences = createHostPreferences(createHostHttp(async () => connection, send));
  expect((await preferences.write({ usageAnalyticsEnabled: false })).usageAnalyticsEnabled).toBe(false);
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(["PATCH", "GET"]);
});
