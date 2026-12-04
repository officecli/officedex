import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHostModel } from "../src/hosted-model.mjs";

const origin = "https://platform.officecli.io";
const session = "officecli-session-fixture";
const fingerprint = "a".repeat(64);
const tool = { name: "word_replaceExact", parameters: { type: "object" } };
const user = { authenticated: true, user_id: 11 };
const allowed = { allowed: true, access_mode: "hosted", commit_token: { user_id: user.user_id } };
const request = {
  requestId: "hosted-test", stream: false, messages: [{ role: "user", content: "Replace exact text" }], tools: [tool],
};

async function setup(t, { identity = user, quota = allowed, license = { session_token: session } } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-hosted-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "officecli")
    : path.join(home, ".config", "officecli");
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, "config.json"), JSON.stringify({ license }), { mode: 0o600 });
  await writeFile(path.join(config, "license-state.json"), JSON.stringify({ fingerprint_hash: fingerprint }));
  const calls = [];
  const complete = createHostModel({
    OFFICEDEX_DEV_OFFICECLI_HOME: home, OFFICEDEX_DEV_OFFICECLI_BINARY: process.execPath,
  }, async (url, options) => {
    const { pathname } = new URL(url);
    calls.push([url, options]);
    if (pathname === "/api/cli/session") return Response.json({ data: identity });
    if (pathname === "/api/license/check") return Response.json({ data: quota });
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
      id: "tool-call", type: "function", function: { name: tool.name, arguments: '{"find":"Old","text":"New"}' },
    }] } }] }, { headers: { "X-Officedex-Credits-Charged": "2", "X-Officedex-Credit-Balance": "17" } });
  });
  return { calls, complete };
}

test("uses platform identity and quota for a released CLI profile and preserves provider settlement", async t => {
  const { calls, complete } = await setup(t);
  const result = await complete(request);
  assert.deepEqual(calls.map(([url]) => url), [
    `${origin}/api/cli/session`, `${origin}/api/license/check`, `${origin}/api/llm/v1/chat/completions`,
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
  assert.deepEqual(JSON.parse(model.body).tools, [{ type: "function", function: tool }]);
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
  assert.deepEqual(calls.map(([url]) => url), [`${origin}/api/license/check`, `${origin}/api/llm/v1/chat/completions`]);
  assert.equal(JSON.parse(calls[0][1].body).api_key, apiKey);
  for (const [, options] of calls) assert.equal(new Headers(options.headers).get("Authorization"), `Bearer ${apiKey}`);
});
