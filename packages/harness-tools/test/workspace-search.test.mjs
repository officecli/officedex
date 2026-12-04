import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAuthorizedFs } from "../src/authorized-fs.mjs";
import { createFsTools } from "../src/fs-tools.mjs";
import { createWorkspaceSearch } from "../src/workspace-search.mjs";

async function fixture(t) {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), "officedex-exact-search-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, "workspace");
  await mkdir(root);
  const fs = await createAuthorizedFs({ roots: [{ id: "project", path: root }] });
  return { root, temporary, fs, search: createWorkspaceSearch({ fs, rootId: "project" }) };
}

test("bundled ripgrep finds literal matches across files with relative paths and local line numbers", async t => {
  const { root, search } = await fixture(t);
  await mkdir(join(root, "drafts"));
  await writeFile(join(root, "first.txt"), "header\nRevenue [Q2]");
  await writeFile(join(root, "drafts", "plan.txt"), "Revenue [Q2]\r\nRevenue Q\r\nrevenue [Q2]");
  await writeFile(join(root, "ignored.bin"), "Revenue [Q2]\0");
  await writeFile(join(root, "bad-encoding.txt"), Buffer.from([0xff]));
  assert.deepEqual(await search({ query: "Revenue [Q2]" }), {
    matches: [
      { path: "drafts/plan.txt", line: 1, text: "Revenue [Q2]" },
      { path: "first.txt", line: 2, text: "Revenue [Q2]" },
    ],
    truncated: false,
  });
  assert.deepEqual(await search({ query: "unknown literal" }), { matches: [], truncated: false });
});

test("model arguments cannot select a directory, a filename or ripgrep flags", async t => {
  const { root, search } = await fixture(t);
  await writeFile(join(root, "notes.txt"), "keep --follow literally");
  assert.deepEqual(await search({ query: "--follow" }), {
    matches: [{ path: "notes.txt", line: 1, text: "keep --follow literally" }],
    truncated: false,
  });
  for (const extra of [{ rootId: "another" }, { root: "/tmp" }, { path: ".." }, { flags: ["--follow"] }]) {
    await assert.rejects(search({ query: "keep", ...extra }), /expects only a query/);
  }
  for (const query of ["", "a\0b", "a\nb", "a".repeat(1025)]) {
    await assert.rejects(search({ query }), /bounded, single-line literal/);
  }
});

test("the search grant omits directory aliases, linked files and private filesystem staging", async t => {
  const { root, temporary, search } = await fixture(t);
  const outside = join(temporary, "sibling");
  await mkdir(outside);
  const file = join(outside, "file.txt");
  await writeFile(file, "escape marker");
  await symlink(outside, join(root, "linked-dir"), process.platform === "win32" ? "junction" : "dir");
  if (process.platform !== "win32") await symlink(file, join(root, "linked-file"));
  await link(file, join(root, "hardlink.txt"));
  await writeFile(join(root, ".officedex-fs-staging"), "escape marker");
  assert.deepEqual(await search({ query: "escape marker" }), { matches: [], truncated: false });
});

test("the project search tool honors read exclusions and omits hidden files and directories", async t => {
  const { root } = await fixture(t);
  const sibling = join(root, "OtherProject");
  const internal = join(root, "document-recovery");
  const external = join(root, "attached.txt");
  const secret = join(root, "credentials.json");
  const managed = join(root, "managed.txt");
  for (const directory of [sibling, internal, join(root, ".generation-abc")]) {
    await mkdir(directory);
    await writeFile(join(directory, "notes.txt"), "needle");
  }
  for (const file of [external, secret, managed, join(root, ".env.local")]) await writeFile(file, "needle");
  const tools = await createFsTools({
    root, excludedPaths: [sibling, internal, external, secret], protectedPaths: [managed],
  });
  const result = await tools.get("fs_search").execute({ args: { query: "needle" } }, {});
  assert.deepEqual(JSON.parse(result.text), {
    matches: [{ path: "managed.txt", line: 1, text: "needle" }],
    truncated: false,
  });
});

test("search caps file size, match count and excerpts", async t => {
  const { root, search } = await fixture(t);
  const maximum = 1024 * 1024;
  await writeFile(join(root, "huge.txt"), "oversized".padEnd(maximum + 1, "x"));
  await writeFile(join(root, "many.txt"), "token ".padEnd(4000, "a") + "\n" + "token\n".repeat(110));
  assert.deepEqual(await search({ query: "oversized" }), { matches: [], truncated: true });
  const result = await search({ query: "token" });
  assert.equal(result.truncated, true);
  assert.equal(result.matches.length, 100);
  assert.ok(result.matches.every(match => match.path === "many.txt" && match.text.length <= 1024));
  assert.deepEqual(result.matches.map(match => match.line), Array.from({ length: 100 }, (_, index) => index + 1));
});

test("walks and reads only through the selected grant and passes cancellation down", async () => {
  const controller = new AbortController();
  const calls = [];
  const fs = {
    async list({ rootId, path, signal }) {
      calls.push([rootId, path]);
      controller.abort();
      signal.throwIfAborted();
    },
    async read() { assert.fail("cancelled calls cannot read a file"); },
  };
  const search = createWorkspaceSearch({ fs, rootId: "selected" });
  await assert.rejects(search({ query: "data" }, { signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(search({ query: "data" }, { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(calls, [["selected", "."]]);
});
