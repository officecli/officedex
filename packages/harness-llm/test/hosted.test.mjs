import assert from "node:assert/strict";
import { test } from "node:test";
import { HostedAdapter, HostedError } from "../src/hosted.ts";

const fingerprintHash = "synthetic-fingerprint";
const anonymous = { mode: "anonymous", fingerprintHash };
const request = { requestId: "session-turn-step-1", messages: [{ role: "user", content: "Hello" }] };
const part = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const event = value => `data: ${JSON.stringify(value)}\r\n\r\n`;
const done = "data: [DONE]\r\n\r\n";
const billing = ": officedex-billing {\"credits_charged\":0,\"credit_balance\":-3}\r\n\r\n";
const settled = { kind: "reported", creditsCharged: 0, creditBalance: -3 };

function sse(source, widths = [1, 2, 7, 65536]) {
  const bytes = new TextEncoder().encode(source);
  let offset = 0;
  let i = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const end = offset + widths[i++ % widths.length];
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function adapter(fetch, credentials = () => anonymous, baseUrl, protocol = "chat") {
  return new HostedAdapter({ fetch, credentials, baseUrl, protocol });
}

test("anonymous request uses the Hosted text profile and reports streamed deltas, usage and billing", async () => {
  const signals = [];
  const provider = adapter(async (url, init) => {
    assert.equal(url, "https://platform.officecli.io/api/llm/v1/chat/completions");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("authorization"), null);
    assert.equal(init.headers.get("x-fingerprint-hash"), fingerprintHash);
    assert.equal(init.headers.get("x-request-id"), request.requestId);
    assert.equal(init.headers.get("accept"), "text/event-stream");
    assert.deepEqual(JSON.parse(init.body), {
      model: "hosted/text", messages: request.messages, stream: true, stream_options: { include_usage: true },
    });
    return sse(": keepalive\r\n\r\n" + event(part({ reasoning_content: "thinking" })) +
      event(part({ content: "你好" })) + "data: {\"choices\": [],\r\ndata: \"usage\": {\"total_tokens\": 4}}\r\n\r\n" +
      event(part({}, "stop")) + billing + done, [1]);
  });

  assert.deepEqual(await provider.complete({ ...request,
    onDelta: delta => signals.push(delta), onSettlement: value => signals.push(value),
  }), { text: "你好", finishReason: "stop", usage: { total_tokens: 4 }, settlement: settled });
  assert.deepEqual(signals, [{ text: "你好" }, settled]);
});

test("signed-in and API-key requests use fresh bearer credentials and reuse the caller's billing ID", async () => {
  const sent = [];
  let reads = 0;
  const provider = adapter(async (url, init) => {
    assert.equal(url, "https://officecli.shimodev.com/api/llm/v1/chat/completions");
    sent.push([init.headers.get("authorization"), init.headers.get("x-fingerprint-hash"), init.headers.get("x-request-id")]);
    return sse(event(part({ content: "ok" }, "stop")) + done);
  }, async () => ++reads === 1
    ? { mode: "logged_in", token: "synthetic-session", fingerprintHash }
    : { mode: "api_key", token: "synthetic-key", fingerprintHash }, "https://officecli.shimodev.com/");
  for (let i = 0; i < 2; i++) assert.equal((await provider.complete(request)).text, "ok");
  assert.deepEqual(sent, [
    ["Bearer synthetic-session", fingerprintHash, request.requestId],
    ["Bearer synthetic-key", fingerprintHash, request.requestId],
  ]);
});

test("serializes tool definitions and history and assembles interleaved tool fragments by index", async () => {
  const tools = [{ name: "find", description: "Find a file", parameters: { type: "object" } }];
  const history = [request.messages[0], { role: "assistant", content: "", calls: [{ callId: "previous", name: "find", args: { q: "old" } }] },
    { role: "tool", callId: "previous", content: "found" }];
  const provider = adapter(async (_, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.tools, [{ type: "function", function: tools[0] }]);
    assert.deepEqual(body.messages, [
      history[0], { role: "assistant", content: null, tool_calls: [
        { id: "previous", type: "function", function: { name: "find", arguments: "{\"q\":\"old\"}" } },
      ] }, { role: "tool", tool_call_id: "previous", content: "found" },
    ]);
    return sse(event(part({ tool_calls: [
      { index: 1, id: "b", type: "function", function: { name: "find", arguments: "{\"q\":" } },
      { index: 0, id: "a", type: "function", function: { name: "fi", arguments: "{" } },
    ] })) + event(part({ tool_calls: [
      { index: 0, function: { name: "nd", arguments: "}" } },
      { index: 1, function: { arguments: "\"budget\"}" } },
    ] })) + event(part({}, "tool_calls")) + billing + done);
  });
  assert.deepEqual((await provider.complete({ ...request, messages: history, tools })).calls, [
    { callId: "a", name: "find", args: {} }, { callId: "b", name: "find", args: { q: "budget" } },
  ]);
});

test("blocking JSON uses settlement headers and handles a tool call", async () => {
  const call = { id: "call", type: "function", function: { name: "find", arguments: "{}" } };
  const provider = adapter(async (_, init) => {
    assert.equal(init.headers.get("accept"), "application/json");
    const body = JSON.parse(init.body);
    assert.equal(body.stream, false);
    assert.equal("stream_options" in body, false);
    return Response.json({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] }, {
      headers: { "X-Officedex-Credits-Charged": "0", "X-Officedex-Credit-Balance": "-3" },
    });
  });
  assert.deepEqual(await provider.complete({ ...request, stream: false }), {
    text: "", finishReason: "tool_calls", calls: [{ callId: "call", name: "find", args: {} }], settlement: settled,
  });
});

test("missing or malformed settlement keeps a complete response and signals unavailable", async () => {
  const signals = [];
  const provider = adapter(async () => sse(event(part({ content: "answer" }, "stop")) +
    ": officedex-billing {\"credits_charged\":-1,\"credit_balance\":100}\n\n" + done));
  const reply = await provider.complete({ ...request, onSettlement: value => signals.push(value) });
  assert.equal(reply.text, "answer");
  assert.deepEqual(reply.settlement, { kind: "unavailable" });
  assert.deepEqual(signals, [reply.settlement]);
});

test("truncated streams reject but still report observed settlement exactly once", async () => {
  const signals = [];
  const provider = adapter(async () => sse(event(part({ content: "partial" })) + billing + billing));
  await assert.rejects(provider.complete({ ...request, onSettlement: value => signals.push(value) }), {
    code: "incomplete_response",
  });
  assert.deepEqual(signals, [settled]);
});

test("an accepted stream that disconnects without billing reports unavailable", async () => {
  const signals = [];
  const provider = adapter(async () => sse(event(part({ content: "partial" }))));
  await assert.rejects(provider.complete({ ...request, onSettlement: value => signals.push(value) }), {
    code: "incomplete_response",
  });
  assert.deepEqual(signals, [{ kind: "unavailable" }]);
});

test("a settlement observer failure cannot fail a completed step", async () => {
  const provider = adapter(async () => sse(event(part({ content: "answer" }, "stop")) + billing + done));
  const reply = await provider.complete({ ...request, onSettlement() { throw new Error("observer unavailable"); } });
  assert.deepEqual(reply.settlement, settled);
  assert.equal(reply.text, "answer");
});

test("throwing and rejecting delta observers leave completed tool calls and settlement intact", async () => {
  const call = { index: 0, id: "call", function: { name: "find", arguments: "{}" } };
  const signals = [];
  const provider = adapter(async () => sse(event(part({ content: "Looking" })) +
    event(part({ content: " now", tool_calls: [call] }, "tool_calls")) + billing + done));
  const reply = await provider.complete({ ...request,
    onDelta(delta) {
      signals.push(delta.text);
      if (signals.length === 1) throw new Error("observer threw");
      return Promise.reject(new Error("observer rejected"));
    },
    async onSettlement(value) {
      signals.push(value);
      throw new Error("settlement observer rejected");
    },
  });
  assert.deepEqual(reply, { text: "Looking now", finishReason: "tool_calls",
    calls: [{ callId: "call", name: "find", args: {} }], settlement: settled });
  assert.deepEqual(signals, ["Looking", " now", settled]);
});

test("accepts billing in a later chunk after DONE and ignores subsequent model data", async () => {
  const first = event(part({ content: "answer" }, "stop")) + done;
  const tail = event({ error: { code: "rate_limited" } }) + billing;
  const seen = [];
  const provider = adapter(async () => sse(first + tail, [first.length, 3, 13]));
  const reply = await provider.complete({ ...request, onSettlement: value => seen.push(value) });
  assert.equal(reply.text, "answer");
  assert.deepEqual(reply.settlement, settled);
  assert.deepEqual(seen, [settled]);
});

function stalledBody(type, firstChunk, onCancel, status = 200) {
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(firstChunk)); },
    cancel() { onCancel(); },
  }), { status, headers: { "Content-Type": type } });
}

test("a stalled or cancelled footer wait keeps the completed response and releases the reader", { timeout: 2_000 }, async () => {
  for (const cancelledByCaller of [false, true]) {
    let cancelled = false;
    const abort = new AbortController();
    const provider = adapter(async () => stalledBody("text/event-stream",
      event(part({ content: "answer" }, "stop")) + done, () => { cancelled = true; }));
    const abortTimer = cancelledByCaller ? setTimeout(() => abort.abort(), 10) : undefined;
    try {
      const reply = await provider.complete({ ...request, signal: abort.signal });
      assert.equal(reply.text, "answer");
      assert.deepEqual(reply.settlement, { kind: "unavailable" });
      assert.equal(cancelled, true);
    } finally {
      clearTimeout(abortTimer);
    }
  }
});

test("partial or malformed tool arguments never produce a runnable tool call", async () => {
  const fragment = { index: 0, id: "call", function: { name: "find", arguments: "{\"missing\":" } };
  for (const [finish, code] of [["tool_calls", "invalid_response"], ["length", "incomplete_response"]]) {
    const provider = adapter(async () => sse(event(part({ tool_calls: [fragment] }, finish)) + done));
    await assert.rejects(provider.complete(request), { code });
  }
});

test("normalizes HTTP and stream errors without exposing sensitive bodies or retrying", async () => {
  for (const [status, code] of [[401, "unauthorized"], [402, "insufficient_credits"], [429, "rate_limited"],
    [502, "upstream_credential_rejected"], [504, "upstream_timeout"]]) {
    let calls = 0;
    const provider = adapter(async () => {
      calls++;
      return Response.json({ error: { code, message: "synthetic sensitive upstream info" } }, {
        status, headers: status === 429 ? { "Retry-After": "12" } : {},
      });
    });
    await assert.rejects(provider.complete(request), error => {
      assert.ok(error instanceof HostedError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.retryAfter, status === 429 ? "12" : undefined);
      assert.doesNotMatch(error.message, /sensitive/);
      return true;
    });
    assert.equal(calls, 1);
  }
  const provider = adapter(async () => sse(event({ error: { type: "rate_limited" } }) + done));
  await assert.rejects(provider.complete(request), { code: "rate_limited" });
  await assert.rejects(adapter(async () => { throw new Error("private proxy details"); }).complete(request),
    { code: "network_error", message: "The Hosted request could not be sent." });
});

test("HTTP statuses take priority and server errors cannot claim local failure codes", async () => {
  const fetch = (status, code) => async () => Response.json({ error: { code } }, { status });
  for (const [status, expected] of [[401, "unauthorized"], [402, "insufficient_credits"], [429, "rate_limited"]]) {
    const provider = adapter(fetch(status, "upstream_unavailable"));
    await assert.rejects(provider.complete(request), { status, code: expected });
  }
  await assert.rejects(adapter(fetch(502, "aborted")).complete(request), { status: 502, code: "upstream_error" });
  await assert.rejects(adapter(fetch(502, "arbitrary")).complete(request), { status: 502, code: "upstream_error" });
  const provider = adapter(async () => sse(event({ error: { code: "credential_unavailable" } }) + done));
  await assert.rejects(provider.complete(request), { code: "upstream_error" });
});

test("passes only valid and bounded Retry-After delays or HTTP dates", async () => {
  const future = new Date(Date.now() + 60_000).toUTCString();
  const past = new Date(Date.now() - 60_000).toUTCString();
  for (const [header, expected] of [["12", "12"], ["0012", "12"], [future, future], [past, undefined],
    ["0", undefined], ["-1", undefined], ["1e3", undefined], ["12, 34", undefined], ["2147484", undefined],
    ["999999999999999999999999", undefined], ["2030-01-01", undefined], ["private upstream detail", undefined]]) {
    const provider = adapter(async () => new Response(null, { status: 429, headers: { "Retry-After": header } }));
    await assert.rejects(provider.complete(request), error => {
      assert.equal(error.code, "rate_limited");
      assert.equal(error.retryAfter, expected);
      return true;
    });
  }
});

test("caps aggregate response bytes and cancels oversized SSE, JSON and HTTP error bodies", { timeout: 5_000 }, async () => {
  const encoder = new TextEncoder();
  for (const [status, type, chunk, limit, code] of [
    [200, "text/event-stream", encoder.encode(`: ${"x".repeat(1024 * 1024)}\n\n`), 32 * 1024 * 1024, "invalid_response"],
    [200, "application/json", encoder.encode("界".repeat(128 * 1024)), 8 * 1024 * 1024, "invalid_response"],
    [502, "application/json", encoder.encode(" ".repeat(16 * 1024)), 64 * 1024, "upstream_error"],
  ]) {
    let pulled = 0;
    let cancelled = false;
    const provider = adapter(async () => new Response(new ReadableStream({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }), { status, headers: { "Content-Type": type, "Content-Length": "1" } }));
    await assert.rejects(provider.complete(request), { code });
    assert.equal(cancelled, true);
    assert.ok(pulled > limit && pulled <= limit + 2 * chunk.byteLength, `${type} read ${pulled} bytes`);
  }
});

test("aborting a stalled success or error JSON body releases its reader", { timeout: 1_000 }, async () => {
  for (const status of [200, 502]) {
    const abort = new AbortController();
    let cancelled = false;
    const provider = adapter(async () => stalledBody("application/json", "{", () => { cancelled = true; }, status));
    const pending = provider.complete({ ...request, signal: abort.signal });
    const timer = setTimeout(() => abort.abort(), 10);
    try {
      await assert.rejects(pending, { code: "aborted" });
      assert.equal(cancelled, true);
    } finally {
      clearTimeout(timer);
    }
  }
});

test("rejects missing fingerprints, blank bearer tokens and untrusted origins before fetch", async () => {
  const fetch = async () => assert.fail("must not send");
  await assert.rejects(adapter(fetch, () => ({ ...anonymous, fingerprintHash: "" })).complete(request),
    { code: "credential_unavailable" });
  await assert.rejects(adapter(fetch, () => ({ mode: "logged_in", fingerprintHash, token: "" })).complete(request),
    { code: "credential_unavailable" });
  assert.throws(() => adapter(fetch, () => anonymous, "https://platform.officecli.io.invalid"), { code: "invalid_request" });
});

test("cancellation propagates to fetch and releases a stalled SSE body", async () => {
  const abort = new AbortController();
  let cancelled = false;
  const provider = adapter(async (_, init) => {
    assert.equal(init.signal, abort.signal);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(event(part({ content: "partial" })))); },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  await assert.rejects(provider.complete({ ...request, signal: abort.signal, onDelta: () => abort.abort() }),
    { code: "aborted" });
  assert.equal(cancelled, true);
});

test("keeps raw chat reasoning out of public deltas", async () => {
  const deltas = [];
  const stream =
    event(part({ reasoning_content: "Step 1. " })) +
    event(part({ reasoning: "Step 2." })) +
    event(part({ content: "Done." }, "stop")) +
    billing +
    done;
  const provider = adapter(async () => sse(stream));
  const reply = await provider.complete({ ...request, onDelta: delta => deltas.push(delta) });
  assert.equal(reply.text, "Done.");
  assert.deepEqual(deltas, [
    { text: "Done." },
  ]);
});

test("auto protocol prefers hosted /responses, streams CoT summaries, tool calls, and billing", async () => {
  const signals = [];
  const respEvent = (type, payload) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...payload })}\r\n\r\n`;
  const tools = [{ name: "web_search", description: "Search", parameters: { type: "object" } }];
  const provider = new HostedAdapter({
    credentials: () => anonymous,
    fetch: async (url, init) => {
      assert.equal(url, "https://platform.officecli.io/api/llm/v1/responses");
      const body = JSON.parse(init.body);
      assert.deepEqual(body, {
        model: "hosted/text",
        input: request.messages,
        store: false,
        stream: true,
        reasoning: { summary: "auto" },
        tools: [{ type: "function", ...tools[0], strict: false }],
      });
      return sse(
        ": keepalive\r\n\r\n" +
        respEvent("response.reasoning_summary_text.delta", { delta: "**Planning**\nChecking sources." }) +
        respEvent("response.output_item.added", {
          output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "web_search", arguments: "" },
        }) +
        respEvent("response.function_call_arguments.delta", { output_index: 0, item_id: "fc_1", delta: "{\"q\":\"news\"}" }) +
        respEvent("response.output_item.done", {
          output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "web_search", arguments: "{\"q\":\"news\"}", status: "completed" },
        }) +
        respEvent("response.completed", {
          response: {
            id: "resp_1", status: "completed",
            output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "web_search", arguments: "{\"q\":\"news\"}", status: "completed" }],
            usage: { input_tokens: 12, output_tokens: 5 },
          },
        }) +
        billing +
        done,
        [3, 11],
      );
    },
  });
  const reply = await provider.complete({
    ...request,
    tools,
    onDelta: delta => signals.push(delta),
    onSettlement: value => signals.push(value),
  });
  assert.deepEqual(reply, {
    text: "",
    calls: [{ callId: "call_1", name: "web_search", args: { q: "news" } }],
    finishReason: "tool_calls",
    usage: { input_tokens: 12, output_tokens: 5 },
    settlement: settled,
  });
  assert.deepEqual(signals, [
    { reasoning: "**Planning**\nChecking sources." },
    settled,
  ]);
});

test("auto protocol falls back to /chat/completions on 404 or 501 responses_unsupported and caches fallback per fetch", async () => {
  for (const fallbackStatus of [404, 501]) {
    const urls = [];
    const mockFetch = async (url, init) => {
      urls.push(url);
      const body = JSON.parse(init.body);
      if (url.endsWith("/responses")) {
        assert.deepEqual(body.reasoning, { summary: "auto", effort: "low" });
        return new Response(JSON.stringify({ error: { code: "responses_unsupported", message: "chat-only" } }), {
          status: fallbackStatus,
          headers: { "Content-Type": "application/json" },
        });
      }
      assert.equal("reasoning" in body, false);
      return sse(event(part({ content: "fallback-ok" }, "stop")) + billing + done);
    };
    const first = new HostedAdapter({ fetch: mockFetch, credentials: () => anonymous });
    const settlements = [];
    const reply1 = await first.complete({ ...request, reasoningEffort: "low", onSettlement: s => settlements.push(s) });
    assert.equal(reply1.text, "fallback-ok");
    assert.deepEqual(settlements, [settled]);
    // A second HostedAdapter sharing the same fetch skips /responses once fallback is learned.
    const second = new HostedAdapter({ fetch: mockFetch, credentials: () => anonymous });
    const reply2 = await second.complete(request);
    assert.equal(reply2.text, "fallback-ok");
    assert.deepEqual(urls, [
      "https://platform.officecli.io/api/llm/v1/responses",
      "https://platform.officecli.io/api/llm/v1/chat/completions",
      "https://platform.officecli.io/api/llm/v1/chat/completions",
    ]);
  }
});
