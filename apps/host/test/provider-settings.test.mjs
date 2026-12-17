import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildOfficeCliEnv } from "../../../packages/harness-tools/src/officecli-env.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createProviderSettings } from "../src/provider-settings.mjs";

const baseUrl = "https://provider.example.invalid/v1";
const custom = { provider: "openai", name: "Custom slides", modelId: "slides-model", baseUrl };

function channelFixture() {
  const channel = new EventEmitter();
  const entries = new Map();
  const sent = [];
  channel.connected = true;
  channel.send = (request, done) => {
    assert.equal(request.type, "host:credential");
    const { id, method, providerId, expectedRevision, value } = request;
    sent.push({ method, providerId });
    const record = entries.get(providerId) ?? { revision: 0, value: null };
    const response = { type: "desktop:credential", id, ok: true };
    if (method === "get") Object.assign(response, record);
    else if (expectedRevision !== record.revision) Object.assign(response, { ok: false, code: "credential_conflict" });
    else {
      const revision = record.revision + 1;
      entries.set(providerId, { revision, value: method === "set" ? value : null });
      response.revision = revision;
    }
    queueMicrotask(() => {
      done();
      channel.emit("message", response);
    });
  };
  return { channel, entries, sent };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-provider-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { channel, entries, sent } = channelFixture();
  function open() {
    const service = createProviderSettings(root, { channel, ...options });
    const route = (method, pathname, body) => service.route({ method, pathname, body });
    t.after(() => service.close());
    return { ...service, route };
  }
  return { root, channel, entries, sent, open };
}

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const editRequest = {
  requestId: "edit-turn",
  messages: [{ role: "user", content: "Review the current document." }],
  tools: [{ name: "read", description: "Read the document", parameters: { type: "object" } }],
};

const event = (type, value = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const data = value => `data: ${JSON.stringify(value)}\n\n`;
const chat = (text, reason = null) => data({ choices: [{ index: 0, delta: { content: text }, finish_reason: reason }] });

test("catalog isolates credentials and pins concurrent sessions across restart, deletion and default changes", async t => {
  const { open, root } = await fixture(t);
  const first = open();
  const save = input => first.route("PUT", "/v1/models/provider", input);
  const keys = [randomUUID(), randomUUID()];
  const shared = { baseUrl, models: ["one", "two", "one"] };
  const { id } = (await save({ ...shared, name: "Team", apiKey: keys[0] })).body;
  await save({ ...shared, name: "Personal", apiKey: keys[1] });
  const catalog = (await first.route("GET", "/v1/models/catalog")).body;
  assert.equal(catalog.length, 5);
  assert.equal(catalog[0].defaultId, "official");
  assert.notEqual(catalog[1].id, catalog[3].id);
  await first.route("PUT", "/v1/models/selection", { id: catalog[4].id });
  await save({ ...shared, id, name: "Renamed" });
  const service = open();
  const run = model => service.withModel(model.id, async () => {
    await delay(1);
    return (await service.resolveGeneration()).provider;
  });
  const [a, b, c] = await Promise.all([run(catalog[1]), run(catalog[4]), run(catalog[0])]);
  assert.deepEqual([a.model, b.model, c.mode], ["one", "two", "hosted"]);
  assert.equal(a.apiKey, keys[0]);
  assert.equal(b.apiKey, keys[1]);
  assert.equal((await service.resolveGeneration()).provider.apiKey, keys[1]);
  await service.route("PUT", "/v1/models/provider", { ...shared, id, name: "Team", models: ["two"] });
  await assert.rejects(run(catalog[1]), { status: 409 });
  await service.route("DELETE", "/v1/models/provider", { id });
  await assert.rejects(run(catalog[2]), { status: 409 });
  assert.equal((await open().resolveGeneration()).provider.apiKey, keys[1]);
  const settings = await readFile(join(root, "v2/settings.json"), "utf8");
  for (const key of keys) assert.ok(!settings.includes(key) && !JSON.stringify(catalog).includes(key));
});

test("provider protocol switches keep the credential and session model while changing discovery and completion requests", async t => {
  const { open, entries } = await fixture(t);
  const seen = [];
  const endpoint = await listen(t, (req, res) => {
    seen.push({ path: req.url, bearer: req.headers.authorization, key: req.headers["x-api-key"], version: req.headers["anthropic-version"] });
    req.resume();
    const reply = req.method === "GET" ? { data: [{ id: "shared" }] } :
      req.url.endsWith("/messages") ? { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } :
      req.url.endsWith("/responses") ? { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } :
      { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  const service = open();
  const key = randomUUID();
  const input = { name: "Test", baseUrl: endpoint, models: ["shared"] };
  const save = body => service.route("PUT", "/v1/models/provider", { ...input, ...body });
  await assert.rejects(save({ apiKey: key, protocol: "deepseek" }), { status: 400 });
  await assert.rejects(service.route("POST", "/v1/models/discover", { baseUrl: endpoint, protocol: "other", apiKey: key }), { status: 400 });
  assert.equal(seen.length, 0);
  const { id } = (await save({ apiKey: key, protocol: "anthropic" })).body;
  const modelId = (await service.route("GET", "/v1/models/catalog")).body[1].id;
  await service.route("PUT", "/v1/models/selection", { id: modelId });
  for (const [protocol, path] of [["anthropic", "/v1/messages"], ["responses", "/responses"], ["chat", "/chat/completions"], ["anthropic", "/v1/messages"]]) {
    const anthropic = protocol === "anthropic";
    const headers = { bearer: anthropic ? undefined : `Bearer ${key}`, key: anthropic ? key : undefined, version: anthropic ? "2023-06-01" : undefined };
    const discovery = { path: anthropic ? "/v1/models" : "/models", ...headers };
    await service.route("POST", "/v1/models/discover", { id, baseUrl: endpoint, protocol });
    assert.deepEqual(seen.at(-1), discovery);
    await save({ id, protocol });
    const reopened = open();
    const catalog = (await reopened.route("GET", "/v1/models/catalog")).body;
    assert.equal(catalog[0].defaultId, modelId);
    assert.equal(catalog[1].id, modelId);
    assert.equal(catalog[1].protocol, protocol);
    assert.ok((await reopened.route("POST", "/v1/models/check", { id })).body.ok);
    assert.deepEqual(seen.at(-1), discovery);
    const reply = await reopened.complete({ ...editRequest, stream: false }, () => assert.fail("unexpected Hosted request"));
    assert.equal(reply.text, "ok");
    assert.deepEqual(seen.at(-1), { path, ...headers });
  }
  assert.equal(entries.size, 1);
});

test("discovery is endpoint bound; checks coalesce, expire, bypass cache and never call completions", async t => {
  const { open } = await fixture(t);
  const service = open();
  const requests = [];
  const url = await listen(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url !== "/v1/models") return res.writeHead(500).end();
    res.end(JSON.stringify({ data: [{ id: "chat" }, { id: "chat" }, { id: "reason" }] }));
  });
  const config = { name: "Test", baseUrl: `${url}/v1`, models: ["chat"] };
  const key = randomUUID();
  const { id } = (await service.route("PUT", "/v1/models/provider", { ...config, apiKey: key })).body;
  const check = force => service.route("POST", "/v1/models/check", { id, force });
  await assert.rejects(service.route("POST", "/v1/models/discover", { id, baseUrl: `${url}/other` }), { status: 400 });
  await assert.rejects(service.route("PUT", "/v1/models/provider", { ...config, id, baseUrl: `${url}/other` }), { status: 400 });
  assert.equal(requests.length, 0);
  assert.deepEqual((await service.route("POST", "/v1/models/discover", { id, baseUrl: config.baseUrl })).body, ["chat", "reason"]);
  const [first, second] = await Promise.all([check(false), check(false)]);
  assert.equal(first.body.ok, true);
  assert.deepEqual(first, second);
  await check(false);
  assert.equal(requests.length, 2);
  await check(true);
  assert.equal(requests.length, 3);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 300_001);
  await check(false);
  assert.equal(requests.length, 4);
  const changed = randomUUID();
  await service.route("PUT", "/v1/models/provider", { ...config, id, apiKey: changed });
  await check(false);
  assert.deepEqual(requests, [key, key, key, key, changed].map(value => ["GET", "/v1/models", `Bearer ${value}`]));
});

test("Shell routes save selection and proxy across restart while keys travel only on private IPC", async t => {
  const { root, sent, open } = await fixture(t);
  const key = randomUUID();
  const hosted = await open();
  assert.equal(await hosted.route("GET", "/v1/sessions"), undefined);
  assert.deepEqual((await hosted.route("GET", "/v1/models")).body.map(model => model.id), ["official"]);
  assert.deepEqual(await hosted.resolveGeneration(), { provider: { mode: "hosted" }, proxyUrl: undefined });
  await assert.rejects(hosted.route("PUT", "/v1/models/selection", { id: "custom" }), { status: 404 });
  assert.deepEqual((await hosted.route("PUT", "/v1/models", { ...custom, apiKey: key, protocol: "responses" })).body, {
    id: "custom", name: "Custom slides", provider: "openai", detail: baseUrl, custom: true,
  });
  const configured = (await hosted.route("PATCH", "/v1/settings", {
    proxy: { enabled: true, url: "socks5h://127.0.0.1:7890", extra: key },
    defaults: { imageQuality: "standard", extra: key }, extra: key,
  })).body;
  assert.equal(configured.defaultWorkspaceDir, join(root, "workspace"));
  assert.equal(configured.defaults.imageQuality, "standard");
  assert.equal(configured.llmProvider.model, "slides-model");
  assert.ok(configured.llmProvider.apiKey);
  assert.ok(!JSON.stringify(configured).includes(key));
  const saved = await readFile(join(root, "v2", "settings.json"), "utf8");
  assert.ok(!saved.includes(key));
  assert.ok(!saved.includes("apiKey"));
  assert.deepEqual(sent.map(entry => entry.method), ["get", "set"]);
  hosted.close();

  const reopened = open();
  assert.deepEqual(await reopened.resolveGeneration(), {
    provider: { mode: "byok", provider: "openai", protocol: "responses", model: "slides-model", baseUrl, apiKey: key },
    proxyUrl: "socks5h://127.0.0.1:7890",
  });
  await reopened.route("PUT", "/v1/models/selection", { id: "official" });
  assert.equal((await reopened.route("GET", "/v1/settings")).body.llmProvider, null);
  assert.equal((await reopened.resolveGeneration()).provider.mode, "hosted");
  assert.deepEqual((await reopened.route("GET", "/v1/models")).body.map(model => model.id), ["official", "custom"]);
  await reopened.route("PUT", "/v1/models/selection", { id: "custom" });
  assert.equal((await reopened.resolveGeneration()).provider.apiKey, key);
  await reopened.route("PATCH", "/v1/settings", { proxy: { enabled: false, url: "socks5h://127.0.0.1:7890" } });
  assert.equal((await reopened.resolveGeneration()).proxyUrl, undefined);
});

test("existing BYOK selection uses the endpoint's existing encrypted credential without a new key", async t => {
  const { root, entries, sent, open } = await fixture(t);
  const key = randomUUID();
  const id = createHash("sha256").update(`deepseek\n${baseUrl}`).digest("hex");
  entries.set(id, { revision: 3, value: key });
  await mkdir(join(root, "v2"));
  await writeFile(join(root, "v2", "settings.json"), JSON.stringify({
    llmProvider: { type: "deepseek", baseUrl: `${baseUrl}/`, model: "selected-model" },
  }));
  const service = open();
  const prefs = (await service.route("GET", "/v1/settings")).body;
  await service.route("PATCH", "/v1/settings", { llmProvider: { ...prefs.llmProvider, type: "custom", model: "updated-model" } });
  assert.deepEqual(await service.resolveGeneration(), {
    provider: { mode: "byok", provider: "deepseek", protocol: "deepseek", model: "updated-model", baseUrl, apiKey: key },
    proxyUrl: undefined,
  });
  assert.deepEqual(sent.map(entry => entry.method), ["get", "get"]);
  await assert.rejects(service.route("PUT", "/v1/models", { ...custom, id: "custom", baseUrl: "https://other.invalid",
    apiKey: prefs.llmProvider.apiKey }), { status: 400 });
  assert.equal((await service.resolveGeneration()).provider.baseUrl, baseUrl);
});

test("legacy preferences reuse their selection and migrate a fixture credential without rewriting the source", async t => {
  const { root, entries, open } = await fixture(t);
  const key = randomUUID();
  const legacyPath = join(root, "settings.json");
  const input = JSON.stringify({ llmProvider: { type: "anthropic", baseUrl, model: "legacy-model", apiKey: key },
    defaults: { documentType: "docx" }, proxy: { enabled: true, url: "http://localhost:7890" },
    supportReportToken: randomUUID() });
  await writeFile(legacyPath, input);
  const service = open();
  assert.equal((await service.route("GET", "/v1/settings")).body.defaults.documentType, "docx");
  assert.equal((await service.resolveProvider()).provider.apiKey, key);
  await assert.rejects(service.resolveGeneration(), { status: 422, message: /Anthropic selection/ });
  const v2 = await readFile(join(root, "v2", "settings.json"), "utf8");
  assert.ok(!v2.includes(key));
  assert.ok(!v2.includes("supportReportToken"));
  assert.equal(await readFile(legacyPath, "utf8"), input);
  await service.route("DELETE", "/v1/models/custom");
  assert.equal([...entries.values()][0].value, null);
  assert.equal((await open().resolveGeneration()).provider.mode, "hosted");
});

test("Hosted resolves the existing account on demand and only tests it with explicit injected probe support", async t => {
  const token = randomUUID();
  const calls = [];
  const { root, open } = await fixture(t, {
    async readHostedProvider(path) { calls.push(path); return { mode: "hosted", sessionToken: token }; },
  });
  const service = open();
  const path = join(root, "officecli", "config.json");
  assert.equal((await service.resolveGeneration({ configPath: path })).provider.sessionToken, token);
  assert.deepEqual(calls, [path]);
  assert.equal((await service.route("POST", "/v1/models/test", { target: "confirmed-paid-official" })).body.unavailable, true);
  await assert.rejects(service.route("POST", "/v1/models/test", { target: "unexpected" }), { status: 400 });
});

test("invalid endpoints and proxy patches fail before changing the selection or stored secret", async t => {
  const { entries, open } = await fixture(t);
  const service = open();
  const key = randomUUID();
  await assert.rejects(service.route("PUT", "/v1/models", { ...custom, apiKey: key, baseUrl: "file:///test" }), { status: 400 });
  await assert.rejects(service.route("PATCH", "/v1/settings", { llmProvider: { ...custom, apiKey: key },
    proxy: { enabled: true, url: "http://account:password@localhost:7890" } }), { status: 400 });
  assert.equal(entries.size, 0);
  assert.equal((await service.resolveGeneration()).provider.mode, "hosted");
});

test("malformed settings and Hosted login errors never include file contents", async t => {
  const marker = randomUUID();
  const { root, open } = await fixture(t, {
    async readHostedProvider() { throw new SyntaxError(marker); },
  });
  const service = open();
  await assert.rejects(service.resolveGeneration({ configPath: join(root, "hosted.json") }), {
    status: 503, message: "Unable to read the existing Hosted credential",
  });
  await writeFile(join(root, "v2", "settings.json"), `${marker} broken json`);
  await assert.rejects(open().resolveGeneration(), { status: 500, message: "Unable to read provider settings" });
});

test("settings refuse a redirected v2 directory", async t => {
  const { root, open } = await fixture(t);
  const destination = join(root, "other");
  await mkdir(destination);
  await symlink(destination, join(root, "v2"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(open().route("GET", "/v1/settings"), { status: 500 });
});

test("the authenticated HTTP surface never returns the credential resolved by the generation worker", async t => {
  const { open } = await fixture(t);
  const service = open();
  const token = createHash("sha256").update(randomUUID()).digest("hex");
  const key = randomUUID();
  const gateway = await startGateway({
    token, routes: [request => service.route(request.method, request.pathname, request.body)], readEvents: () => [],
  });
  t.after(() => gateway.close());
  const origin = `http://127.0.0.1:${gateway.port}`;
  const shell = "https://workspace.officedex.local";
  const put = {
    method: "PUT", headers: { Origin: shell, "Content-Type": "application/json" },
    body: JSON.stringify({ ...custom, apiKey: key }),
  };
  const unauthorized = await fetch(`${origin}/v1/models`, put);
  assert.equal(unauthorized.status, 401);
  const auth = { Origin: shell, Authorization: `Bearer ${token}` };
  const added = await fetch(`${origin}/v1/models`, { ...put, headers: { ...put.headers, ...auth } });
  assert.equal(added.status, 200);
  assert.equal(added.headers.get("access-control-allow-origin"), shell);
  assert.ok(!(await added.text()).includes(key));
  const settings = await fetch(`${origin}/v1/settings`, { headers: auth });
  assert.equal(settings.status, 200);
  assert.ok(!(await settings.text()).includes(key));
  assert.equal((await service.resolveGeneration()).provider.apiKey, key);
});

test("the selected endpoint, model, key and proxy reach the OfficeCLI environment builder", async t => {
  const { root, open } = await fixture(t);
  const service = open();
  const key = randomUUID();
  await service.route("PUT", "/v1/models", { ...custom, apiKey: key });
  const proxy = "http://127.0.0.1:7891";
  await service.route("PATCH", "/v1/settings", { proxy: { enabled: true, url: proxy } });
  const environment = async () => buildOfficeCliEnv({
    ...await service.resolveGeneration(),
    electronBinary: process.execPath, resourcesDir: root,
    parentEnv: { HTTP_PROXY: "http://127.0.0.1:7899", no_proxy: "*", OFFICE_CLI_LLM_API_KEY: randomUUID() },
  });
  const enabled = await environment();
  assert.equal(enabled.OFFICE_CLI_RUNTIME_MODE, "custom");
  assert.equal(enabled.OFFICE_CLI_LLM_PROVIDER, "openai");
  assert.equal(enabled.OFFICE_CLI_LLM_MODEL, custom.modelId);
  assert.equal(enabled.OFFICE_CLI_LLM_BASE_URL, baseUrl);
  assert.equal(enabled.OFFICE_CLI_LLM_API_KEY, key);
  const variables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  for (const name of variables) assert.equal(enabled[name], proxy);
  await service.route("PATCH", "/v1/settings", { proxy: { enabled: false, url: proxy } });
  const disabled = await environment();
  for (const name of [...variables, "no_proxy"]) assert.equal(disabled[name], undefined);

  // Providers added via PUT /v1/models/provider have type "custom"; OfficeCLI still requires "openai".
  const addedKey = randomUUID();
  const created = await service.route("PUT", "/v1/models/provider", {
    name: "my-ai-2", protocol: "chat", baseUrl: "https://custom.example.invalid/v1",
    apiKey: addedKey, models: ["custom-model-1", "custom-model-2"],
  });
  const catalog = await service.route("GET", "/v1/models/catalog");
  const picked = catalog.body.find(m => m.providerId === created.body.id && m.name === "custom-model-2");
  const customEnv = buildOfficeCliEnv({
    ...await service.resolveGeneration({ modelId: picked.id }),
    electronBinary: process.execPath, resourcesDir: root, parentEnv: {},
  });
  assert.equal(customEnv.OFFICE_CLI_RUNTIME_MODE, "custom");
  assert.equal(customEnv.OFFICE_CLI_LLM_PROVIDER, "openai");
  assert.equal(customEnv.OFFICE_CLI_LLM_BASE_URL, "https://custom.example.invalid/v1");
  assert.equal(customEnv.OFFICE_CLI_LLM_MODEL, "custom-model-2");
  assert.equal(customEnv.OFFICE_CLI_LLM_API_KEY, addedKey);
});

test("chat and edits stream through the selected native provider and re-read its credential for each request", async t => {
  const { entries, open } = await fixture(t);
  const service = open();
  const received = [];
  const endpoint = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (request.url.endsWith("/responses")) {
      response.write(event("response.output_text.delta", { item_id: "result", output_index: 0, content_index: 0, delta: "Responses" }));
      response.end(event("response.completed", { response: { status: "completed" } }));
    } else if (request.url.endsWith("/messages")) {
      response.write(event("message_start", { message: { content: [] } }) +
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Anthropic" } }));
      response.end(event("content_block_stop", { index: 0 }) +
        event("content_block_start", { index: 1, content_block: { type: "tool_use", id: "edit-tool", name: "read", input: {} } }) +
        event("content_block_stop", { index: 1 }) +
        event("message_delta", { delta: { stop_reason: "tool_use" } }) + event("message_stop"));
    } else {
      const text = request.url.startsWith("/deepseek/") ? "DeepSeek" : "Chat";
      response.write(chat(text));
      response.end(chat("", "stop") + "data: [DONE]\n\n");
    }
  });
  const noHosted = () => assert.fail("BYOK must not dispatch to Hosted");
  const cases = [
    ["openai", "chat", "/openai/chat/completions", "Chat"],
    ["custom", "responses", "/custom/responses", "Responses"],
    ["anthropic", "anthropic", "/anthropic/messages", "Anthropic"],
    ["deepseek", "deepseek", "/deepseek/chat/completions", "DeepSeek"],
  ];
  for (const [provider, protocol, path, text] of cases) {
    const key = randomUUID();
    const modelId = `${provider}-fixture-model`;
    await service.route("PUT", "/v1/models", {
      ...custom, provider, protocol, modelId, baseUrl: `${endpoint}/${provider}`, apiKey: key,
    });
    if (provider === "anthropic") await assert.rejects(service.resolveGeneration(), { status: 422, message: /Anthropic selection/ });
    const deltas = [];
    const result = await service.complete({ ...editRequest, onDelta: delta => deltas.push(delta) }, noHosted);
    assert.equal(result.text, text);
    assert.deepEqual(deltas, [{ text }]);
    const observed = received.at(-1);
    assert.equal(observed.path, path);
    assert.equal(observed.body.model, modelId);
    assert.equal(observed.body.stream, true);
    if (provider === "anthropic") {
      assert.equal(observed.headers["x-api-key"], key);
      assert.equal(observed.headers.authorization, undefined);
      assert.equal(observed.headers["anthropic-version"], "2023-06-01");
      assert.equal(observed.body.tools[0].name, "read");
      assert.deepEqual(result.calls, [{ callId: "edit-tool", name: "read", args: {} }]);
    } else {
      assert.equal(observed.headers.authorization, `Bearer ${key}`);
    }
  }

  const rotatedKey = randomUUID();
  const selectedId = createHash("sha256").update(`deepseek\n${endpoint}/deepseek`).digest("hex");
  entries.set(selectedId, { revision: 2, value: rotatedKey });
  await service.complete(editRequest, noHosted);
  assert.equal(received.at(-1).headers.authorization, `Bearer ${rotatedKey}`);
  entries.set(selectedId, { revision: 3, value: null });
  await assert.rejects(service.complete(editRequest, noHosted), /credential_unavailable/);
  assert.equal(received.length, 5);

  await service.route("PUT", "/v1/models/selection", { id: "official" });
  const hosted = await service.complete(editRequest, request => {
    assert.equal(request, editRequest);
    return { text: "Hosted" };
  });
  assert.equal(hosted.text, "Hosted");
  assert.equal(received.length, 5);
});

test("explicit proxies stop both transports before credential lookup or dispatch", async t => {
  const { open, root, sent } = await fixture(t);
  const service = open();
  let requests = 0;
  const endpoint = await listen(t, (_request, response) => {
    requests++;
    response.writeHead(500).end();
  });
  const noHosted = () => assert.fail("Hosted must not dispatch with an unsupported proxy");
  await service.route("PUT", "/v1/models", { ...custom, provider: "anthropic", baseUrl: endpoint, apiKey: randomUUID() });
  const requestsBeforeProxy = sent.length;
  for (const scheme of ["http", "https", "socks5", "socks5h"]) {
    await service.route("PATCH", "/v1/settings", { proxy: { enabled: true, url: `${scheme}://127.0.0.1:7890` } });
    await assert.rejects(service.complete(editRequest, noHosted), { status: 422, message: /unsupported for anthropic/ });
  }
  assert.equal(sent.length, requestsBeforeProxy);
  await service.route("PUT", "/v1/models/selection", { id: "official" });
  await assert.rejects(service.complete(editRequest, noHosted), { status: 422, message: /unsupported for Hosted/ });

  // An enabled legacy proxy with an invalid URL still requires a proxy.
  await rm(join(root, "v2", "settings.json"));
  await writeFile(join(root, "settings.json"), JSON.stringify({ proxy: { enabled: true, url: "invalid" } }));
  await assert.rejects(open().complete(editRequest, noHosted), { status: 422, message: /unsupported for Hosted/ });
  assert.equal(requests, 0);
});

test("the normal Host session uses Anthropic to review an open document without OfficeCLI", { timeout: 10_000 }, async t => {
  const { root, channel } = await fixture(t);
  const token = createHash("sha256").update(randomUUID()).digest("hex");
  const apiKey = randomUUID();
  const seen = [];
  const endpoint = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ url: request.url, key: request.headers["x-api-key"], body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      content: [{ type: "text", text: "Native review complete." }], stop_reason: "end_turn",
    }));
  });
  const child = fork(new URL("../main.mjs", import.meta.url), [], {
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, OFFICEDEX_DEV_OFFICECLI_BINARY: join(root, "absent-officecli"),
      OFFICEDEX_DEV_OFFICECLI_HOME: join(root, "officecli") },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  channel.on("message", reply => { if (child.connected) child.send(reply); });
  child.on("message", message => { if (message.type === "host:credential") channel.send(message, () => {}); });
  const ready = Promise.race([once(child, "message"), exited.then(() => { throw new Error("Host exited during bootstrap"); })]);
  const userData = join(root, "profile");
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData });
  const [{ type, port }] = await ready;
  assert.equal(type, "host:ready");
  const request = (path, method = "GET", body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  const selected = await request("/v1/models", "PUT", { ...custom, provider: "anthropic", baseUrl: endpoint, apiKey });
  assert.equal(selected.status, 200);
  const created = await request("/v1/files", "POST", { type: "doc", folderId: "folder:default" });
  assert.equal(created.status, 201);
  const file = await created.json();
  const session = await request("/v1/sessions", "POST", { title: "Review", folderId: file.folderId, documentType: "docx" });
  assert.equal(session.status, 201);
  const { id } = await session.json();
  const turn = await request(`/v1/sessions/${id}/turns`, "POST", {
    messageId: "review", text: "Review the document read-only.", mentions: [file.id],
  });
  assert.equal(turn.status, 202);
  let task;
  for (let i = 0; i < 50; i++) {
    task = await (await request(`/v1/sessions/${id}/projection`)).json();
    if (task.outcome) break;
    await delay(20);
  }
  assert.equal(task?.outcome, "completed", task?.error);
  assert.equal(seen.length, 1);
  const actual = seen[0];
  assert.equal(actual.url, "/v1/messages");
  assert.equal(actual.key, apiKey);
  assert.equal(actual.body.model, custom.modelId);
  assert.ok(actual.body.tools.some(tool => tool.name === "word_readSelection"));
  assert.ok(task.messages.some(message => message.text === "Native review complete."));
  child.disconnect();
  assert.deepEqual(await exited, [0, null]);
});
