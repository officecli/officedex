import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpClient } from "@officedex/harness-tools/mcp-client";

const inputSchema = { type: "object", properties: { value: { type: "string" } } };
const tool = name => ({ name, description: `${name} fixture`, inputSchema });
function estimated(name) {
  const item = tool(name);
  return { ...item, estimatedTokens: Math.ceil(Buffer.byteLength(JSON.stringify(item)) / 4) };
}
const result = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const payload = reply => JSON.parse(reply.content[0].text);
const rpc = (id, value) => ({ jsonrpc: "2.0", id, result: value });
const initialize = protocolVersion => ({
  protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
});

const fixture = `
import { createInterface } from "node:readline";
const rpc = ${rpc};
const result = ${result};
const initialize = ${initialize};
const tool = name => ({ name, description: name + " fixture", inputSchema: ${JSON.stringify(inputSchema)}, title: "Skipped" });
const mode = process.argv[1];
if (mode === "fail") { console.error("bad configuration", process.env.MCP_VALUE); process.exit(1); }
const input = createInterface({ input: process.stdin });
let cancelled = 0;
let pages = 0;
for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/cancelled") { cancelled++; continue; }
  if (id === undefined) continue;
  let output;
  if (method === "initialize") output = initialize(params.protocolVersion);
  if (method === "tools/list") {
    pages++;
    const cursor = params.cursor;
    if (mode === "repeat") output = { tools: [], nextCursor: "same" };
    else if (mode === "endless") output = { tools: [], nextCursor: String(pages) };
    else if (mode === "many") output = { tools: Array.from({ length: 257 }, (_, index) => tool(String(index))) };
    else if (mode === "large-list") output = {
      tools: [{ ...tool("tool-" + pages), description: "x".repeat(600000) }], nextCursor: String(pages),
    };
    else output = cursor === undefined ? { tools: [tool("echo")], nextCursor: "second" } : { tools: [tool("state")] };
  }
  if (method === "tools/call") {
    if (params.name === "hang") continue;
    if (params.name === "disconnect") process.exit(7);
    if (params.name === "overflow") {
      process.stdout.write("x".repeat(1100000));
      continue;
    }
    if (params.name === "remoteError") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "private fixture details" } }));
      continue;
    }
    output = params.name === "state" ? result({ cancelled, pages, pid: process.pid,
      env: process.env.MCP_PRIVATE_FIXTURE, arg: mode, value: process.env.MCP_VALUE, cwd: process.cwd() }) :
      params.name === "toolError" ? { ...result("tool failure"), isError: true } : result(params.arguments);
  }
  console.log(JSON.stringify(rpc(id, output)));
}
`;

function stdio(t, mode = "normal", options = {}) {
  const client = createMcpClient({ id: "local", name: "Local fixture", transport: "stdio",
    command: process.execPath, args: ["--input-type=module", "--eval", fixture, "--", mode], ...options });
  t.after(() => client.close());
  return client;
}

async function listen(t, route) {
  const server = createServer(async (req, res) => {
    try {
      let message;
      if (req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        message = JSON.parse(Buffer.concat(chunks));
      }
      await route(req, res, message);
    } catch {
      res.destroy();
    }
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return server.address().port;
}

async function http(t, route, resolveHeaders) {
  const port = await listen(t, route);
  const client = createMcpClient({ id: "http", name: "HTTP fixture", transport: "http",
    url: `http://127.0.0.1:${port}/mcp`, resolveHeaders });
  t.after(() => client.close());
  return client;
}

function json(res, id, value) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(rpc(id, value)));
}

function latch() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("runtime metrics, cwd, environment priority and redacted stderr", async t => {
  process.env.MCP_VALUE = "parent";
  process.env.MCP_PRIVATE_FIXTURE = "passed";
  t.after(() => { delete process.env.MCP_VALUE; delete process.env.MCP_PRIVATE_FIXTURE; });
  const options = { cwd: "~", envPassthrough: ["MCP_VALUE", "MCP_PRIVATE_FIXTURE"], env: { MCP_VALUE: "override" } };
  const client = stdio(t, "normal", options);
  const state = payload(await client.callTool("state"));
  assert.equal(state.value, "override");
  assert.equal(state.env, "passed");
  assert.equal(state.cwd, (await import("node:os")).homedir());
  assert.equal(state.pid, client.pid());
  assert.ok(client.isConnected() && client.startupMs() >= 0);
  await client.close();
  assert.equal(client.isConnected(), false);
  await assert.rejects(stdio(t, "fail", options).listTools(), e => /bad configuration/.test(e.message) && !/override/.test(e.message));
  assert.throws(() => stdio(t, "normal", { cwd: "\n" }));
  assert.throws(() => stdio(t, "normal", { envPassthrough: ["BAD KEY"] }));
});

test("async headers and authentication challenge", async t => {
  const client = await http(t, (req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture");
    res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
  }, async () => ({ Authorization: "Bearer fixture" }));
  await assert.rejects(client.listTools(), { code: "MCP_AUTH_REQUIRED", wwwAuthenticate: "Bearer" });
});

test("stdio lists paginated schemas and passes literal arguments with a minimal environment", async t => {
  process.env.MCP_PRIVATE_FIXTURE = "fixture-value";
  t.after(() => { delete process.env.MCP_PRIVATE_FIXTURE; });
  const client = stdio(t, "$HOME; $(echo expanded)");
  assert.deepEqual(await client.listTools(), [estimated("echo"), estimated("state")]);
  assert.deepEqual(payload(await client.callTool("echo", { value: "hello", nested: [1, null, false] })),
    { value: "hello", nested: [1, null, false] });
  const state = payload(await client.callTool("state", {}));
  assert.equal(state.arg, "$HOME; $(echo expanded)");
  assert.equal(state.env, undefined);
  assert.equal(state.pages, 2);
  assert.equal((await client.callTool("toolError", {})).isError, true);
  await assert.rejects(client.callTool("remoteError", {}), { message: "MCP server rejected the request (-32602)." });
  assert.equal(payload(await client.callTool("state")).pid, state.pid);
  await Promise.all([client.close(), client.close()]);
  assert.throws(() => process.kill(state.pid, 0), { code: "ESRCH" });
  await assert.rejects(client.listTools(), /closed/);
});

test("stdio cancellation preserves peers and a disconnected server reconnects only on the next request", async t => {
  const client = stdio(t);
  const other = stdio(t);
  const first = payload(await client.callTool("state"));
  const otherState = payload(await other.callTool("state"));
  const controller = new AbortController();
  const reason = new Error("private fixture abort reason");
  const cancelled = assert.rejects(client.callTool("hang", {}, { signal: controller.signal }), error => error === reason);
  assert.equal(payload(await client.callTool("state")).pid, first.pid);
  controller.abort(reason);
  await cancelled;
  assert.equal(payload(await client.callTool("state")).cancelled, 1);
  await assert.rejects(client.callTool("disconnect"), /disconnected/);
  assert.equal(payload(await other.callTool("state")).pid, otherState.pid);
  assert.notEqual(payload(await client.callTool("state")).pid, first.pid);
  await assert.rejects(client.callTool("overflow"), /size limit/);
  assert.deepEqual(await client.listTools(), [estimated("echo"), estimated("state")]);
});

test("tool discovery rejects repeated cursors and caps pages, tools and accumulated bytes", async t => {
  for (const [mode, message, pages] of [
    ["repeat", /repeated/, 2],
    ["endless", /pagination limit/, 16],
    ["many", /size limit/, 1],
    ["large-list", /size limit/, 2],
  ]) {
    const client = stdio(t, mode);
    await assert.rejects(client.listTools(), message);
    assert.equal(payload(await client.callTool("state")).pages, pages);
    await client.close();
  }
});

test("configuration, pre-abort and invalid or oversized arguments reject before any spawn", async t => {
  const config = { id: "local", name: "Local fixture", transport: "stdio", command: "/missing/mcp" };
  assert.throws(() => createMcpClient({ ...config, args: ["\0"] }), /stdio/);
  for (const url of ["file:///fixture", "https://user:password@localhost/mcp", "https://localhost/mcp#fragment"]) {
    assert.throws(() => createMcpClient({ ...config, transport: "http", url }), /HTTP URL/);
  }
  const client = createMcpClient(config);
  t.after(() => client.close());
  const cyclic = {};
  cyclic.self = cyclic;
  await assert.rejects(client.callTool("echo", cyclic), /cyclic/);
  await assert.rejects(client.callTool("echo", { value: "界".repeat(30_000) }), /size limit/);
  await assert.rejects(client.callTool("echo", { value: Infinity }), /JSON values/);
  await assert.rejects(client.callTool("echo", []), /JSON object/);
  await assert.rejects(client.callTool("bad name", {}), /tool name/);
  const sentinel = new Error("stopped");
  await assert.rejects(client.listTools({ signal: AbortSignal.abort(sentinel) }), error => error === sentinel);
  await assert.rejects(client.listTools(), /initialization failed/);
});

test("Streamable HTTP supports SSE results, session expiration and bounded responses without call replay", async t => {
  let session = 0;
  let mutations = 0;
  let deleted = 0;
  const client = await http(t, (req, res, message) => {
    if (req.method === "GET") return res.writeHead(405).end();
    if (req.method === "DELETE") {
      deleted++;
      return res.writeHead(204).end();
    }
    const { id, method, params } = message;
    assert.match(req.headers.accept, /text\/event-stream/);
    if (method === "initialize") {
      res.setHeader("Mcp-Session-Id", `s-${++session}`);
      return json(res, id, initialize(params.protocolVersion));
    }
    assert.equal(req.headers["mcp-session-id"], `s-${session}`);
    if (method === "notifications/initialized") return res.writeHead(202).end();
    if (method === "tools/list") return json(res, id, { tools: [tool("echo")] });
    if (params.name === "mutate") {
      mutations++;
      return res.writeHead(404).end("expired");
    }
    if (params.name === "overflow") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      return res.end(`data: ${"x".repeat(1100000)}\n\n`);
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(rpc(id, result(params.arguments)))}\n\n`);
  });
  assert.deepEqual(await client.listTools(), [estimated("echo")]);
  assert.deepEqual(payload(await client.callTool("echo", { value: "via SSE" })), { value: "via SSE" });
  await assert.rejects(client.callTool("mutate"), /disconnected/);
  assert.equal(mutations, 1);
  assert.equal(session, 1);
  assert.deepEqual(await client.listTools(), [estimated("echo")]);
  assert.equal(session, 2);
  await assert.rejects(client.callTool("overflow"), /size limit/);
  assert.deepEqual(await client.listTools(), [estimated("echo")]);
  assert.equal(session, 3);
  await client.close();
  assert.equal(deleted, 1);
});

test("HTTP checks each SDK destination against the configured origin", async t => {
  let offOriginRequests = 0;
  const otherPort = await listen(t, (_req, res, message) => {
    offOriginRequests++;
    json(res, message.id, result("wrong server"));
  });
  const send = StreamableHTTPClientTransport.prototype.send;
  t.mock.method(StreamableHTTPClientTransport.prototype, "send", function (message, options) {
    // Simulate an SDK choosing another destination before the request reaches fetch.
    if (message.method === "initialize") this._url.pathname = "/same-origin";
    if (message.method === "tools/call") this._url.port = String(otherPort);
    return send.call(this, message, options);
  });
  const client = await http(t, (req, res, message) => {
    assert.equal(req.url, "/same-origin");
    if (req.method === "GET") return res.writeHead(405).end();
    if (message.method === "initialize") return json(res, message.id, initialize(message.params.protocolVersion));
    if (message.method === "notifications/initialized") return res.writeHead(202).end();
    json(res, message.id, { tools: [tool("echo")] });
  });
  assert.deepEqual(await client.listTools(), [estimated("echo")]);
  await assert.rejects(client.callTool("echo"), /configured server origin/);
  assert.equal(offOriginRequests, 0);
});

test("HTTP rejects redirects even to another path on the configured origin", async t => {
  const paths = [];
  const client = await http(t, (req, res, message) => {
    paths.push(req.url);
    if (req.url === "/mcp") return res.writeHead(307, { Location: "/redirected" }).end();
    if (req.method === "GET") return res.writeHead(405).end();
    if (message.method === "initialize") return json(res, message.id, initialize(message.params.protocolVersion));
    if (message.method === "notifications/initialized") return res.writeHead(202).end();
    json(res, message.id, { tools: [] });
  });
  await assert.rejects(client.listTools(), /MCP transport failed/);
  assert.deepEqual(paths, ["/mcp"]);
});

test("HTTP cancellation closes only its own POST stream and sends a generic cancel notification", { timeout: 5000 }, async t => {
  const started = latch();
  const dropped = latch();
  const notified = latch();
  const client = await http(t, (req, res, { id, method, params } = {}) => {
    if (req.method === "GET") return res.writeHead(405).end();
    if (method === "initialize") return json(res, id, initialize(params.protocolVersion));
    if (method === "notifications/initialized") return res.writeHead(202).end();
    if (method === "notifications/cancelled") {
      notified.resolve(params);
      return res.writeHead(202).end();
    }
    if (params.name === "hang") {
      res.on("close", dropped.resolve);
      started.resolve(id);
      return;
    }
    json(res, id, result("still connected"));
  });
  const controller = new AbortController();
  const reason = new Error("local cancellation details");
  const cancelled = assert.rejects(client.callTool("hang", {}, { signal: controller.signal }), error => error === reason);
  const id = await started.promise;
  controller.abort(reason);
  await cancelled;
  await dropped.promise;
  const params = await notified.promise;
  assert.equal(params.requestId, id);
  assert.match(params.reason, /MCP request cancelled/);
  assert.doesNotMatch(params.reason, /local cancellation details/);
  assert.equal(payload(await client.callTool("echo")), "still connected");
});

test("an aborted initialization is torn down when its last caller leaves", { timeout: 5000 }, async t => {
  const started = latch();
  const dropped = latch();
  let initializations = 0;
  const client = await http(t, (req, res, message) => {
    if (req.method === "GET") return res.writeHead(405).end();
    if (message.method === "initialize") {
      if (++initializations === 1) {
        res.on("close", dropped.resolve);
        started.resolve();
        return;
      }
      return json(res, message.id, initialize(message.params.protocolVersion));
    }
    if (message.method === "notifications/initialized") return res.writeHead(202).end();
    json(res, message.id, { tools: [tool("echo")] });
  });
  const controller = new AbortController();
  const aborted = assert.rejects(client.listTools({ signal: controller.signal }), { name: "AbortError" });
  await started.promise;
  controller.abort();
  await aborted;
  await dropped.promise;
  assert.deepEqual(await client.listTools(), [estimated("echo")]);
  assert.equal(initializations, 2);
});

test("a hanging tool times out and a new stdio connection can be used", { timeout: 22_000 }, async t => {
  const client = stdio(t);
  const first = payload(await client.callTool("state"));
  await assert.rejects(client.callTool("hang"), { name: "TimeoutError" });
  assert.notEqual(payload(await client.callTool("state")).pid, first.pid);
});
