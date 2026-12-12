import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGateway } from "../src/gateway.mjs";
import { createMcpServers } from "../src/mcp-servers.mjs";

const collection = "/v1/mcp/servers";
const stdio = { name: "Local tool", enabled: true, transport: "stdio", command: "python3", args: ["-u", "tools.py"] };
const http = { name: "Remote tool", enabled: true, transport: "http", url: "https://example.invalid/mcp" };

async function fixture(t, createClient = () => assert.fail("Unexpected client construction")) {
  const userData = await mkdtemp(join(tmpdir(), "officedex-mcp-registry-"));
  const instances = new Set();
  t.after(async () => {
    await Promise.all([...instances].map(instance => instance.close()));
    await rm(userData, { recursive: true, force: true });
  });
  function open() {
    const registry = createMcpServers(userData, { createClient });
    instances.add(registry);
    return {
      registry,
      get: () => registry.route({ method: "GET", pathname: collection }),
      put: (id, body) => registry.route({ method: "PUT", pathname: `${collection}/${id}`, body }),
      remove: id => registry.route({ method: "DELETE", pathname: `${collection}/${id}` }),
    };
  }
  const directory = join(userData, "v2");
  return { open, directory, file: join(directory, "mcp-servers.json") };
}

test("configuration routes are lazy and preserve config and revisions across restart", async t => {
  const store = await fixture(t);
  const first = store.open();
  assert.deepEqual(first.get(), { status: 200, body: { servers: [] } });
  assert.equal(first.registry.route({ method: "GET", pathname: "/v1/settings" }), undefined);
  assert.throws(() => first.registry.route({ method: "POST", pathname: collection }), { status: 405 });
  assert.throws(() => first.remove("absent"), { status: 404 });

  const local = { ...stdio, id: "python_1", command: join(store.directory, "My Python"), args: ["-u", "tool script.py", ""] };
  assert.deepEqual(first.put(local.id, local), { status: 200, body: local });
  const web = { ...http, id: "web-2", enabled: false, url: "https://example.invalid/mcp" };
  assert.deepEqual(first.put(web.id, web), { status: 200, body: web });
  const revision = first.registry.revision(local.id);
  assert.equal(typeof revision, "string");
  assert.equal(first.registry.client(web.id), undefined);
  assert.equal(first.registry.client("absent"), undefined);
  const snapshot = first.get().body.servers;
  assert.deepEqual(snapshot, [local, web]);
  assert.throws(() => snapshot[0].args.push("unexpected"), TypeError);
  snapshot.pop();
  assert.deepEqual(first.registry.configured(), [local, web]);
  await first.registry.close();

  const reopened = store.open();
  assert.deepEqual(reopened.get().body.servers, [local, web]);
  assert.equal(reopened.registry.revision(local.id), revision);
  assert.equal(reopened.registry.revision("absent"), undefined);
  if (process.platform !== "win32") assert.equal((await stat(store.file)).mode & 0o777, 0o600);
});

test("revisions also bind the settings loaded from disk", async t => {
  const store = await fixture(t);
  const first = store.open();
  first.put("local", stdio);
  const revision = first.registry.revision("local");
  await first.registry.close();
  const saved = JSON.parse(await readFile(store.file, "utf8"));
  saved.servers[0].config.name = "Edited while the Host was closed";
  await writeFile(store.file, JSON.stringify(saved));
  const reopened = store.open();
  assert.equal(reopened.registry.configured()[0].name, saved.servers[0].config.name);
  assert.notEqual(reopened.registry.revision("local"), revision);
});

test("the authenticated Host gateway serves the registry without discovering tools", async t => {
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
  const config = { id: "local", ...stdio };
  assert.deepEqual(await saved.json(), config);
  assert.deepEqual(await (await fetch(url, { headers })).json(), { servers: [config] });
  assert.equal((await fetch(`${url}/local`, { method: "DELETE", headers })).status, 204);
});

test("each saved change invalidates its revision and disposes only its cached client", async t => {
  const constructions = [];
  const closed = [];
  const store = await fixture(t, config => {
    const instance = { config, close: () => { closed.push(instance); } };
    constructions.push(instance);
    return instance;
  });
  const { registry, put, get, remove } = store.open();
  put("local", stdio);
  put("other", http);
  get();
  assert.equal(constructions.length, 0);
  const firstRevision = registry.revision("local");
  const first = registry.client("local");
  const other = registry.client("other");
  assert.equal(registry.client("local"), first);
  assert.equal(constructions.length, 2);

  put("local", { ...stdio, name: "Updated tool" });
  const secondRevision = registry.revision("local");
  assert.notEqual(secondRevision, firstRevision);
  assert.deepEqual(closed, [first]);
  assert.equal(registry.client("other"), other);
  const second = registry.client("local");
  assert.notEqual(second, first);
  assert.equal(second.config.name, "Updated tool");

  put("local", { ...stdio, enabled: false });
  const disabledRevision = registry.revision("local");
  assert.notEqual(disabledRevision, secondRevision);
  assert.deepEqual(closed, [first, second]);
  assert.equal(registry.client("local"), undefined);
  assert.deepEqual(remove("local"), { status: 204 });
  assert.equal(registry.revision("local"), undefined);
  put("local", stdio);
  assert.ok(![firstRevision, secondRevision, disabledRevision].includes(registry.revision("local")));
  const reopened = registry.client("local");
  assert.equal(constructions.length, 4);
  await registry.close();
  await registry.close();
  assert.deepEqual(closed, [first, second, other, reopened]);
  assert.equal(registry.client("local"), undefined);
  assert.throws(get, { status: 503 });
});

test("shutdown waits for earlier asynchronous disposals and isolates a broken client", async t => {
  const disposal = Promise.withResolvers();
  let closeCalls = 0;
  const { open } = await fixture(t, config => ({
    close() {
      closeCalls++;
      return config.id === "working" ? disposal.promise : Promise.reject(new Error("Connection already failed"));
    },
  }));
  const { registry, put, remove } = open();
  put("working", stdio);
  put("broken", http);
  registry.client("working");
  registry.client("broken");
  remove("working");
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
    assert.throws(() => put(id, stdio), { status: 400 });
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
  ]) assert.throws(() => put("local", invalid), { status: 400 });
  assert.deepEqual(get().body, { servers: [] });
  assert.deepEqual(await readdir(directory), []);

  for (const [id, url] of [["loop4", "http://127.0.0.1:4444/mcp"], ["loop6", "http://[::1]/mcp"],
    ["localhost", "http://localhost/mcp"], ["web", http.url]]) {
    assert.equal(put(id, { ...http, url }).body.url, url);
  }
});

test("catalog size is bounded while established entries can still be edited", async t => {
  const { open } = await fixture(t);
  const { put, remove, get, registry } = open();
  for (let i = 0; i < 32; i++) put(`service-${i}`, { ...http, enabled: false });
  const before = registry.revision("service-0");
  assert.throws(() => put("full", http), { status: 409 });
  assert.equal(registry.revision("service-0"), before);
  assert.equal(put("service-0", http).status, 200);
  assert.notEqual(registry.revision("service-0"), before);
  remove("service-1");
  assert.equal(put("available", http).status, 200);
  assert.equal(get().body.servers.length, 32);
});

test("an unsuccessful atomic replacement preserves the revision and live connection", async t => {
  let closes = 0;
  const store = await fixture(t, () => ({ close: () => { closes++; } }));
  const { put, registry } = store.open();
  put("local", stdio);
  const revision = registry.revision("local");
  const client = registry.client("local");
  const original = `${store.file}.original`;
  await rename(store.file, original);
  await mkdir(store.file);
  assert.throws(() => put("local", { ...stdio, name: "Failed update" }), { status: 500 });
  assert.equal(registry.revision("local"), revision);
  assert.equal(registry.client("local"), client);
  assert.equal(closes, 0);
  assert.ok((await readdir(store.directory)).every(name => !name.endsWith(".tmp")));
  await rm(store.file, { recursive: true });
  await rename(original, store.file);
  const persisted = JSON.parse(await readFile(store.file, "utf8"));
  assert.equal(persisted.servers[0].config.name, stdio.name);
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
