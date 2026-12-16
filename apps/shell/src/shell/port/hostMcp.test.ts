import { expect, it } from "vitest";
import { createHostHttp } from "../../services/hostHttp";
import { createHostMcp } from "../../services/hostMcp";

it("requests MCP metrics, tools, reconnect, authorization and JSON import", async () => {
  const calls: string[] = [];
  const port = createHostMcp(createHostHttp(async () => ({ origin: "http://127.0.0.1:12345", token: "b".repeat(64) }),
    async (url, init) => {
      calls.push(`${init?.method} ${String(url).split("/v1/mcp/")[1]}`);
      return Response.json({ servers: [], tools: [] });
    }));
  await port.snapshot(true);
  await port.tools("test");
  await port.reconnect("test");
  await port.authenticate("test");
  await port.logout("test");
  await port.importJson("{}");
  expect(calls).toEqual(["GET servers?includeMemory=1", "GET servers/test/tools", "POST servers/test/reconnect",
    "POST servers/test/auth/start", "POST servers/test/auth/logout", "POST import"]);
});
