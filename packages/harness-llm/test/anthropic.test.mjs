import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicAdapter } from "../src/anthropic.ts";

const request = { requestId: "test-step", messages: [{ role: "user", content: "Read the document." }] };
const options = { apiKey: "fixture-key", model: "claude-fixture" };
const definition = { name: "read", description: "Read a file", parameters: { type: "object" } };
const call = { callId: "toolu_1", name: "read", args: { file: "notes" } };
const event = (type, fields = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...fields })}\r\n\r\n`;
const start = event("message_start", { message: { content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
const block = (index, content_block) => event("content_block_start", { index, content_block });
const delta = (index, delta) => event("content_block_delta", { index, delta });
const stop = index => event("content_block_stop", { index });
const finish = (stop_reason = "tool_use") => event("message_delta", { delta: { stop_reason }, usage: { output_tokens: 9 } }) +
  event("message_stop");

function sse(text, split = false) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const chunk = bytes.subarray(offset, offset + (split ? 1 : bytes.length));
      offset += chunk.length;
      controller.enqueue(chunk);
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

test("Anthropic sends native Messages headers, system blocks, and grouped tool results", async () => {
  const adapter = new AnthropicAdapter({ ...options, baseUrl: "https://gateway.example.test/proxy/v1/", async fetch(url, init) {
    assert.equal(url, "https://gateway.example.test/proxy/v1/messages");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-api-key"), options.apiKey);
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-request-id"), null);
    const payload = JSON.parse(init.body);
    assert.equal(payload.model, options.model);
    assert.equal(payload.stream, false);
    assert.ok(payload.max_tokens > 0);
    assert.deepEqual(payload.system, [{ type: "text", text: "Follow the document." }]);
    assert.deepEqual(payload.tools, [{ name: "read", description: "Read a file", input_schema: { type: "object" } }]);
    assert.deepEqual(payload.messages, [
      { role: "user", content: [{ type: "text", text: request.messages[0].content }] },
      { role: "assistant", content: [
        { type: "tool_use", id: call.callId, name: call.name, input: call.args },
        { type: "tool_use", id: "toolu_2", name: "read", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: call.callId, content: "first" },
        { type: "tool_result", tool_use_id: "toolu_2", content: "second" },
        { type: "text", text: "Summarize both." },
      ] },
    ]);
    return Response.json({ content: [{ type: "text", text: "Summary." }], stop_reason: "end_turn", usage: { output_tokens: 2 } });
  } });
  assert.deepEqual(await adapter.complete({ ...request, stream: false, tools: [definition], messages: [
    { role: "system", content: "Follow the document." }, ...request.messages,
    { role: "assistant", content: "", calls: [call, { ...call, callId: "toolu_2", args: {} }] },
    { role: "tool", callId: call.callId, content: "first" },
    { role: "tool", callId: "toolu_2", content: "second" },
    { role: "user", content: "Summarize both." },
  ], onSettlement() { assert.fail("BYOK must not report Hosted billing"); } }), {
    text: "Summary.", finishReason: "end_turn", usage: { output_tokens: 2 },
  });
});

test("Anthropic assembles fragmented tool input and preserves text, thinking deltas and usage", async () => {
  const events = start + event("ping") + block(0, { type: "thinking", thinking: "" }) +
    delta(0, { type: "thinking_delta", thinking: "Check first." }) + delta(0, { type: "signature_delta", signature: "fixture" }) +
    stop(0) + block(1, { type: "text", text: "" }) + delta(1, { type: "text_delta", text: "已读取" }) + stop(1) +
    block(2, { type: "tool_use", id: call.callId, name: call.name, input: {} }) +
    delta(2, { type: "input_json_delta", partial_json: '{"file":' }) +
    delta(2, { type: "input_json_delta", partial_json: '"notes"}' }) + stop(2) + finish();
  const deltas = [];
  const adapter = new AnthropicAdapter({ ...options, async fetch(url) {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    return sse(events, true);
  } });
  assert.deepEqual(await adapter.complete({ ...request, onDelta: value => deltas.push(value) }), {
    text: "已读取", calls: [call], finishReason: "tool_use", usage: { input_tokens: 5, output_tokens: 9 },
  });
  assert.deepEqual(deltas, [{ reasoning: "Check first." }, { text: "已读取" }]);
});

test("Anthropic rejects unfinished tool input, a truncated stream and sanitized provider errors", async () => {
  const tool = block(0, { type: "tool_use", id: call.callId, name: call.name, input: {} });
  for (const [source, code] of [
    [start + tool + delta(0, { type: "input_json_delta", partial_json: '{"file":' }) + stop(0) + finish(), "invalid_response"],
    [start + tool + stop(0), "incomplete_response"],
    [start + event("error", { error: { type: "overloaded_error", message: "private diagnostic" } }), "upstream_error"],
  ]) {
    const adapter = new AnthropicAdapter({ ...options, fetch: async () => sse(source) });
    await assert.rejects(adapter.complete(request), error => error.code === code && !error.message.includes("private diagnostic"));
  }
});

test("Anthropic refuses incomplete tool history before dispatch and forwards cancellation", async () => {
  const signal = AbortSignal.abort();
  const adapter = new AnthropicAdapter({ ...options, async fetch() { assert.fail("unexpected dispatch"); } });
  await assert.rejects(adapter.complete({
    ...request, messages: [...request.messages, { role: "assistant", content: "", calls: [call] }],
  }), { code: "invalid_request" });
  await assert.rejects(adapter.complete({ ...request, signal }), { code: "aborted" });
});

test("Anthropic accepts the unversioned base URL from existing settings", async () => {
  const adapter = new AnthropicAdapter({ ...options, baseUrl: "https://api.anthropic.com/", async fetch(url) {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    return Response.json({ content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" });
  } });
  assert.deepEqual(await adapter.complete({ ...request, stream: false }), { text: "Done.", finishReason: "end_turn" });
});
