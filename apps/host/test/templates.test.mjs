import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileFingerprint } from "../../../packages/contracts/src/native-assets.ts";
import { createFileGrants } from "../src/file-grants.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createTemplateLearner } from "../src/generation.mjs";
import { createTemplates } from "../src/templates.mjs";

const base = "/v1/pptx-templates";
const deck = new URL("../../../e2e/fixtures/qa24/known-good.pptx", import.meta.url);

async function setup(t, options) {
  const temp = await mkdtemp(join(tmpdir(), "officedex-v2-dev-templates-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const area = await realpath(temp);
  const userData = join(area, "userdata");
  const library = join(userData, "v2", "pptx-templates");
  await mkdir(userData);
  const service = createTemplates(userData, options);
  const route = (method, pathname = base, body) => service.route({ method, pathname, body });
  const source = join(userData, "Quarterly Review.PPTX");
  await copyFile(deck, source);
  return { area, userData, library, route, source };
}

test("imports a local source, persists its summary, and renames and deletes by stable ID", async t => {
  const { library, route, source, userData } = await setup(t);
  const original = await readFile(source);
  assert.deepEqual(await route("GET"), { status: 200, body: [] });

  const { status, body: saved } = await route("POST", base, { sourcePath: source, name: "  Sales deck  " });
  assert.equal(status, 201);
  assert.match(saved.id, /^tpl-[0-9a-f-]+$/);
  assert.equal(saved.localAssetDir, join(library, saved.id));
  assert.deepEqual(saved, {
    id: saved.id, name: "Sales deck", sourceFileName: "Quarterly Review.PPTX",
    localAssetDir: saved.localAssetDir, status: "imported", version: 1,
    sourceSha256: createHash("sha256").update(original).digest("hex"),
    supportedPageTypes: [], assetCounts: { logo: 0, icons: 0, images: 0, decorative: 0 }, warnings: [],
    createdAt: saved.createdAt, updatedAt: saved.createdAt,
  });
  assert.ok(Number.isFinite(Date.parse(saved.createdAt)));
  assert.deepEqual(await readFile(join(saved.localAssetDir, "source.pptx")), original);
  assert.deepEqual(await readdir(library), [saved.id]);

  const reopened = createTemplates(userData);
  const item = `${base}/${saved.id}`;
  assert.deepEqual(await reopened.route({ method: "GET", pathname: base }), { status: 200, body: [saved] });
  assert.deepEqual(await reopened.route({ method: "GET", pathname: item }), { status: 200, body: saved });

  const renamed = await reopened.route({ method: "PATCH", pathname: item, body: { name: "  Leadership / Q1  " } });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.body, { ...saved, name: "Leadership / Q1", updatedAt: renamed.body.updatedAt });
  assert.ok(Date.parse(renamed.body.updatedAt) >= Date.parse(saved.updatedAt));
  assert.deepEqual(await route("GET", item), renamed);
  assert.deepEqual(await readFile(join(renamed.body.localAssetDir, "source.pptx")), original);

  assert.equal((await route("DELETE", item)).status, 204);
  assert.equal((await route("DELETE", base, { id: saved.id })).status, 204);
  await assert.rejects(route("GET", item), { status: 404 });
  await assert.rejects(lstat(saved.localAssetDir), { code: "ENOENT" });
  assert.deepEqual(await route("GET"), { status: 200, body: [] });
  assert.deepEqual(await readFile(source), original);
});

test("learns only from the authorized copy and persists the runner's handbook", async t => {
  const facts = { pageCount: 1, slides: [{ index: 1, pictures: [{ logo: true }, { logo: false }] }], warnings: [] };
  const analysis = { handbook: { pages: [{ sourceSlide: 1 }] }, visualProfile: { primary: "#212121" } };
  let selected;
  let reads = 0;
  const learnTemplate = createTemplateLearner({
    async readFacts(copied) {
      reads++;
      assert.match(copied, /\/pptx-templates\/\.import-[^/]+\/source\.pptx$/);
      assert.deepEqual(await readFile(copied), await readFile(selected));
      return facts;
    },
    async openRunner() {
      return { async learnTemplate(input) {
        assert.deepEqual(input, { facts });
        return analysis;
      } };
    },
  });
  const { area, library, route } = await setup(t, { authorizeSource: source => source === selected, learnTemplate });
  const outside = join(area, "Selected.pptx");
  await copyFile(deck, outside);
  await assert.rejects(route("POST", base, { sourcePath: outside }), { status: 403 });
  assert.equal(reads, 0);
  selected = outside;
  const { body: learned } = await route("POST", base, { sourcePath: outside });
  assert.equal(learned.status, "ready");
  assert.equal(learned.pageCount, 1);
  assert.deepEqual(learned.assetCounts, { logo: 1, icons: 0, images: 1, decorative: 0 });
  assert.deepEqual(JSON.parse(await readFile(join(learned.localAssetDir, "skill", "handbook.json"), "utf8")),
    analysis.handbook);
  assert.deepEqual(await readdir(library), [learned.id]);
  assert.deepEqual((await route("GET", `${base}/${learned.id}`)).body, learned);
});

test("lists and updates the catalog while a template is still analyzing", { timeout: 5_000 }, async t => {
  const { userData, source, route } = await setup(t);
  const { body: existing } = await route("POST", base, { sourcePath: source });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const service = createTemplates(userData, {
    learnTemplate() {
      started.resolve();
      return finish.promise;
    },
  });
  const gateway = await startGateway({ token: "b".repeat(64), routes: [service.route] });
  t.after(async () => {
    finish.resolve();
    await gateway.close();
    await service.close();
  });
  const request = (method, pathname = base, body) => fetch(`http://127.0.0.1:${gateway.port}${pathname}`, {
    method, headers: { Authorization: `Bearer ${"b".repeat(64)}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(3_000),
  });
  const learning = request("POST", base, { sourcePath: source, name: "Learning" });
  void learning.catch(() => {});
  await started.promise;
  try {
    assert.deepEqual(await (await request("GET")).json(), [existing]);
    const renamed = await (await request("PATCH", `${base}/${existing.id}`, { name: "Renamed" })).json();
    assert.equal(renamed.name, "Renamed");
  } finally {
    finish.resolve({
      facts: { pageCount: 1, slides: [{ pictures: [] }], warnings: [] },
      analysis: { handbook: { pages: [{ sourceSlide: 1 }] } },
    });
  }
  const imported = await learning;
  assert.equal(imported.status, 201);
  assert.equal((await imported.json()).status, "ready");
  const catalog = await (await request("GET")).json();
  assert.deepEqual(catalog.map(template => template.name).sort(), ["Learning", "Renamed"]);
});

test("independent imports each persist a template and a rename keeps list order", async t => {
  const { route, source } = await setup(t);
  const responses = await Promise.all([
    route("POST", base, { sourcePath: source }),
    route("POST", base, { sourcePath: source, name: "New copy" }),
  ]);
  const [first, second] = responses.map(response => response.body);
  assert.equal(first.name, "Quarterly Review");
  assert.notEqual(first.id, second.id);
  assert.equal(first.sourceSha256, second.sourceSha256);
  const initial = (await route("GET")).body.map(template => template.id);
  const expected = first.createdAt === second.createdAt ? [first.id, second.id].sort() : [second.id, first.id];
  assert.deepEqual(initial, expected);
  await route("PATCH", `${base}/${first.id}`, { name: "First, renamed" });
  assert.deepEqual((await route("GET")).body.map(template => template.id), initial);
  assert.equal((await route("DELETE", base, { id: first.id })).status, 204);
  assert.deepEqual((await route("GET")).body, [second]);
});

test("returns integer statuses for invalid inputs and leaves other routes to the caller", async t => {
  const { route, source, userData } = await setup(t);
  const folder = join(userData, "folder.pptx");
  await mkdir(folder);
  for (const body of [undefined, [], { sourcePath: "relative.pptx" }, { sourcePath: join(userData, "other.pdf") },
    { sourcePath: folder }, { sourcePath: source, name: " " }]) {
    await assert.rejects(route("POST", base, body), { status: 400 });
  }
  await assert.rejects(route("POST", base, { sourcePath: join(userData, "missing.pptx") }), { status: 404 });
  await assert.rejects(route("PATCH", `${base}/tpl-not-found`, { name: "Name" }), { status: 404 });
  await assert.rejects(route("DELETE", base, { id: ".." }), { status: 400 });
  await assert.rejects(route("DELETE", `${base}/tpl-invalid%2Fid`), { status: 400 });
  await assert.rejects(route("PUT"), { status: 405 });
  assert.equal(await route("GET", "/v1/files"), undefined);
  assert.deepEqual((await route("GET")).body, []);
});

test("restricts source access to userData and canonical paths granted by the Host", async t => {
  let grant;
  const { route, area, userData } = await setup(t, { authorizeSource: path => path === grant });
  const outside = join(area, "Chosen.pptx");
  const alias = join(userData, "Alias.pptx");
  const linked = join(userData, "Linked.pptx");
  await copyFile(deck, outside);
  await symlink(outside, alias, "file");
  await link(outside, linked);
  await assert.rejects(route("POST", base, { sourcePath: join(area, "Missing.pptx") }), { status: 403 });
  await assert.rejects(route("POST", base, { sourcePath: outside }), { status: 403 });
  await assert.rejects(route("POST", base, { sourcePath: alias }), { status: 403 });
  await assert.rejects(route("POST", base, { sourcePath: linked }), { status: 403 });
  assert.deepEqual((await route("GET")).body, []);

  await rm(linked);
  grant = outside;
  const result = await route("POST", base, { sourcePath: outside });
  assert.equal(result.status, 201);
  assert.equal(result.body.sourceFileName, "Chosen.pptx");
});

test("a template grant binds the selected bytes' metadata through Host import", async t => {
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    send(reply) { this.emit("reply", reply); },
  });
  const grants = createFileGrants(channel);
  t.after(() => grants.close());
  const { area, route } = await setup(t, grants);
  const source = join(area, "Chosen.pptx");
  const timestamp = 1_700_000_000;
  const original = await readFile(deck);
  await writeFile(source, original);
  await utimes(source, timestamp, timestamp);

  async function grant(fingerprint) {
    const id = randomUUID();
    const reply = once(channel, "reply");
    channel.emit("message", { type: "desktop:file-grant", id, path: source, templateFingerprint: fingerprint });
    return (await reply)[0];
  }

  const before = await lstat(source, { bigint: true });
  const selected = fileFingerprint(before);
  const approved = await grant(selected);
  assert.equal(approved.path, source);
  const revised = Buffer.from(original);
  revised[revised.length - 1] ^= 1;
  await writeFile(source, revised);
  await utimes(source, timestamp, timestamp);
  const after = await lstat(source, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.notEqual(after.ctimeNs, before.ctimeNs);
  assert.equal((await grant(selected)).error, "File is unavailable");
  const stale = { sourcePath: source, sourceGrant: approved.id };
  await assert.rejects(route("POST", base, stale), { status: 409 });
  await assert.rejects(route("POST", base, stale), { status: 403 });
  assert.deepEqual((await route("GET")).body, []);

  const fresh = await grant(fileFingerprint(after));
  const importSource = { sourcePath: source, sourceGrant: fresh.id };
  const result = await route("POST", base, importSource);
  assert.equal(result.status, 201);
  assert.equal(result.body.sourceSha256, createHash("sha256").update(revised).digest("hex"));
  assert.deepEqual(await readFile(join(result.body.localAssetDir, "source.pptx")), revised);
  await assert.rejects(route("POST", base, importSource), { status: 403 });
});

test("refuses linked storage, template directories and metadata", async t => {
  const { route, area, library, source } = await setup(t);
  const outside = join(area, "other");
  await mkdir(outside);
  await mkdir(dirname(library));
  await symlink(outside, library, "junction");
  await assert.rejects(route("GET"), { status: 403 });
  assert.deepEqual(await readdir(outside), []);
  await rm(library);

  const saved = (await route("POST", base, { sourcePath: source })).body;
  const linked = join(library, "tpl-linked");
  await symlink(outside, linked, "junction");
  await assert.rejects(route("DELETE", `${base}/tpl-linked`), { status: 403 });
  assert.deepEqual((await route("GET")).body, [saved]);
  assert.deepEqual(await readdir(outside), []);

  const filename = join(saved.localAssetDir, "template.json");
  const sentinel = join(outside, "template.json");
  await writeFile(sentinel, "preserve");
  await rm(filename);
  await symlink(sentinel, filename, "file");
  await assert.rejects(route("GET", `${base}/${saved.id}`), { status: 500 });
  await assert.rejects(route("DELETE", `${base}/${saved.id}`), { status: 500 });
  assert.equal(await readFile(sentinel, "utf8"), "preserve");
});

test("serves template responses through the authenticated Loopback gateway", async t => {
  const { userData, source } = await setup(t);
  const token = "a".repeat(64);
  const gateway = await startGateway({ token, routes: [createTemplates(userData).route] });
  t.after(() => gateway.close());
  const url = `http://127.0.0.1:${gateway.port}${base}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  assert.equal((await fetch(url)).status, 401);
  const imported = await fetch(url, {
    method: "POST", headers, body: JSON.stringify({ sourcePath: source }),
  });
  assert.equal(imported.status, 201);
  const summary = await imported.json();
  assert.deepEqual(await (await fetch(url, { headers })).json(), [summary]);
  assert.equal((await fetch(`${url}/${summary.id}`, { method: "DELETE", headers })).status, 204);
  assert.equal((await fetch(`${url}/${summary.id}`, { headers })).status, 404);
});
