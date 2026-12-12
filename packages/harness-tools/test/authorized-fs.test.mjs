import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test } from "node:test";
import { createAuthorizedFs } from "../src/authorized-fs.mjs";

const macTest = process.platform === "darwin" ? test : () => {};

if (process.platform !== "darwin") {
  test("refuses to create a filesystem service without a supported OS boundary", async () => {
    await assert.rejects(createAuthorizedFs({ roots: [] }), { code: "SANDBOX_UNAVAILABLE" });
  });
}

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "officedex-authorized-fs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const reference = join(directory, "reference");
  await Promise.all([mkdir(join(project, "notes"), { recursive: true }), mkdir(reference)]);
  const roots = [{ id: "project", path: project, writable: true }, { id: "reference", path: reference }];
  const fs = await createAuthorizedFs({ roots });
  return { fs, project, reference, directory };
}

macTest("keeps grants separate and writes UTF-8 only with write permission", async t => {
  const { fs, project, reference } = await fixture(t);
  const path = "notes/draft.txt";
  const spec = { rootId: "project", path };
  const content = "\ufeffDraft: caf\u00e9\n";
  await writeFile(join(reference, "draft.txt"), "reference");

  assert.deepEqual(await fs.write({ ...spec, content }), { bytes: Buffer.byteLength(content) });
  assert.deepEqual(await fs.read(spec), { content, bytes: Buffer.byteLength(content) });
  assert.equal(await readFile(join(project, path), "utf8"), content);
  await assert.rejects(fs.write({ ...spec, content: "new" }), { code: "ALREADY_EXISTS" });
  assert.equal((await fs.read(spec)).content, content);
  assert.deepEqual(await fs.write({ ...spec, content: "updated", overwrite: true }), { bytes: 7 });
  assert.equal((await fs.read(spec)).content, "updated");
  assert.deepEqual(await readdir(join(project, "notes")), ["draft.txt"]);

  assert.equal((await fs.read({ rootId: "reference", path: "draft.txt" })).content, "reference");
  await assert.rejects(fs.write({ rootId: "reference", path: "draft.txt", content, overwrite: true }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.read({ rootId: "missing", path: "draft.txt" }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.write({ rootId: "project", path: "missing/child.txt", content }), { code: "NOT_FOUND" });
});

macTest("bounds text reads and writes and rejects malformed UTF-8", async t => {
  const { fs, project } = await fixture(t);
  const spec = { rootId: "project", path: "notes/data.txt" };
  await fs.write({ ...spec, content: "\u00e9" });
  assert.deepEqual(await fs.read({ ...spec, maxBytes: 2 }), { content: "\u00e9", bytes: 2 });
  await assert.rejects(fs.read({ ...spec, maxBytes: 1 }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(fs.read({ ...spec, maxBytes: 1024 * 1024 + 1 }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(fs.write({ ...spec, content: "\u00e9".repeat(512 * 1024 + 1), overwrite: true }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(fs.write({ ...spec, content: "\ud800", overwrite: true }), { code: "INVALID_ENCODING" });
  assert.equal((await fs.read(spec)).content, "\u00e9");
  await writeFile(join(project, spec.path), Buffer.from([0xff]));
  await assert.rejects(fs.read(spec), { code: "INVALID_ENCODING" });
});

macTest("validates grant and relative path shapes before filesystem operations", async t => {
  const { fs, project } = await fixture(t);
  for (const roots of [
    [null],
    [{ id: "project", path: "project" }],
    [{ id: "project", path: parse(project).root }],
    [{ id: "project", path: project }, { id: "project", path: project }],
  ]) {
    await assert.rejects(createAuthorizedFs({ roots }), { code: "INVALID_ROOT" });
  }
  for (const path of [
    ".", project, "notes/../draft.txt", "notes//draft.txt", "notes\\draft.txt",
    "notes/data:stream", "notes/CON.txt", "notes/trailing.", "\0", "a/".repeat(32) + "b",
  ]) {
    await assert.rejects(fs.read({ rootId: "project", path }), { code: "INVALID_PATH" });
  }
  const missing = fs.read({ rootId: "project", path: "missing.txt" });
  await assert.rejects(missing, error => error.code === "NOT_FOUND" && !error.message.includes(project));
});

macTest("lists a bounded set of immediate ordinary entries and disallows linked entries", async t => {
  const { fs, project } = await fixture(t);
  const nested = join(project, "notes");
  await Promise.all([writeFile(join(nested, "b.txt"), "B"), writeFile(join(nested, "c.txt"), "C")]);
  await mkdir(join(nested, "nested"));
  await writeFile(join(nested, "nested", "child.txt"), "child");
  await writeFile(join(nested, "linked.txt"), "linked");
  await link(join(nested, "linked.txt"), join(nested, "linked-copy.txt"));
  await symlink(join(nested, "nested"), join(nested, "alias"), "junction");
  assert.deepEqual(await fs.list({ rootId: "project" }), {
    entries: [{ name: "notes", type: "directory" }], truncated: false,
  });
  assert.deepEqual(await fs.list({ rootId: "project", path: "notes" }), {
    entries: [{ name: "b.txt", type: "file" }, { name: "c.txt", type: "file" }, { name: "nested", type: "directory" }],
    truncated: false,
  });
  const limited = await fs.list({ rootId: "project", path: "notes", limit: 2 });
  assert.equal(limited.entries.length, 2);
  assert.equal(limited.truncated, true);
  await assert.rejects(fs.list({ rootId: "project", limit: 201 }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(fs.list({ rootId: "project", path: "notes/alias" }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.read({ rootId: "project", path: "notes/linked.txt" }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.write({ rootId: "project", path: "notes/linked.txt", content: "edit", overwrite: true }), { code: "ACCESS_DENIED" });
});

macTest("rejects a replaced grant and pre-cancelled requests", async t => {
  const { fs, project, directory } = await fixture(t);
  const spec = { rootId: "project", path: "draft.txt" };
  const signal = AbortSignal.abort();
  await assert.rejects(fs.write({ ...spec, content: "unused", signal }), { name: "AbortError" });
  await assert.rejects(fs.read({ ...spec, signal }), { name: "AbortError" });
  await assert.rejects(fs.list({ rootId: "project", signal }), { name: "AbortError" });
  assert.deepEqual(await readdir(project), ["notes"]);
  await rename(project, join(directory, "moved"));
  await mkdir(project);
  await assert.rejects(fs.list({ rootId: "project" }), { code: "PATH_CHANGED" });
});

macTest("honors Host exclusions, write protections, and the supplied root identity", async t => {
  const { project, reference } = await fixture(t);
  const notes = join(project, "notes");
  const excluded = join(notes, "private");
  const protectedFile = join(notes, "managed.txt");
  await mkdir(excluded);
  await writeFile(join(excluded, "memo.txt"), "private");
  await writeFile(protectedFile, "managed");
  const entry = await lstat(project, { bigint: true });
  const rootIdentity = `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
  const grant = { id: "project", path: project, writable: true, rootIdentity,
    excludedPaths: [excluded, reference], protectedPaths: [protectedFile] };
  await assert.rejects(createAuthorizedFs({ roots: [{ ...grant, rootIdentity: "0:0:0" }] }), { code: "INVALID_ROOT" });
  const fs = await createAuthorizedFs({ roots: [grant] });
  const rootId = "project";
  assert.deepEqual(await fs.list({ rootId, path: "notes" }), {
    entries: [{ name: "managed.txt", type: "file" }], truncated: false,
  });
  await assert.rejects(fs.list({ rootId, path: "notes/private" }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.read({ rootId, path: "notes/private/memo.txt" }), { code: "ACCESS_DENIED" });
  await assert.rejects(fs.write({ rootId, path: "notes/private/new.txt", content: "new" }), { code: "ACCESS_DENIED" });
  assert.equal((await fs.read({ rootId, path: "notes/managed.txt" })).content, "managed");
  await assert.rejects(fs.write({ rootId, path: "notes/managed.txt", content: "new", overwrite: true }), { code: "ACCESS_DENIED" });
  assert.equal(await readFile(protectedFile, "utf8"), "managed");
});
