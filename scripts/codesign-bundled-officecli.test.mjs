import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  DEFAULT_NODE_ENTITLEMENTS,
  buildBundledSigningPlan,
  buildCodesignTargets,
  buildNotarizationSigningPlan,
} from "./codesign-bundled-officecli.mjs";

test("signs bundled OfficeCLI before the outer app", () => {
  const app = path.join("build", "bin", "OfficeDex.app");
  const officecli = path.join(app, "Contents", "Resources", "officecli", "officecli");
  const mainExecutable = path.join(app, "Contents", "MacOS", "officedex");
  assert.deepEqual(buildNotarizationSigningPlan({ app, binaries: [officecli, mainExecutable] }), [
    { target: officecli, entitlements: null, bundle: false },
    { target: mainExecutable, entitlements: null, bundle: false },
    { target: app, entitlements: null, refreshRuntimeManifest: false, bundle: true },
  ]);
});

test("assigns node JIT entitlements only under mop-runtime", () => {
  const app = path.join("build", "bin", "OfficeDex.app");
  const node = path.join(app, "Contents", "Resources", "mop-runtime", "bin", "node");
  const mopConvert = path.join(app, "Contents", "Resources", "presentation", "tools", "bin", "mop-convert");
  const officecli = path.join(app, "Contents", "Resources", "officecli", "officecli");
  const mainExecutable = path.join(app, "Contents", "MacOS", "officedex");
  const plan = buildNotarizationSigningPlan({
    app,
    binaries: [node, mopConvert, officecli, mainExecutable],
  });
  const byTarget = Object.fromEntries(plan.map((item) => [item.target, item.entitlements]));
  assert.equal(byTarget[node], DEFAULT_NODE_ENTITLEMENTS);
  assert.equal(byTarget[mopConvert], null);
  assert.equal(byTarget[officecli], null);
  assert.equal(byTarget[mainExecutable], null);
  assert.equal(byTarget[app], null);
});

test("builds the OfficeCLI and app signing targets", () => {
  const app = path.join("build", "bin", "OfficeDex.app");
  assert.deepEqual(buildCodesignTargets({ app, binaryName: "officecli" }), [
    path.join(app, "Contents", "Resources", "officecli", "officecli"),
    app,
  ]);
});

test("Wails signs OfficeCLI exactly once before re-sealing the app", () => {
  const app = path.join("build", "bin", "OfficeDex.app");
  const officecli = path.join(app, "Contents", "Resources", "officecli", "officecli");
  assert.deepEqual(buildBundledSigningPlan({ app }).map(item => item.target), [officecli, app]);
});

test("v2 signs the Kit and OfficeCLI individually with hardened runtime before sealing", () => {
  const app = path.join("dist", "mac", "OfficeDex.app");
  const resources = path.join(app, "Contents", "Resources");
  const plan = buildBundledSigningPlan({ app, layout: "v2", identity: "release-identity", entitlements: "app.plist" });
  assert.deepEqual(plan.map(item => item.target), [
    path.join(resources, "officecli", "officecli"),
    path.join(resources, "offline-kit", "offline-kit-runtime"),
    path.join(resources, "offline-kit", "compose-worker"),
    app,
  ]);
  for (const { target, args } of plan) {
    assert.deepEqual(args.slice(0, 6), ["--force", "--sign", "release-identity", "--options", "runtime", "--timestamp"]);
    assert.equal(args.at(-1), target);
    assert.ok(!args.includes("--deep"));
  }
  assert.deepEqual(plan.map(item => item.args.includes("--entitlements")), [true, false, false, true]);
});

test("macOS signs real inner executables and preserves the existing v2 app entitlements", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codesign-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "OfficeDex.app");
  const resources = path.join(app, "Contents", "Resources");
  const [officecli, kit, worker] = buildCodesignTargets({ app, layout: "v2" });
  const main = path.join(app, "Contents", "MacOS", "OfficeDex");
  for (const binary of [officecli, kit, worker, main]) {
    await mkdir(path.dirname(binary), { recursive: true });
    await cp("/usr/bin/true", binary);
  }
  await writeFile(path.join(resources, "app.asar"), "test archive marker\n");
  await writeFile(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.wails.OfficeDex</string>
<key>CFBundleExecutable</key><string>OfficeDex</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const entitlements = path.join(root, "app.plist");
  await writeFile(entitlements, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
</dict></plist>`);

  const exec = promisify(execFile);
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", entitlements, app]);
  const script = fileURLToPath(new URL("./codesign-bundled-officecli.mjs", import.meta.url));
  await exec(process.execPath, [script, "--app", app]);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  for (const binary of [officecli, kit, worker]) {
    await exec("/usr/bin/codesign", ["--verify", "--strict", binary]);
    const { stderr } = await exec("/usr/bin/codesign", ["-dv", "--verbose=4", binary]);
    assert.match(stderr, /flags=0x[0-9a-f]+\([^)]*\bruntime\b/);
  }
  const { stdout } = await exec("/usr/bin/codesign", ["-d", "--entitlements", "-", app]);
  assert.match(stdout, /com\.apple\.security\.cs\.allow-jit/);
});

test("local ad-hoc app signing disables library validation for bundled FFI", async () => {
  const plist = await readFile(path.join(process.cwd(), "build", "darwin", "local-entitlements.plist"), "utf8");
  assert.match(plist, /com\.apple\.security\.cs\.disable-library-validation/);
  assert.match(plist, /<true\s*\/>/);
});
