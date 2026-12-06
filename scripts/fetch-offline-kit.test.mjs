import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fetchKit, pinnedManifest, targets, version } from "./fetch-offline-kit.mjs";

test("fetch each pinned archive, validate the cache, and reject a corrupt repair", async t => {
  const content = Buffer.from("synthetic kit fixture");
  const lock = { format: 1, version, artifacts: {} };
  for (const target of targets) {
    lock.artifacts[target] = { file: `officesdk-core-runtime-${version}-${target}.tar.gz`,
      size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  }
  assert.throws(() => pinnedManifest({ ...lock, artifacts: {} }), /Missing or invalid/);
  assert.throws(() => pinnedManifest({ ...lock, version: "wrong" }), /release identity/);
  for (const invalid of [{ sha256: "bad" }, { size: 0 }, { file: "wrong.tar.gz" }]) {
    const copy = structuredClone(lock);
    Object.assign(copy.artifacts[targets[0]], invalid);
    assert.throws(() => pinnedManifest(copy), /Missing or invalid/);
  }
  let served = content;
  let status = 200;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.statusCode = status;
    res.end(req.url.endsWith("/release.json") ? JSON.stringify(lock) : served);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cache = await mkdtemp(join(tmpdir(), "officedex-kit-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const env = { OFFLINE_KIT_CACHE_DIR: cache, OFFLINE_KIT_RELEASE_URL: base };
  const scoped = structuredClone(lock);
  delete scoped.artifacts["x86_64-pc-windows-msvc"];
  assert.deepEqual(pinnedManifest(scoped), scoped);
  delete scoped.artifacts["aarch64-pc-windows-msvc"];
  assert.throws(() => pinnedManifest(scoped), /aarch64-pc-windows-msvc/);
  await assert.rejects(fetchKit("aarch64-pc-windows-msvc", scoped, env), /aarch64-pc-windows-msvc/);
  assert.equal(requests.length, 0);
  await assert.rejects(fetchKit("unknown", lock, env), /Unsupported/);
  for (const target of targets) {
    const archive = await fetchKit(target, target.endsWith("-darwin") ? scoped : lock, env);
    assert.deepEqual(await readFile(archive), content);
    assert.equal(requests.at(-1), `/v${version}/${lock.artifacts[target].file}`);
    assert.equal(await fetchKit(target, lock, env), archive);
  }
  assert.equal(requests.length, targets.length);
  const target = targets[0];
  const cacheOnly = { OFFLINE_KIT_CACHE_DIR: cache };
  const archive = await fetchKit(target, lock, cacheOnly);
  await writeFile(archive, Buffer.alloc(content.length));
  await assert.rejects(fetchKit(target, lock, cacheOnly), /OFFLINE_KIT_RELEASE_URL/);
  served = Buffer.alloc(content.length, 1);
  await assert.rejects(fetchKit(target, lock, env), /does not match/);
  served = Buffer.alloc(content.length + 1);
  await assert.rejects(fetchKit(target, lock, env), /exceeds pinned size/);
  served = Buffer.alloc(1);
  await assert.rejects(fetchKit(target, lock, env), /does not match/);
  status = 404;
  await assert.rejects(fetchKit(target, lock, env), /HTTP 404/);
  status = 200;
  assert.ok(!(await readdir(dirname(archive))).some(name => name.startsWith(".download-")));
  served = content;
  await fetchKit(target, lock, { ...env, OFFLINE_KIT_DIST_URL: base });
  assert.equal(requests.at(-1), `/releases/${version}/${lock.artifacts[target].file}`);
  assert.deepEqual(await readFile(archive), content);
  const cli = join(cache, "fetch-offline-kit.mjs");
  await copyFile(new URL("./fetch-offline-kit.mjs", import.meta.url), cli);
  const run = args => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env,
    ...env, OFFLINE_KIT_DIST_URL: base, OFFLINE_KIT_CACHE_DIR: join(cache, "cli-cache") } });
  const { stdout } = await run(["--print-lock"]);
  assert.deepEqual(JSON.parse(stdout), lock);
  await writeFile(join(cache, "offline-kit.lock.json"), stdout);
  const downloaded = await run(["--target", target]);
  assert.deepEqual(await readFile(downloaded.stdout.trim()), content);
});
