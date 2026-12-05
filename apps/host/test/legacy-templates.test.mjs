import assert from "node:assert/strict";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGateway } from "../src/gateway.mjs";
import { createGeneration } from "../src/generation.mjs";
import { createTemplates } from "../src/templates.mjs";

const collection = "/v1/pptx-templates";
const pptx = new URL("../../../e2e/fixtures/qa24/known-good.pptx", import.meta.url);
const route = (service, method, id, body) => service.route({
  method, pathname: id ? `${collection}/${encodeURIComponent(id)}` : collection, body,
});

async function fixture(t) {
  const area = await mkdtemp(join(await realpath(tmpdir()), "officedex-legacy-templates-"));
  t.after(() => rm(area, { recursive: true, force: true }));
  const data = join(area, "data");
  await mkdir(data);
  const legacy = join(data, "pptx-templates");
  const workspaceLegacy = join(data, "workspace", "ppt-templates");
  const v2 = join(data, "v2", "pptx-templates");
  return { area, data, legacy, workspaceLegacy, v2 };
}

async function addTemplate(root, id, { name, ready = true } = {}) {
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  await copyFile(pptx, join(directory, "source.pptx"));
  if (ready) {
    await mkdir(join(directory, "source.mop", "media"), { recursive: true });
    await mkdir(join(directory, "skill"));
    await writeFile(join(directory, "source.mop", "content.json"), '{"blocks":[]}');
    await writeFile(join(directory, "source.mop", "media", "old-image.png"), "legacy image asset");
    await writeFile(join(directory, "skill", "SKILL.md"), "# Legacy template");
    await writeFile(join(directory, "skill", "handbook.json"), '{"pages":[{"index":1,"pageKind":"content","slots":[]}]}');
    await writeFile(join(directory, "analysis.json"), '{"pageCount":1,"warnings":[]}');
  }
  if (name) {
    await writeFile(join(directory, "template.json"), JSON.stringify({
      id, name, status: "ready", sourceFileName: `${name}.pptx`, localAssetDir: "/obsolete/settings/path", version: 2,
      createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-02T00:00:00Z",
      assetCounts: { images: 1 },
    }));
  }
  return directory;
}

async function tree(directory) {
  const entries = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const { ino, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
    const stat = await lstat(path);
    entries.push([name, ino, mtimeNs, ctimeNs, stat.isDirectory() ? await tree(path) : await readFile(path)]);
  }
  return entries;
}

test("authenticated routes list and resolve both v1 locations, and generation uses the selected package in place", async t => {
  const { data, legacy, workspaceLegacy, v2 } = await fixture(t);
  const primary = await addTemplate(legacy, "tpl-learned", { name: "Board template" });
  await addTemplate(workspaceLegacy, "tpl-learned", { name: "Duplicate ID" });
  const bare = await addTemplate(workspaceLegacy, "tpl-workspace");
  const partial = await addTemplate(legacy, "tpl-partial", { name: "Partial", ready: false });
  const original = [await tree(legacy), await tree(workspaceLegacy)];
  const templates = createTemplates(data);
  const token = "a".repeat(64);
  const gateway = await startGateway({ token, routes: [templates.route] });
  t.after(async () => { await gateway.close(); await templates.close(); });
  const url = `http://127.0.0.1:${gateway.port}${collection}`;
  const request = (suffix = "") => fetch(url + suffix, { headers: { Authorization: `Bearer ${token}` } });
  const listed = await (await request()).json();
  assert.equal(listed.length, 3);
  const entry = listed.find(item => item.id === "tpl-learned");
  assert.equal(entry.localAssetDir, primary);
  assert.equal(entry.name, "Board template");
  assert.equal(entry.version, 2);
  assert.equal(entry.status, "ready");
  assert.equal(entry.pageCount, 1);
  assert.deepEqual(entry.supportedPageTypes, ["content"]);
  assert.equal(entry.assetCounts.images, 1);
  assert.deepEqual(await (await request("/tpl-learned")).json(), entry);
  const workspaceEntry = listed.find(item => item.id === "tpl-workspace");
  assert.equal(workspaceEntry.localAssetDir, bare);
  assert.equal(workspaceEntry.status, "ready");
  assert.equal(listed.find(item => item.localAssetDir === partial).status, "imported");
  assert.deepEqual(await readdir(v2), []);

  let calls = 0;
  const artifact = { id: "file-id", path: join(data, "example.pptx") };
  const generate = createGeneration({
    library: { stageGeneration: () => ({ directory: data, close() {}, register: () => ({ artifact }) }) },
    templates,
    publish() {},
    openRunner: async () => ({
      async generatePptx({ templateAssetDir }) {
        calls++;
        assert.equal(templateAssetDir, primary);
        assert.equal(await readFile(join(templateAssetDir, "source.mop", "media", "old-image.png"), "utf8"), "legacy image asset");
        return { documentType: "pptx", filePath: artifact.path };
      },
    }),
  });
  const options = { kind: "pptx", documentType: "pptx", templateId: entry.id };
  assert.deepEqual((await generate({ options, prompt: "Use the template", signal: new AbortController().signal })).artifact, artifact);
  assert.equal(calls, 1);
  assert.deepEqual([await tree(legacy), await tree(workspaceLegacy)], original);
});

test("legacy rename and delete persist across reopen using only small v2 metadata", async t => {
  const { data, legacy, v2 } = await fixture(t);
  const directory = await addTemplate(legacy, "tpl-original", { name: "Original" });
  const original = await tree(directory);
  let templates = createTemplates(data);
  const initial = (await route(templates, "GET", "tpl-original")).body;
  assert.deepEqual((await route(templates, "PATCH", "tpl-original", { name: initial.name })).body, initial);
  assert.deepEqual(await readdir(v2), []);
  const renamed = (await route(templates, "PATCH", "tpl-original", { name: "Renamed" })).body;
  assert.equal(renamed.name, "Renamed");
  assert.equal(renamed.localAssetDir, directory);
  await templates.close();
  templates = createTemplates(data);
  assert.deepEqual((await route(templates, "GET")).body, [renamed]);
  assert.equal((await route(templates, "DELETE", undefined, { id: "tpl-original" })).status, 204);
  assert.equal((await route(templates, "DELETE", "tpl-original")).status, 204);
  await templates.close();
  templates = createTemplates(data);
  assert.deepEqual((await route(templates, "GET")).body, []);
  await assert.rejects(route(templates, "GET", "tpl-original"), { status: 404 });
  await assert.rejects(route(templates, "PATCH", "tpl-original", { name: "Hidden" }), { status: 404 });
  assert.deepEqual(await readdir(v2), [".legacy"]);
  assert.deepEqual(await readdir(join(v2, ".legacy")), ["tpl-original.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(v2, ".legacy", "tpl-original.json"), "utf8")), { deleted: true });
  assert.deepEqual(await tree(directory), original);
});

test("a v2 record takes precedence and deleting it keeps a duplicate legacy ID hidden", async t => {
  const { data, legacy, v2 } = await fixture(t);
  const directory = await addTemplate(legacy, "tpl-duplicate", { name: "Legacy" });
  await addTemplate(v2, "tpl-duplicate", { name: "Current" });
  const original = await tree(directory);
  const templates = createTemplates(data);
  assert.deepEqual((await route(templates, "GET")).body.map(item => item.name), ["Current"]);
  assert.equal((await route(templates, "PATCH", "tpl-duplicate", { name: "Modern rename" })).body.name, "Modern rename");
  assert.equal((await route(templates, "DELETE", "tpl-duplicate")).status, 204);
  assert.deepEqual((await route(createTemplates(data), "GET")).body, []);
  assert.deepEqual(await tree(directory), original);
});

test("linked legacy roots, packages and assets are ignored and an unsafe overlay cannot be edited", async t => {
  const { area, data, legacy, workspaceLegacy, v2 } = await fixture(t);
  const outside = await addTemplate(area, "tpl-outside");
  await mkdir(legacy);
  await symlink(outside, join(legacy, "tpl-alias"), "junction");
  const linked = await addTemplate(legacy, "tpl-linked");
  const file = join(linked, "source.mop", "media", "foreign.png");
  await link(join(outside, "source.pptx"), file);
  await mkdir(join(data, "workspace"));
  await symlink(area, workspaceLegacy, "junction");
  const safe = await addTemplate(legacy, "tpl-safe");
  const templates = createTemplates(data);
  assert.deepEqual((await route(templates, "GET")).body.map(item => item.localAssetDir), [safe]);
  for (const id of ["tpl-alias", "tpl-linked", "tpl-outside"]) {
    await assert.rejects(route(templates, "GET", id), { status: 404 });
  }
  const original = await tree(safe);
  await symlink(outside, join(v2, ".legacy"), "junction");
  await assert.rejects(route(templates, "PATCH", "tpl-safe", { name: "Blocked" }), { status: 403 });
  await assert.rejects(route(templates, "DELETE", "tpl-safe"), { status: 403 });
  assert.deepEqual(await tree(safe), original);
});
