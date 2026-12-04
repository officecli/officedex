import assert from "node:assert/strict";
import { test } from "node:test";
import { DeepSeekAdapter } from "../src/deepseek.ts";

const options = { apiKey: "fixture-key", model: "deepseek-reasoner" };
const user = { role: "user", content: "Read the document." };
const request = { requestId: "step", messages: [user] };
const definition = { name: "read", parameters: { type: "object" } };
const call = { callId: "call_1", name: "read", args: { file: "notes" } };
const event = value => `data: ${JSON.stringify(value)}\n\n`;
const part = (delta, finish_reason = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
const done = "data: [DONE]\n\n";
const sse = text => new Response(text, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });

test("DeepSeek streams reasoning and tools, preserves exact reasoning for the next tool request", async () => {
  const deltas = [];
  const seen = [];
  const adapter = new DeepSeekAdapter({ ...options, async fetch(url, init) {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${options.apiKey}`);
    assert.equal(headers.get("x-fingerprint-hash"), null);
    const body = JSON.parse(init.body);
    seen.push(body);
    if (seen.length === 1) {
      assert.deepEqual(body.messages, [user]);
      assert.deepEqual(body.tools, [{ type: "function", function: definition }]);
      assert.deepEqual(body.stream_options, { include_usage: true });
      return sse(": keep-alive\n\n" + part({ role: "assistant", reasoning_content: "Read " }) +
        part({ reasoning_content: "first.\n", tool_calls: [{ index: 0, id: call.callId, type: "function",
          function: { name: call.name, arguments: '{"file":' } }] }) +
        part({ tool_calls: [{ index: 0, function: { arguments: '"notes"}' } }] }, "tool_calls") +
        event({ choices: [], usage: { total_tokens: 8 } }) + done);
    }
    return Response.json({ choices: [{ index: 0, message: { content: "Done." }, finish_reason: "stop" }] });
  } });
  const reply = await adapter.complete({ ...request, tools: [definition], onDelta: value => deltas.push(value) });
  assert.deepEqual(reply, {
    text: "", calls: [call], reasoningContent: "Read first.\n", finishReason: "tool_calls", usage: { total_tokens: 8 },
  });
  assert.deepEqual(deltas, [{ reasoning: "Read " }, { reasoning: "first.\n" }]);
  const assistant = { role: "assistant", content: reply.text, calls: reply.calls, reasoningContent: reply.reasoningContent };
  assert.deepEqual(await adapter.complete({ ...request, stream: false, messages: [
    user, assistant, { role: "tool", callId: call.callId, content: "File contents" },
  ] }), { text: "Done.", finishReason: "stop" });
  assert.deepEqual(seen[1].messages, [user, {
    role: "assistant", content: null, reasoning_content: "Read first.\n",
    tool_calls: [{ id: call.callId, type: "function", function: { name: "read", arguments: '{"file":"notes"}' } }],
  }, { role: "tool", content: "File contents", tool_call_id: call.callId }]);
});

test("DeepSeek preserves the configured SDK base path and handles blocking reasoning replies", async () => {
  const adapter = new DeepSeekAdapter({ ...options, baseUrl: "https://proxy.example.test/deepseek/v1/", async fetch(url, init) {
    assert.equal(url, "https://proxy.example.test/deepseek/v1/chat/completions");
    const body = JSON.parse(init.body);
    assert.equal(body.model, options.model);
    assert.equal(body.stream, false);
    assert.equal(body.stream_options, undefined);
    assert.ok(body.messages.every(message => !Object.hasOwn(message, "reasoning_content")));
    return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: {
      content: null, reasoning_content: "",
      tool_calls: [{ id: call.callId, type: "function", function: { name: call.name, arguments: '{"file":"notes"}' } }],
    } }], usage: { completion_tokens: 8 } });
  } });
  const reply = await adapter.complete({ ...request, stream: false, messages: [
    user, { role: "assistant", content: "", calls: [call], reasoningContent: "previous reasoning" },
    { role: "tool", callId: call.callId, content: "Result" },
    { role: "assistant", content: "A reply.", reasoningContent: "old non-tool reasoning" },
    { role: "user", content: "New request." },
  ] });
  assert.deepEqual(reply, {
    text: "", calls: [call], reasoningContent: "", finishReason: "tool_calls", usage: { completion_tokens: 8 },
  });
});

test("DeepSeek rejects partial tool input and never exposes provider diagnostics", async () => {
  const partial = part({ tool_calls: [{ index: 0, id: call.callId, function: { name: call.name, arguments: '{"file":' } }] });
  for (const [response, code] of [
    [sse(partial + done), "incomplete_response"],
    [sse(partial + part({}, "tool_calls") + done), "invalid_response"],
    [sse(event({ error: { type: "rate_limit_error", message: "private diagnostic" } })), "rate_limited"],
    [new Response("private diagnostic", { status: 401 }), "unauthorized"],
  ]) {
    const adapter = new DeepSeekAdapter({ ...options, fetch: async () => response });
    await assert.rejects(adapter.complete(request), error => error.code === code && !error.message.includes("private diagnostic"));
  }
});
