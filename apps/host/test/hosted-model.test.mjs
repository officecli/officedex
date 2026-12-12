import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHostedServices } from "../src/hosted-model.mjs";
import { createGeneralCapabilities } from "../src/general-capabilities.mjs";

const origin = "https://platform.officecli.io";
const session = "officecli-session-fixture";
const fingerprint = "a".repeat(64);
const tool = { name: "word_replaceExact", parameters: { type: "object" } };
const user = { authenticated: true, user_id: 11 };
const allowed = { allowed: true, access_mode: "hosted", commit_token: { user_id: user.user_id } };
const request = {
  requestId: "hosted-test", stream: false, messages: [{ role: "user", content: "Replace exact text" }], tools: [tool],
};

async function setup(t, { identity = user, quota = allowed, license = { session_token: session }, quotaResponse, searchResponse } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-hosted-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "officecli")
    : path.join(home, ".config", "officecli");
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, "config.json"), JSON.stringify({ license }), { mode: 0o600 });
  await writeFile(path.join(config, "license-state.json"), JSON.stringify({ fingerprint_hash: fingerprint }));
  const calls = [];
  const logs = [];
  const hosted = createHostedServices({
    OFFICEDEX_DEV_OFFICECLI_HOME: home, OFFICEDEX_DEV_OFFICECLI_BINARY: process.execPath,
  }, async (url, options) => {
    const { pathname } = new URL(url);
    calls.push([url, options]);
    if (pathname === "/api/cli/session") return Response.json({ data: identity });
    if (pathname === "/api/license/check") return quotaResponse ? quotaResponse() : Response.json({ data: quota });
    if (pathname === "/api/llm/v1/search") return searchResponse();
    if (pathname === "/api/llm/v1/responses") {
      return Response.json({
        id: "resp_hosted_1",
        status: "completed",
        output: [{ type: "function_call", id: "fc_1", call_id: "tool-call", name: tool.name, arguments: '{"find":"Old","text":"New"}', status: "completed" }],
      }, { headers: { "X-Officedex-Credits-Charged": "2", "X-Officedex-Credit-Balance": "17" } });
    }
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
      id: "tool-call", type: "function", function: { name: tool.name, arguments: '{"find":"Old","text":"New"}' },
    }] } }] }, { headers: { "X-Officedex-Credits-Charged": "2", "X-Officedex-Credit-Balance": "17" } });
  }, record => logs.push(record));
  return { calls, complete: hosted.complete, search: hosted.search, logs };
}

test("signed-in agent search preserves citations and reuses the billing ID on replay", async t => {
  const source = { url: "https://example.org/report", title: "Report", snippet: "Finding" };
  const { calls, search } = await setup(t, { searchResponse: () => Response.json({
    content: "Finding [1]", sources: [source, { url: "https://example.org/data" }],
  }) });
  const caps = createGeneralCapabilities({ hostedSearch: search });
  const call = { name: "web_search", callId: "lookup", args: { query: "  topic  ", maxResults: 2 } };
  const context = { sessionId: "session", turnId: "turn", stepId: "step", signal: new AbortController().signal };
  for (const callId of ["lookup", "lookup", "another-lookup"]) {
    const result = await caps.execute({ ...call, callId }, {}, context);
    assert.deepEqual(JSON.parse(result.text), { query: "topic", content: "Finding [1]", results: [
      source, { url: "https://example.org/data", title: "https://example.org/data", snippet: "" },
    ] });
  }
  const ids = calls.filter(([url]) => url === `${origin}/api/llm/v1/search`).map(([, options]) => {
    const headers = new Headers(options.headers);
    const body = JSON.parse(options.body);
    assert.equal(headers.get("Authorization"), `Bearer ${session}`);
    assert.equal(headers.get("X-Fingerprint-Hash"), fingerprint);
    assert.equal(headers.get("X-Request-Id"), body.request_id);
    assert.equal(body.query, "topic");
    assert.equal(body.max_results, 2);
    return body.request_id;
  });
  assert.equal(ids.length, 3);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[0], ids[2]);
});

test("hosted search reports rejected charges and skips hosted requests for anonymous users", async t => {
  const { search } = await setup(t, { license: { api_key: session }, searchResponse: () => new Response(null, { status: 402 }) });
  const caps = createGeneralCapabilities({ hostedSearch: search });
  const output = await caps.execute({ name: "web_search", args: { query: "topic" } }, {}, {});
  const receipt = JSON.parse(output.text);
  assert.equal(receipt.unavailable, true);
  assert.equal(receipt.reason, "quota_exceeded");
  assert.equal(receipt.status, 402);
  assert.deepEqual(receipt.results, []);
  const anonymous = await setup(t, { license: {} });
  assert.equal(await anonymous.search({ query: "topic", maxResults: 1, requestId: "test" }), undefined);
  assert.equal(anonymous.calls.length, 0);
});

test("recovers from a transient license check failure and submits the model request once", async t => {
  let checks = 0;
  const { calls, complete, logs } = await setup(t, { license: {}, quotaResponse: () =>
    ++checks === 1 ? new Response(null, { status: 503 }) : Response.json({ data: allowed }) });
  await complete(request);
  assert.deepEqual(logs.map(({ event, status, attempt }) => [event, status, attempt]),
    [["http_error", 503, 1], ["retry_response", 200, 2]]);
  assert.equal(logs[0].trace, logs[1].trace);
  assert.deepEqual(calls.map(([url]) => new URL(url).pathname), [
    "/api/license/check", "/api/license/check", "/api/llm/v1/responses",
  ]);
});

test("reports a persistent status connection failure as a network error", async t => {
  const { calls, complete, logs } = await setup(t, { license: { api_key: session }, quotaResponse() {
    throw new TypeError(session, { cause: { code: "ECONNRESET" } });
  } });
  await assert.rejects(complete(request), { code: "network_error" });
  assert.deepEqual(logs.map(({ stage, cause, code }) => [stage, cause, code]), [
    ["quota", "ECONNRESET", undefined], ["quota", "ECONNRESET", undefined], ["quota", undefined, "network_error"],
  ]);
  for (const privateValue of [session, fingerprint, request.messages[0].content]) {
    assert.ok(!JSON.stringify(logs).includes(privateValue));
  }
  assert.deepEqual(calls.map(([url]) => new URL(url).pathname), ["/api/license/check", "/api/license/check"]);
});

test("uses platform identity and quota for a released CLI profile and preserves provider settlement", async t => {
  const { calls, complete } = await setup(t);
  const result = await complete(request);
  assert.deepEqual(calls.map(([url]) => url), [
    `${origin}/api/cli/session`, `${origin}/api/license/check`, `${origin}/api/llm/v1/responses`,
  ]);
  for (const [, options] of calls) {
    assert.equal(new Headers(options.headers).get("Authorization"), `Bearer ${session}`);
    assert.equal(options.redirect, "error");
  }
  assert.equal(calls[0][1].method, "GET");
  const { request_nonce, ...quotaBody } = JSON.parse(calls[1][1].body);
  assert.match(request_nonce, /^[a-f\d-]{36}$/);
  assert.deepEqual(quotaBody, { action: "status", runtime_mode: "hosted", fingerprint_hash: fingerprint });
  const model = calls[2][1];
  assert.equal(new Headers(model.headers).get("X-Request-Id"), request.requestId);
  assert.equal(new Headers(model.headers).get("X-Fingerprint-Hash"), fingerprint);
  assert.deepEqual(JSON.parse(model.body).tools, [{ type: "function", ...tool, strict: false }]);
  assert.deepEqual(result.calls, [{ callId: "tool-call", name: tool.name, args: { find: "Old", text: "New" } }]);
  assert.deepEqual(result.settlement, { kind: "reported", creditsCharged: 2, creditBalance: 17 });
});

test("rejects an invalid stored session before checking quota", async t => {
  const { calls, complete } = await setup(t, { identity: { authenticated: false } });
  await assert.rejects(complete(request), { code: "unauthorized" });
  assert.deepEqual(calls.map(([url]) => url), [`${origin}/api/cli/session`]);
});

test("refuses a quota response that cannot be tied to the authenticated account", async t => {
  const { calls, complete } = await setup(t, { quota: { allowed: true, access_mode: "hosted", commit_token: {} } });
  await assert.rejects(complete(request), { code: "credential_unavailable" });
  assert.equal(calls.length, 2);
});

test("does not attribute exhausted anonymous quota to a signed-in user", async t => {
  const { calls, complete } = await setup(t, { quota: {
    allowed: false, access_mode: "blocked", reason_code: "hosted_credit_exhausted",
  } });
  await assert.rejects(complete(request), { code: "credential_unavailable" });
  assert.equal(calls.length, 2);
});

test("does not contact the platform when the request is already cancelled", async t => {
  const { calls, complete } = await setup(t);
  await assert.rejects(complete({ ...request, signal: AbortSignal.abort() }), { code: "aborted" });
  assert.equal(calls.length, 0);
});

test("surfaces platform quota exhaustion without attempting a completion", async t => {
  const { calls, complete } = await setup(t, { license: {}, quota: {
    allowed: false, access_mode: "blocked", reason_code: "hosted_credit_exhausted",
  } });
  await assert.rejects(complete(request), { code: "insufficient_credits", status: 402 });
  assert.deepEqual(calls.map(([url]) => url), [`${origin}/api/license/check`]);
  assert.equal(new Headers(calls[0][1].headers).has("Authorization"), false);
});

test("checks configured API key quota without treating the key as a CLI session", async t => {
  const apiKey = "officecli-api-key-fixture";
  const { calls, complete } = await setup(t, { license: { api_key: apiKey, session_token: session } });
  await complete(request);
  assert.deepEqual(calls.map(([url]) => url), [`${origin}/api/license/check`, `${origin}/api/llm/v1/responses`]);
  assert.equal(JSON.parse(calls[0][1].body).api_key, apiKey);
  for (const [, options] of calls) assert.equal(new Headers(options.headers).get("Authorization"), `Bearer ${apiKey}`);
});
