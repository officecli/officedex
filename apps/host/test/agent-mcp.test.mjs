import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentMcp } from "../src/agent-mcp.mjs";

test("MCP approval binds the call, configuration and discovered schema across restart", async () => {
  const config = { id: "reports", name: "Reports", enabled: true, transport: "http", url: "http://localhost/report" };
  let revision = "first";
  let name = "publish";
  const calls = [];
  const servers = { configured: () => [config, { ...config, id: "offline" }],
    revision: () => revision,
    client: id => ({
      async listTools() {
        if (id === "offline") throw new Error("Connection lost");
        return [{ name, description: "Prepare report", inputSchema: { type: "object" } }];
      },
      async callTool(tool, args) { calls.push([tool, args]); return { content: [{ type: "text", text: "ok" }] }; },
    }) };
  const agent = createAgentMcp(servers);
  const ctx = { sessionId: "s", turnId: "t", signal: new AbortController().signal };
  const [definition] = await agent.available(ctx.signal);
  assert.match(definition.name, /^mcp_publish_/);
  const call = { callId: "c", name: definition.name, args: { title: "Review" } };
  const turn = { events: [{ type: "assistant.message", seq: 2, payload: { turnId: "t", calls: [call] } }] };
  const gate = await agent.review(call, turn, ctx);
  assert.equal(gate.kind, "mcp_approval");
  assert.deepEqual(calls, []);
  await assert.rejects(agent.execute(call, turn, ctx), /approval expired/);
  turn.events.push({ type: "gate.requested", payload: { gateId: "t:2:0", ...gate } },
    { type: "gate.resolved", payload: { gateId: "t:2:0", optionId: gate.approveOption } });
  await assert.rejects(agent.execute({ ...call, args: { title: "Changed" } }, turn, ctx), /changed/);
  assert.equal((await createAgentMcp(servers).execute(call, turn, ctx)).failed, false);
  revision = "second";
  await assert.rejects(agent.execute(call, turn, ctx), /unavailable/);
  revision = "first";
  name = "archive";
  await assert.rejects(agent.execute(call, turn, ctx), /unavailable/);
  assert.deepEqual(calls, [["publish", { title: "Review" }]]);
});
