import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAIAdapter } from "../src/openai.ts";

const apiKey = "synthetic-key";
const model = "synthetic-model";
const request = { requestId: "step-1", messages: [{ role: "user", content: "Hello" }] };
const host = "https://provider.example";
const tool = { name: "lookup", description: "Find a document", parameters: { type: "object" } };
const previousCall = { callId: "previous", name: "lookup", args: { query: "old" } };
const history = [...request.messages, { role: "assistant", content: "", calls: [previousCall] },
  { role: "tool", callId: "previous", content: "Found a file" }];
const encoder = new TextEncoder();
const data = value => `data: ${JSON.stringify(value)}\r\n\r\n`;
const chat = (delta, finish_reason = null) => data({ choices: [{ index: 0, delta, finish_reason }] });
const done = "data: [DONE]\r\n\r\n";
const event = (type, value = {}) => `event: ${type}\r\n${data({ type, ...value })}`;

function sse(source, widths = [2, 17, 1]) {
  const bytes = encoder.encode(source);
  let offset = 0;
  let part = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const end = offset + widths[part++ % widths.length];
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function adapter(fetch, options = {}) {
  return new OpenAIAdapter({ apiKey, model, fetch, ...options });
}

test("Chat streams UTF-8 text and reasoning, preserves final usage and sends the native request", async () => {
  const deltas = [];
  const provider = adapter(async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/chat/completions");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).get("Authorization"), `Bearer ${apiKey}`);
    assert.deepEqual(JSON.parse(init.body), {
      model, messages: request.messages, stream: true, stream_options: { include_usage: true },
    });
    return sse(chat({ role: "assistant", reasoning_content: "Thinking" }) +
      chat({ content: "你好" }) + chat({ content: "!" }, "stop") +
      data({ choices: [], usage: { total_tokens: 4 } }) + done, [1]);
  });
  assert.deepEqual(await provider.complete({ ...request, onDelta: delta => deltas.push(delta) }), {
    text: "你好!", finishReason: "stop", usage: { total_tokens: 4 },
  });
  assert.deepEqual(deltas, [{ text: "你好" }, { text: "!" }]);
});

test("Chat preserves custom base paths and assembles interleaved tool calls", async () => {
  const provider = adapter(async (url, init) => {
    assert.equal(String(url), `${host}/gateway/v1/chat/completions`);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.messages, [history[0],
      { role: "assistant", content: null, tool_calls: [{ type: "function", id: "previous",
        function: { name: "lookup", arguments: "{\"query\":\"old\"}" } }] },
      { role: "tool", tool_call_id: "previous", content: "Found a file" },
    ]);
    assert.deepEqual(body.tools, [{ type: "function", function: tool }]);
    assert.equal("stream_options" in body, false);
    return sse(chat({ tool_calls: [
      { index: 1, id: "call-b", type: "function", function: { name: "lookup", arguments: "{\"query\":" } },
      { index: 0, id: "call-", type: "function", function: { name: "look", arguments: "{" } },
    ] }) + chat({ tool_calls: [
      { index: 0, id: "a", function: { name: "up", arguments: "}" } },
      { index: 1, function: { arguments: "\"new\"}" } },
    ] }) + chat({}, "tool_calls"));
  }, { baseUrl: `${host}/gateway/v1/` });
  assert.deepEqual(await provider.complete({ ...request, messages: history, tools: [tool] }), {
    text: "", finishReason: "tool_calls", calls: [
      { callId: "call-a", name: "lookup", args: {} },
      { callId: "call-b", name: "lookup", args: { query: "new" } },
    ],
  });
});

test("Chat accepts a blocking response and rejects truncated or invalid tool output", async () => {
  const provider = adapter(async (_, init) => {
    assert.equal(new Headers(init.headers).get("Accept"), "application/json");
    assert.equal(JSON.parse(init.body).stream, false);
    return Response.json({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] });
  });
  assert.deepEqual(await provider.complete({ ...request, stream: false }), { text: "answer", finishReason: "stop" });
  const partial = { index: 0, id: "call", function: { name: "lookup", arguments: "{\"query\":" } };
  for (const [response, code] of [
    [chat({ content: "partial" }), "incomplete_response"],
    [chat({ tool_calls: [partial] }, "length") + done, "incomplete_response"],
    [chat({ tool_calls: [partial] }, "tool_calls") + done, "invalid_response"],
  ]) {
    await assert.rejects(adapter(async () => sse(response)).complete(request), { code });
  }
});

test("Responses uses function items and reconstructs interleaved arguments with the correct call IDs", async () => {
  const deltas = [];
  const startCall = (output_index, id, call_id) => event("response.output_item.added", {
    output_index, item: { type: "function_call", id, call_id, name: "lookup", arguments: "" },
  });
  const arg = (output_index, item_id, delta) => event("response.function_call_arguments.delta", { output_index, item_id, delta });
  const finishArgs = (output_index, item_id, args) => event("response.function_call_arguments.done", {
    output_index, item_id, arguments: args,
  });
  const provider = adapter(async (url, init) => {
    assert.equal(String(url), `${host}/byok/v1/responses`);
    assert.deepEqual(JSON.parse(init.body), {
      model, stream: true, store: false, reasoning: { summary: "auto" }, input: [
        history[0], { type: "function_call", call_id: "previous", name: "lookup", arguments: "{\"query\":\"old\"}" },
        { type: "function_call_output", call_id: "previous", output: "Found a file" },
      ], tools: [{ type: "function", ...tool, strict: false }],
    });
    return sse(event("response.reasoning_summary_text.delta", { delta: "Checking" }) +
      event("response.output_text.delta", { item_id: "msg", output_index: 1, content_index: 0, delta: "Searching" }) +
      startCall(3, "item-b", "call-b") + startCall(2, "item-a", "call-a") +
      arg(2, "item-a", "{\"query\":") + arg(3, "item-b", "{}") + arg(2, "item-a", "\"new\"}") +
      finishArgs(2, "item-a", "{\"query\":\"new\"}") + finishArgs(3, "item-b", "{}") +
      event("response.completed", { response: { status: "completed", usage: { input_tokens: 8 } } }));
  }, { protocol: "responses", baseUrl: `${host}/byok/v1` });
  assert.deepEqual(await provider.complete({ ...request, messages: history, tools: [tool], onDelta: delta => deltas.push(delta) }), {
    text: "Searching", finishReason: "completed", usage: { input_tokens: 8 },
    calls: [{ callId: "call-a", name: "lookup", args: { query: "new" } }, { callId: "call-b", name: "lookup", args: {} }],
  });
  assert.deepEqual(deltas, [{ reasoning: "Checking" }, { text: "Searching" }]);
});

test("Responses parses complete output snapshots without duplicating streamed text", async () => {
  const output = [
    { type: "reasoning", summary: [] },
    { type: "message", content: [{ type: "output_text", text: "Confirmed" }] },
    { type: "function_call", id: "output-item", call_id: "call-id", name: "lookup", arguments: "{}", status: "completed" },
  ];
  const response = { status: "completed", output, usage: { output_tokens: 3 } };
  const delta = event("response.output_text.delta", { output_index: 1, content_index: 0, delta: "Con" });
  for (const stream of [true, false]) {
    const provider = adapter(async () => stream
      ? sse(delta + event("response.completed", { response })) : Response.json(response), { protocol: "responses" });
    assert.deepEqual(await provider.complete({ ...request, stream }), {
      text: "Confirmed", calls: [{ callId: "call-id", name: "lookup", args: {} }],
      finishReason: "completed", usage: { output_tokens: 3 },
    });
  }
});

test("Responses requires completion and rejects unfinished calls even with valid partial JSON", async () => {
  const call = { type: "function_call", id: "item", call_id: "call", name: "lookup", arguments: "{}" };
  const added = event("response.output_item.added", { output_index: 0, item: call });
  for (const wire of [added + done, added + event("response.incomplete"), added +
    event("response.completed", { response: { status: "completed" } })]) {
    const provider = adapter(async () => sse(wire), { protocol: "responses" });
    await assert.rejects(provider.complete(request), { code: "incomplete_response" });
  }
});

test("sanitizes provider errors, endpoints and transport failures, and refuses redirects", async () => {
  const secretPattern = /synthetic-key|credential detail/;
  const check = expected => error => {
    assert.equal(error.code, expected);
    assert.doesNotMatch(String(error) + JSON.stringify(error), secretPattern);
    return true;
  };
  assert.throws(() => adapter(async () => assert.fail(), { baseUrl: `${apiKey}: abc` }), check("invalid_endpoint"));
  assert.throws(() => adapter(async () => assert.fail(), { baseUrl: `https://user:${apiKey}@provider.example/v1` }),
    check("invalid_endpoint"));
  const responses = adapter(async () => sse(event("response.failed", {
    response: { error: { code: "insufficient_quota", message: apiKey } },
  })), { protocol: "responses" });
  await assert.rejects(responses.complete(request), check("insufficient_credits"));
  await assert.rejects(adapter(async () => Response.json({ message: apiKey }, { status: 401 })).complete(request),
    check("unauthorized"));
  await assert.rejects(adapter(async () => { throw new Error("credential detail"); }).complete(request), check("network_error"));
  const badSchema = { name: "broken", parameters: { toJSON() { throw new Error(apiKey); } } };
  let invalidSent = false;
  const invalid = adapter(async () => {
    invalidSent = true;
    return Response.json({});
  });
  await assert.rejects(invalid.complete({ ...request, tools: [badSchema] }), check("invalid_request"));
  assert.equal(invalidSent, false);
  let sent = 0;
  await assert.rejects(adapter(async (_, init) => {
    sent++;
    assert.equal(init.redirect, "error");
    return Response.redirect(`${host}/other`, 307);
  }).complete(request), check("invalid_request"));
  assert.equal(sent, 1);
});

test("both protocols propagate cancellation and release a pending SSE reader", { timeout: 2_000 }, async () => {
  for (const protocol of ["chat", "responses"]) {
    const controller = new AbortController();
    let cancelled = false;
    const fragment = protocol === "chat" ? chat({ content: "partial" }) :
      event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "partial" });
    const provider = adapter(async (_, init) => {
      assert.equal(init.signal, controller.signal);
      return new Response(new ReadableStream({
        start(stream) { stream.enqueue(encoder.encode(fragment)); },
        cancel() { cancelled = true; },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }, { protocol });
    await assert.rejects(provider.complete({ ...request, signal: controller.signal,
      onDelta: () => controller.abort(new Error(apiKey)),
    }), { code: "aborted" });
    assert.equal(cancelled, true);
  }
});

test("Responses retries without reasoning.summary on 400 and caches the fallback for later calls", async () => {
  const bodies = [];
  const provider = adapter(async (url, init) => {
    assert.equal(String(url), `${host}/v1/responses`);
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.reasoning) {
      return new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning.summary" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return sse(event("response.completed", {
      response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] },
    }));
  }, { baseUrl: `${host}/v1`, protocol: "responses" });

  assert.equal((await provider.complete(request)).text, "ok");
  assert.equal((await provider.complete(request)).text, "ok");
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0].reasoning, { summary: "auto" });
  assert.equal("reasoning" in bodies[1], false);
  assert.equal("reasoning" in bodies[2], false);
});
