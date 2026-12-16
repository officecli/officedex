import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentMcp } from "../src/agent-mcp.mjs";

test("chat approvals follow exactly one MCP server, revision and tool across ask and auto", async () => {
  let revision = "v1";
  const servers = {
    ready: () => ["a", "b"].map(id => ({ config: { id, enabled: true, name: id, transport: "http", url: `https://${id}.test` },
      tools: ["lookup", "list"].map(name => ({ name, inputSchema: { type: "object" } })) })),
    revision: () => revision,
    call: async () => ({ content: [] }),
  };
  const events = [];
  async function invoke(index, approvalMode = "auto") {
    const agent = createAgentMcp(servers);
    const ctx = { sessionId: "s", turnId: `t${events.length}`, signal: new AbortController().signal };
    const call = { name: "mcp_call_tool", callId: ctx.turnId, args: { serverId: index < 2 ? "a" : "b", toolName: index === 1 ? "list" : "lookup" } };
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
  const servers = { ready: () => [{ config, tools: [{ name, description: "Prepare report", inputSchema: { type: "object" } }] }],
    revision: () => revision,
    async call(id, tool, args) { calls.push([tool, args]); return { content: [{ type: "text", text: "ok" }] }; } };
  const agent = createAgentMcp(servers);
  const ctx = { sessionId: "s", turnId: "t", signal: new AbortController().signal };
  const [, definition] = await agent.available(ctx.signal);
  assert.equal(definition.name, "mcp_call_tool");
  const call = { callId: "c", name: definition.name, args: { serverId: config.id, toolName: name, arguments: { title: "Review" } } };
  const turn = { events: [{ type: "assistant.message", seq: 2, payload: { turnId: "t", calls: [call] } }] };
  const gate = await agent.review(call, turn, ctx);
  assert.equal(gate.kind, "mcp_approval");
  assert.deepEqual(calls, []);
  await assert.rejects(agent.execute(call, turn, ctx), /approval expired/);
  turn.events.push({ type: "gate.requested", payload: { gateId: "t:2:0", ...gate } },
    { type: "gate.resolved", payload: { gateId: "t:2:0", optionId: gate.approveOption } });
  await assert.rejects(agent.execute({ ...call, args: { ...call.args, arguments: { title: "Changed" } } }, turn, ctx), /changed/);
  assert.equal((await createAgentMcp(servers).execute(call, turn, ctx)).failed, false);
  revision = "second";
  await assert.rejects(agent.execute(call, turn, ctx), /changed/);
  revision = "first";
  name = "archive";
  await assert.rejects(agent.execute(call, turn, ctx), /unavailable/);
  assert.deepEqual(calls, [["publish", { title: "Review" }]]);
});

test("80 large tools: lazy description, per-server policies and offline override", async () => {
  const tools = Array.from({ length: 80 }, (_, i) => ({ name: `tool${i}`, inputSchema: { description: "x".repeat(2000) } }));
  const config = { id: "a", transport: "builtin", name: "Example", approvalPolicy: "ask" };
  const agent = createAgentMcp({ ready: () => tools.length ? [{ config, tools }] : [], revision: () => "r",
    promptContext: () => tools.map(t => t.name).join(", "), call: async () => ({ content: [] }) });
  const ctx = { sessionId: "s", turnId: "t", signal: new AbortController().signal };
  assert.match(agent.promptContext(), /tool79/);
  assert.deepEqual((await agent.available()).map(d => d.name), ["mcp_describe_tool", "mcp_call_tool"]);
  const call = { name: "mcp_describe_tool", callId: "id", args: { serverId: "a", toolName: "tool79" } };
  const turn = { input: { approvalMode: "full" }, events: [{ type: "assistant.message", seq: 1, payload: { turnId: "t", calls: [call] } }] };
  assert.equal(await agent.review(call, turn, ctx), undefined);
  assert.deepEqual(JSON.parse((await agent.execute(call, turn, ctx)).text).inputSchema, tools[79].inputSchema);
  call.name = "mcp_call_tool";
  assert.ok(await agent.review(call, turn, ctx));
  config.approvalPolicy = "follow";
  assert.equal(await agent.review(call, turn, ctx), undefined);
  config.approvalPolicy = "auto";
  turn.input.approvalMode = "ask";
  await agent.execute(call, turn, ctx);
  turn.input.offlineContinuation = true;
  assert.ok(await agent.review(call, turn, ctx));
  tools.length = 0;
  assert.deepEqual(await agent.available(), []);
});

test("selectedContext preloads schemas for explicitly requested ready servers and notes unavailable ones", () => {
  const servers = {
    ready: () => [],
    promptContext: () => "",
    selectedContext: ids => `Preloaded:${ids.join(",")}`,
  };
  const agent = createAgentMcp(servers);
  assert.equal(agent.selectedContext(["notion", "missing"]), "Preloaded:notion,missing");
});
