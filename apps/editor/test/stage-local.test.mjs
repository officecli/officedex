import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("local staging rejects an incompatible bridge or corrupt archive and cleans up", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-stage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staging = path.join(root, "staging");
  await mkdir(staging);
  const archive = path.join(root, "bad.tar.gz");
  await writeFile(archive, "not an SDK resource archive");
  const stage = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../scripts/stage-local.mjs", import.meta.url)), ...args,
  ], { encoding: "utf8", env: { ...process.env, TMPDIR: staging, TMP: staging, TEMP: staging, OFFICEDEX_EDITOR_DIST: root,
    OFFICEDEX_EDITOR_PACKAGE: "@example/editor", OFFICEDEX_EDITOR_RESOURCES_URL: "" } });
  const manifest = version => writeFile(path.join(root, "release.json"),
    JSON.stringify({ page: { package: "@example/editor", version } }));
  await manifest("0.3.0-rc.1");
  assert.match(stage(archive).stderr, /Expected a locally built rc.22 editor/);
  await manifest("0.3.0-rc.22");
  assert.match(stage().stderr, /OFFICEDEX_EDITOR_RESOURCES_URL/);
  assert.match(stage("--smoke", archive).stderr, /SHA-256 mismatch/);
  assert.match(stage(root).stderr, /regular resource archive/);
  assert.deepEqual(await readdir(staging), []);
});
