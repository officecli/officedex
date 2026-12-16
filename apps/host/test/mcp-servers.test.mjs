import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGateway } from "../src/gateway.mjs";
import { createMcpServers } from "../src/mcp-servers.mjs";
import { createLibrary } from "../src/library.mjs";

const collection = "/v1/mcp/servers";
const stdio = { name: "Local tool", enabled: true, transport: "stdio", command: "python3", args: ["-u", "tools.py"] };
const http = { name: "Remote tool", enabled: true, transport: "http", url: "https://example.invalid/mcp" };

const obsidianId = "builtin-obsidian";
async function fixture(t, createClient = () => ({ close() {}, listTools: async () => [] })) {
  const userData = await mkdtemp(join(tmpdir(), "officedex-mcp-registry-"));
  const instances = new Set();
  t.after(async () => {
    await Promise.all([...instances].map(instance => instance.close()));
    await rm(userData, { recursive: true, force: true });
  });
  const vault = new Map();
  function open(options = {}) {
    const registry = createMcpServers(userData, { createClient, vault, ...options });
    instances.add(registry);
    return {
      registry,
      get: () => registry.route({ method: "GET", pathname: collection }),
      post: (suffix, body) => registry.route({ method: "POST", pathname: `${collection}/${suffix}`, body }),
      put: (id, body) => registry.route({ method: "PUT", pathname: `${collection}/${id}`, body }),
      remove: id => registry.route({ method: "DELETE", pathname: `${collection}/${id}` }),
    };
  }
  const directory = join(userData, "v2");
  return { open, directory, vault, userData, file: join(directory, "mcp-servers.json") };
}

test("v1 migration, legacy Drive cleanup, Obsidian vaults, encrypted updates, and import", async t => {
  const store = await fixture(t);
  const vaultDir = join(store.userData, "MyVault");
  await mkdir(vaultDir, { recursive: true });
  await mkdir(store.directory);
  await writeFile(store.file, JSON.stringify({
    version: 1,
    servers: [
      { config: { id: "builtin-google-drive", name: "Google Drive", enabled: true, transport: "builtin", builtIn: true, builtinKind: "google-drive" }, revision: crypto.randomUUID() },
      { config: { id: "local", ...stdio }, revision: crypto.randomUUID() },
    ],
  }));
  const { registry, put, get, remove, post } = store.open({ openExternal() {} });
  await registry.startBackground();
  const initialList = (await get()).body.servers;
  assert.equal(initialList[0].config.id, obsidianId);
  assert.equal(initialList[0].status, "needs_setup");
  assert.equal(initialList[1].config.approvalPolicy, "follow");
  await assert.rejects(remove(obsidianId), { status: 403 });
  const builtin = initialList[0].config;
  await put(obsidianId, { ...builtin, vaults: [{ name: "MyVault", path: vaultDir }] });
  const connected = (await post(`${obsidianId}/reconnect`)).body;
  assert.equal(connected.status, "ready");
  assert.equal(connected.toolCount, 6);
  const candidates = await registry.route({ method: "GET", pathname: "/v1/mcp/obsidian/vaults" });
  assert.equal(candidates.status, 200);
  assert.ok(Array.isArray(candidates.body.candidates));
  await put(obsidianId, { ...builtin, enabled: false, approvalPolicy: "ask", vaults: [] });
  assert.equal((await get()).body.servers[0].status, "disabled");
  const result = await registry.route({ method: "POST", pathname: "/v1/mcp/import", body: { mcpServers: {
    imported: { command: "node", env: { TOKEN: "private-value" } }, local: stdio, invalid: { command: "bad command" },
  } } });
  assert.deepEqual(result.body.imported, ["imported"]);
  assert.equal(result.body.skipped.length, 2);
  await put("web", { ...http, authMode: "headers", headerUpdates: { Authorization: "private-header" } });
  await put("imported", { ...stdio, enabled: false });
  assert.equal(store.vault.get("mcp:env:imported:TOKEN"), "private-value");
  const disk = await readFile(store.file, "utf8");
  assert.equal(JSON.parse(disk).version, 2);
  assert.doesNotMatch(disk + JSON.stringify(await get()), /private-value|private-header|builtin-google-drive/);
  await remove("web");
  await remove("imported");
  assert.equal(store.vault.size, 0);
});

test("failed discovery can reconnect and inspect tools", async t => {
  let fail = true;
  const { open, directory } = await fixture(t, () => ({ close() {}, async listTools() {
    if (fail) throw new Error("MCP server disconnected. fixture");
    return [{ name: "echo", inputSchema: {}, estimatedTokens: 12 }];
  } }));
  const { put, get, registry, post } = open();
  await put("local", stdio);
  assert.equal((await post("local/reconnect")).body.status, "failed");
  assert.match((await get()).body.servers[1].lastError, /fixture/);
  fail = false;
  assert.equal((await post("local/reconnect")).body.status, "ready");
  assert.equal((await registry.route({ method: "GET", pathname: `${collection}/local/tools` })).body.tools[0].name, "echo");
  assert.match(registry.promptContext(), /echo/);
  const cache = join(directory, "mcp-schemas", "local.json");
  assert.equal(JSON.parse(await readFile(cache)).tools[0].name, "echo");
  await put("local", { ...stdio, enabled: false });
  await assert.rejects(readFile(cache), { code: "ENOENT" });
});

test("Drive bridge confines exports and reads to project assets", async t => {
  const { userData } = await fixture(t);
  const library = createLibrary(userData);
  t.after(() => library.close());
  const bridge = library.workspaceBridge;
  const buffer = Buffer.from("bytes");
  assert.throws(() => bridge.saveExportedFile({ fileName: "../outside.docx", buffer }));
  for (const fileName of ["test.docx", "test.pdf"]) {
    const { fileId } = bridge.saveExportedFile({ fileName, buffer });
    assert.deepEqual(bridge.readWorkspaceFile(fileId).buffer, buffer);
    assert.throws(() => bridge.readWorkspaceFile(fileId, "other"));
  }
});

test("configuration routes preserve config and revisions across restart", async t => {
  const store = await fixture(t);
  const first = store.open();
  assert.equal((await first.get()).body.servers[0].status, "needs_setup");
  assert.equal(await first.registry.route({ method: "GET", pathname: "/v1/settings" }), undefined);
  await assert.rejects(first.registry.route({ method: "POST", pathname: collection }), { status: 405 });
  await assert.rejects(first.remove("absent"), { status: 404 });

  const local = { ...stdio, id: "python_1", command: join(store.directory, "My Python"), args: ["-u", "tool script.py", ""] };
  Object.assign(local, { approvalPolicy: "follow", envKeys: [], envPassthrough: [] });
  assert.deepEqual((await first.put(local.id, local)).body.config, local);
  const web = { ...http, id: "web-2", enabled: false, url: "https://example.invalid/mcp" };
  Object.assign(web, { approvalPolicy: "follow", authMode: "none", headerKeys: [] });
  assert.deepEqual((await first.put(web.id, web)).body.config, web);
  const revision = first.registry.revision(local.id);
  assert.equal(typeof revision, "string");
  assert.equal(first.registry.client(web.id), undefined);
  assert.equal(first.registry.client("absent"), undefined);
  const snapshot = (await first.get()).body.servers.slice(1).map(item => item.config);
  assert.deepEqual(snapshot, [local, web]);
  assert.throws(() => snapshot[0].args.push("unexpected"), TypeError);
  snapshot.pop();
  assert.deepEqual(first.registry.configured().slice(1), [local, web]);
  await first.registry.close();

  const reopened = store.open();
  assert.deepEqual((await reopened.get()).body.servers.slice(1).map(item => item.config), [local, web]);
  assert.equal(reopened.registry.revision(local.id), revision);
  assert.equal(reopened.registry.revision("absent"), undefined);
  if (process.platform !== "win32") assert.equal((await stat(store.file)).mode & 0o777, 0o600);
});

test("revisions also bind the settings loaded from disk", async t => {
  const store = await fixture(t);
  const first = store.open();
  await first.put("local", stdio);
  const revision = first.registry.revision("local");
  await first.registry.close();
  const saved = JSON.parse(await readFile(store.file, "utf8"));
  saved.servers[1].config.name = "Edited while the Host was closed";
  await writeFile(store.file, JSON.stringify(saved));
  const reopened = store.open();
  assert.equal(reopened.registry.configured()[1].name, saved.servers[1].config.name);
  assert.notEqual(reopened.registry.revision("local"), revision);
});

test("the authenticated Host gateway serves the registry and protects Obsidian", async t => {
  const { open } = await fixture(t);
  const { registry } = open();
  const token = "a".repeat(64);
  const gateway = await startGateway({ token, routes: [registry.route], readEvents: () => [] });
  t.after(() => gateway.close());
  const url = `http://127.0.0.1:${gateway.port}${collection}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  assert.equal((await fetch(url)).status, 401);
  const saved = await fetch(`${url}/local`, { method: "PUT", headers, body: JSON.stringify(stdio) });
  assert.equal(saved.status, 200);
  const config = { id: "local", ...stdio, approvalPolicy: "follow", envKeys: [], envPassthrough: [] };
  assert.deepEqual((await saved.json()).config, config);
  assert.deepEqual((await (await fetch(url, { headers })).json()).servers[1].config, config);
  assert.equal((await fetch(`${url}/${obsidianId}`, { method: "DELETE", headers })).status, 403);
  assert.equal((await fetch(`${url}/local`, { method: "DELETE", headers })).status, 204);
});

test("each saved change invalidates its revision and disposes only its cached client", async t => {
  const constructions = [];
  const closed = [];
  const store = await fixture(t, config => {
    const instance = { config, listTools: async () => [], close: () => { closed.push(instance); } };
    constructions.push(instance);
    return instance;
  });
  const { registry, put, get, remove } = store.open();
  await put("local", stdio);
  await put("other", http);
  await get();
  assert.equal(constructions.length, 2);
  const firstRevision = registry.revision("local");
  const first = registry.client("local");
  const other = registry.client("other");
  assert.equal(registry.client("local"), first);
  assert.equal(constructions.length, 2);

  await put("local", { ...stdio, name: "Updated tool" });
  const secondRevision = registry.revision("local");
  assert.notEqual(secondRevision, firstRevision);
  assert.deepEqual(closed, [first]);
  assert.equal(registry.client("other"), other);
  const second = registry.client("local");
  assert.notEqual(second, first);
  assert.equal(second.config.name, "Updated tool");

  await put("local", { ...stdio, enabled: false });
  const disabledRevision = registry.revision("local");
  assert.notEqual(disabledRevision, secondRevision);
  assert.deepEqual(closed, [first, second]);
  assert.equal(registry.client("local"), undefined);
  assert.deepEqual(await remove("local"), { status: 204 });
  assert.equal(registry.revision("local"), undefined);
  await put("local", stdio);
  assert.ok(![firstRevision, secondRevision, disabledRevision].includes(registry.revision("local")));
  const reopened = registry.client("local");
  assert.equal(constructions.length, 4);
  await registry.close();
  await registry.close();
  assert.deepEqual(closed, [first, second, other, reopened]);
  assert.equal(registry.client("local"), undefined);
  await assert.rejects(get(), { status: 503 });
});

test("shutdown waits for earlier asynchronous disposals and isolates a broken client", async t => {
  const disposal = Promise.withResolvers();
  let closeCalls = 0;
  const { open } = await fixture(t, config => ({
    async listTools() { return []; },
    close() {
      closeCalls++;
      return config.id === "working" ? disposal.promise : Promise.reject(new Error("Connection already failed"));
    },
  }));
  const { registry, put, remove } = open();
  await put("working", stdio);
  await put("broken", http);
  registry.client("working");
  registry.client("broken");
  await remove("working");
  assert.equal(closeCalls, 1);
  let settled = false;
  const closed = registry.close();
  void closed.then(() => { settled = true; });
  assert.equal(closeCalls, 2);
  assert.equal(registry.close(), closed);
  await Promise.resolve();
  assert.equal(settled, false);
  disposal.resolve();
  await closed;
  assert.equal(settled, true);
});

test("malformed and credential-bearing configurations are rejected before saving", async t => {
  const { open, directory } = await fixture(t);
  const { put, get } = open();
  for (const id of ["", ".", "..", "-bad", "UPPER", "has space", "with/slash", "%6cocal", "a".repeat(65)]) {
    await assert.rejects(put(id, stdio), { status: 400 });
  }
  for (const invalid of [
    null, [], { ...stdio, id: "wrong" }, { ...stdio, enabled: "true" },
    { ...stdio, name: "   " }, { ...stdio, name: "a\nb" }, { ...stdio, name: "a".repeat(129) },
    { ...stdio, transport: "sse" }, { ...stdio, url: http.url }, { ...http, command: "node" }, { ...http, args: [] },
    { ...stdio, shell: true }, { ...stdio, command: "node tool.js" }, { ...stdio, command: "./server" },
    { ...stdio, command: "node; echo invalid" }, { ...stdio, args: "tools.py" }, { ...stdio, args: [1] },
    { ...stdio, args: Array(33).fill("x") }, { ...stdio, args: ["x".repeat(1025)] },
    { ...stdio, args: Array(9).fill("x".repeat(1000)) }, { ...stdio, args: ["\uD800"] },
    { ...stdio, args: ["--api-key", "synthetic"] }, { ...stdio, args: ["--accessToken=synthetic"] },
    { ...stdio, args: ["SERVICE_TOKEN=synthetic"] }, { ...stdio, args: ["--header=Authorization: synthetic"] },
    { ...stdio, args: ["--url=https://user:fake@example.invalid/mcp"] },
    { ...http, credentials: {} }, { ...http, headers: {} }, { ...stdio, env: {} }, { ...http, apiKey: "synthetic" },
    ...[
      "http://example.invalid/mcp", "http://127.0.0.1.example.invalid/mcp", "file:///tmp/mcp",
      "https://user:fake@example.invalid/mcp", "https://@example.invalid/mcp", "https://example.invalid/mcp?x=synthetic",
      "https://example.invalid/mcp?", "https://example.invalid/mcp#", "https:/example.invalid/mcp",
      "https://example.invalid\\mcp", "https://example.invalid/white space",
    ].map(url => ({ ...http, url })),
  ]) await assert.rejects(put("local", invalid), { status: 400 });
  assert.equal((await get()).body.servers.length, 1);
  assert.deepEqual(await readdir(directory), []);

  for (const [id, url] of [["loop4", "http://127.0.0.1:4444/mcp"], ["loop6", "http://[::1]/mcp"],
    ["localhost", "http://localhost/mcp"], ["web", http.url]]) {
    assert.equal((await put(id, { ...http, url })).body.config.url, url);
  }
});

test("catalog size is bounded while established entries can still be edited", async t => {
  const { open } = await fixture(t);
  const { put, remove, get, registry } = open();
  for (let i = 0; i < 32; i++) await put(`service-${i}`, { ...http, enabled: false });
  const before = registry.revision("service-0");
  await assert.rejects(put("full", http), { status: 409 });
  assert.equal(registry.revision("service-0"), before);
  assert.equal((await put("service-0", http)).status, 200);
  assert.notEqual(registry.revision("service-0"), before);
  await remove("service-1");
  assert.equal((await put("available", http)).status, 200);
  assert.equal((await get()).body.servers.length, 33);
});

test("an unsuccessful atomic replacement preserves the revision and live connection", async t => {
  let closes = 0;
  const store = await fixture(t, () => ({ listTools: async () => [], close: () => { closes++; } }));
  const { put, registry } = store.open();
  await put("local", stdio);
  const revision = registry.revision("local");
  const client = registry.client("local");
  const original = `${store.file}.original`;
  await rename(store.file, original);
  await mkdir(store.file);
  await assert.rejects(put("local", { ...stdio, name: "Failed update" }), { status: 500 });
  assert.equal(registry.revision("local"), revision);
  assert.equal(registry.client("local"), client);
  assert.equal(closes, 0);
  assert.ok((await readdir(store.directory)).every(name => !name.endsWith(".tmp")));
  await rm(store.file, { recursive: true });
  await rename(original, store.file);
  const persisted = JSON.parse(await readFile(store.file, "utf8"));
  assert.equal(persisted.servers[1].config.name, stdio.name);
});

test("unusable storage is rejected on startup", async t => {
  const store = await fixture(t);
  await mkdir(store.directory);
  await writeFile(store.file, "{incomplete");
  assert.throws(() => store.open(), { status: 500 });
  await writeFile(store.file, "x".repeat(300_000));
  assert.throws(() => store.open(), { status: 500 });
  await rm(store.file);
  if (process.platform !== "win32") {
    const target = join(store.directory, "target.json");
    await writeFile(target, '{"version":1,"servers":[]}');
    await symlink(target, store.file);
    assert.throws(() => store.open(), { status: 500 });
  }
});
