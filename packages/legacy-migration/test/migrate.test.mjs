import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { generateLegacy } from "../../../test/fixtures/v2/legacy.mjs";
import { migrateLegacy } from "../src/migrate.mjs";

async function hashes(root, relative = "") {
  const output = {};
  for (const item of await readdir(join(root, relative), { withFileTypes: true })) {
    if (!relative && item.name === "v2") continue;
    const file = join(relative, item.name);
    if (item.isDirectory()) Object.assign(output, await hashes(root, file));
    else output[file] = createHash("sha256").update(await readFile(join(root, file))).digest("hex");
  }
  return output;
}

const services = { importLibrary() {}, importArchives() {}, importSettings() {} };
test("a settings-only first launch returns the published marker and restart skips import", async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = { usageAnalyticsEnabled: false };
  await writeFile(join(root, "settings.json"), JSON.stringify(settings));
  const before = await hashes(root);
  const imported = [];
  const result = await migrateLegacy(root, { ...services, importSettings(value) { imported.push(value); } });
  assert.deepEqual(imported, [settings]);
  assert.equal(result.sourceSha256, null);
  assert.equal(result.source["settings.json"], before["settings.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "v2", ".migration-v1-done.json"))), result);
  assert.deepEqual(await migrateLegacy(root, {}), result);
  assert.deepEqual(await hashes(root), before);
});

test("the completion marker is published only after the last asynchronous import", async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-barrier-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { heavy } = generateLegacy(root);
  const marker = join(heavy, "v2", ".migration-v1-done.json");
  const before = await hashes(heavy);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const migration = migrateLegacy(heavy, {
    ...services,
    async importSettings() { started.resolve(); await release.promise; },
  });
  try {
    await Promise.race([started.promise, migration]);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  } finally { release.resolve(); }
  const result = await migration;
  assert.deepEqual(JSON.parse(await readFile(marker)), result);
  assert.deepEqual(await migrateLegacy(heavy, {}), result);
  assert.deepEqual(await hashes(heavy), before);
});

test("the next Host reclaims a killed writer's lock and private snapshot", async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-kill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { heavy } = generateLegacy(root);
  const before = await hashes(heavy);
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    const { migrateLegacy } = await import(process.argv[1]);
    await migrateLegacy(process.argv[2], {
      importLibrary() { process.send("snapshot-ready"); return new Promise(() => setInterval(() => {}, 1000)); }
    });`, new URL("../src/migrate.mjs", import.meta.url).href, heavy], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    assert.deepEqual((await once(child, "message", { signal: AbortSignal.timeout(10_000) }))[0], "snapshot-ready");
    child.kill("SIGKILL");
    await exited;
    assert.equal((await migrateLegacy(heavy, services)).statistics.documents, 10);
    assert.deepEqual(await hashes(heavy), before);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; }
});
test("all three migrations retain every source hash and only run once after completion", async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const profile of Object.values(generateLegacy(root))) {
    const before = await hashes(profile);
    const marker = join(profile, "v2", ".migration-v1-done.json");
    await assert.rejects(migrateLegacy(profile, { ...services, importArchives() { throw Error("interrupted"); } }), /interrupted/);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    const result = await migrateLegacy(profile, services);
    assert.equal(result.sourceSha256, before["officedex.sqlite"]);
    assert.equal(Object.keys(result.statistics).length, 9);
    assert.deepEqual(JSON.parse(await readFile(marker)), result);
    assert.deepEqual(await migrateLegacy(profile, {}), result);
    assert.deepEqual(await hashes(profile), before);
  }
});

test("committed rows in a live legacy WAL are included without changing its database, WAL or SHM", async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-wal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { empty } = generateLegacy(root);
  const db = new DatabaseSync(join(empty, "officedex.sqlite"));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.exec("INSERT INTO tasks(id,status,updated_at) VALUES ('wal-row','completed','2026-01-01')");
    const before = await hashes(empty);
    assert.ok(before["officedex.sqlite-wal"]);
    const result = await migrateLegacy(empty, { ...services, importLibrary(rows) { assert.equal(rows.tasks[0].id, "wal-row"); } });
    assert.equal(result.statistics.tasks, 1);
    assert.deepEqual(await hashes(empty), before);
  } finally { db.close(); }
});
