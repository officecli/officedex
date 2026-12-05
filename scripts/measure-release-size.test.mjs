import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { measureBundle, measureDistribution } from "./measure-release-size.mjs";

test("measures the installed payload once per inode and leaves symlink targets alone", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "OfficeDex.app");
  const runtime = path.join(app, "Contents/Resources/runtime");
  await mkdir(runtime, { recursive: true });
  const binary = path.join(runtime, "node");
  await writeFile(binary, "12345");
  await link(binary, path.join(runtime, "alias"));
  await symlink(root, path.join(runtime, "outside"), process.platform === "win32" ? "junction" : "dir");
  const result = await measureBundle(app);
  assert.equal(result.bytes, 5);
  assert.equal(result.files, 2);
  assert.equal(result.symlinks, 1);
  assert.equal(result.groups["Contents/Resources/runtime"], 5);
  assert.deepEqual(result.standaloneNode, [path.relative(app, binary)]);

  const previous = path.join(root, "previous.zip");
  const current = path.join(root, "current.zip");
  await writeFile(previous, Buffer.alloc(100));
  await writeFile(current, Buffer.alloc(120));
  const report = await measureDistribution({ "previous-app": app, app, "previous-zip": previous, zip: current });
  assert.equal(report.installedGrowth, 0);
  assert.equal(report.needsGrowthReview, true);
  assert.equal(report.belowReference, true);
  assert.match(report.current.zip.sha256, /^[0-9a-f]{64}$/);
});
