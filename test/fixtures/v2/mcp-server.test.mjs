import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpClient } from "../../../packages/harness-tools/src/mcp-client.mjs";

test("fixture tools are discoverable over stdio and stats reflect successful calls", async t => {
  const client = createMcpClient({ id: "fixture", name: "Fixture", transport: "stdio", command: process.execPath,
    args: [fileURLToPath(new URL("./mcp-server.mjs", import.meta.url))] });
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ["echo", "read_stats"]);
  await assert.rejects(client.callTool("echo", {}));
  assert.equal((await client.callTool("echo", { text: "one\ntwo" })).content[0].text, "one\ntwo");
  assert.deepEqual(JSON.parse((await client.callTool("read_stats", {})).content[0].text), { echoes: 1 });
});
