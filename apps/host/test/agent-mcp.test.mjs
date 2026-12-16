import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentMcp } from "../src/agent-mcp.mjs";

test("chat approvals follow exactly one MCP server, revision and tool across ask and auto", async () => {
  let revision = "v1";
  const servers = {
    configured: () => ["a", "b"].map(id => ({ id, enabled: true, name: id, transport: "http", url: `https://${id}.test` })),
    revision: () => revision,
    client: () => ({
      listTools: async () => ["lookup", "list"].map(name => ({ name, inputSchema: { type: "object" } })),
      callTool: async () => ({ content: [] }),
    }),
  };
  const events = [];
  async function invoke(index, approvalMode = "auto") {
    const agent = createAgentMcp(servers);
    const ctx = { sessionId: "s", turnId: `t${events.length}`, signal: new AbortController().signal };
    const call = { name: (await agent.available(ctx.signal))[index].name, callId: ctx.turnId, args: {} };
    const seq = events.length + 1;
    events.push({ type: "assistant.message", seq, payload: { turnId: ctx.turnId, calls: [call] } });
    const turn = { events, input: { approvalMode } };
    return { gate: await agent.review(call, turn, ctx), execute: () => agent.execute(call, turn, ctx),
      ids: { gateId: `${ctx.turnId}:${seq}:0`, turnId: ctx.turnId } };
  }
  const first = await invoke(0);
  assert.equal(first.gate.question.approvalScope.grantKey, "mcp:a:lookup");
  assert.ok(first.gate.approveOptions.includes("approve-session"));
  events.push({ type: "gate.requested", payload: { ...first.ids, ...first.gate } },
    { type: "gate.resolved", payload: { ...first.ids, optionId: "approve-session" } });
  await first.execute();
  const next = await invoke(0, "ask");
  assert.equal(next.gate, undefined);
  await next.execute();
  assert.ok((await invoke(1)).gate);
  assert.ok((await invoke(2)).gate);
  revision = "v2";
  const changed = await invoke(0);
  assert.ok(changed.gate);
  await assert.rejects(changed.execute(), /expired/);
});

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
