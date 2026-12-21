import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { generateSigningKey, keyIdOf, readBakedPublicKey, verifyManifest } from "./manifest-signing.mjs";
import { publishUpdateChannel } from "./publish-update-channel.mjs";
import { generateV2UpdateChannel } from "./v2-update-channel.mjs";

const script = fileURLToPath(new URL("./publish-update-channel.mjs", import.meta.url));

// Every test signs with a throwaway dev key and tells the script to trust it
// (--public-key), the way a dev build made with
// `-X main.appUpdateManifestPublicKey=...` would. The release key never
// leaves ~/.officedex-signing and is not needed here.
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "officedex-publish-"));
  const zip = path.join(root, "OfficeDex-v1.0.1-darwin-arm64.zip");
  await writeFile(zip, "zip-bytes");
  const dist = path.join(root, "officedex-dist");
  await mkdir(dist, { recursive: true });
  await writeFile(path.join(dist, "manifest.json"), `${JSON.stringify({
    version: "0.5.43",
    assets: {},
  }, null, 2)}\n`);
  const { privateKeyPem, publicKeyBase64 } = generateSigningKey();
  const keyFile = path.join(root, "dev-manifest-key.pem");
  await writeFile(keyFile, privateKeyPem, { mode: 0o600 });
  const keyArgs = ["--signing-key", keyFile, "--public-key", publicKeyBase64];
  return { root, zip, dist, keyFile, publicKey: publicKeyBase64, keyArgs };
}

function run(args, env = process.env) {
  // A developer's real signing key must never leak into these tests.
  const isolated = { ...env, OFFICEDEX_MANIFEST_SIGNING_KEY: path.join(os.tmpdir(), "officedex-publish-test-no-such-key.pem") };
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: isolated });
}

async function readSigned(dir, publicKey) {
  const manifestText = await readFile(path.join(dir, "manifest.json"), "utf8");
  const sigText = await readFile(path.join(dir, "manifest.json.sig"), "utf8");
  verifyManifest(manifestText, sigText, publicKey);
  return { manifest: JSON.parse(manifestText), signature: JSON.parse(sigText) };
}

test("the legacy 1.0 channel writes channels/1.0 with a signature and leaves the root manifest alone", async () => {
  const { zip, dist, publicKey, keyArgs } = await setup();
  const result = run([
    "--channel", "1.0",
    "--version", "1.0.1",
    "--darwin-arm64", zip,
    "--dist", dist,
    "--target", "dist",
    ...keyArgs,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const { manifest: channel, signature } = await readSigned(path.join(dist, "channels/1.0"), publicKey);
  assert.equal(channel.version, "1.0.1");
  assert.ok(channel.assets["darwin-arm64"]);
  assert.equal(channel.assets["darwin-amd64"], undefined);
  assert.equal(signature.keyId, keyIdOf(publicKey));
  // The archived copy carries its signature too.
  const archived = await readFile(path.join(dist, "channels/1.0/archive/manifest-v1.0.1.json"), "utf8");
  verifyManifest(archived, await readFile(path.join(dist, "channels/1.0/archive/manifest-v1.0.1.json.sig"), "utf8"), publicKey);
  const production = JSON.parse(await readFile(path.join(dist, "manifest.json"), "utf8"));
  assert.equal(production.version, "0.5.43");
  await assert.rejects(readFile(path.join(dist, "manifest.json.sig")), "stable manifest must stay untouched");
});

test("same version merges a second arch into the 1.0 manifest and re-signs it", async () => {
  const { root, zip, dist, publicKey, keyArgs } = await setup();
  const intel = path.join(root, "OfficeDex-v1.0.1-darwin-amd64.zip");
  await writeFile(intel, "intel-zip");
  const first = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--target", "dist", ...keyArgs]);
  assert.equal(first.status, 0, first.stderr);
  const second = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-amd64", intel, "--dist", dist, "--target", "dist", ...keyArgs]);
  assert.equal(second.status, 0, second.stderr);
  const { manifest: channel } = await readSigned(path.join(dist, "channels/1.0"), publicKey);
  assert.ok(channel.assets["darwin-arm64"]);
  assert.ok(channel.assets["darwin-amd64"]);
});

test("--dry-run signs the manifest locally and uploads nothing", async () => {
  const { root, zip, dist, publicKey, keyArgs } = await setup();
  const outDir = path.join(root, "dry-run");
  const env = { ...process.env, OBS_ACCESS_KEY_ID: "", OBS_SECRET_ACCESS_KEY: "", OBS_CREDENTIALS_FILE: path.join(root, "missing.env") };
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--dry-run", "--out-dir", outDir, ...keyArgs], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Dry run: wrote .*manifest\.json and .*manifest\.json\.sig/);
  const { manifest, signature } = await readSigned(outDir, publicKey);
  assert.equal(manifest.version, "1.0.1");
  assert.match(manifest.assets["darwin-arm64"].url, /^https:\/\/aichatoffice-test\.obs\.cn-north-4\.myhuaweicloud\.com\/officedex\/releases\/download\/v1\.0\.1\//);
  assert.equal(manifest.assets["darwin-arm64"].sha256.length, 64);
  assert.equal(signature.format, "officedex-manifest-signature");
  assert.equal(signature.algorithm, "ed25519");
  // No credentials were needed and officedex-dist was not touched.
  await assert.rejects(readFile(path.join(dist, "channels/1.0/manifest.json"), "utf8"));
});

test("refuses to publish without a signing key, before writing anything", async () => {
  const { zip, dist, publicKey } = await setup();
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--target", "dist", "--public-key", publicKey]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /manifest signing key not found/);
  await assert.rejects(readFile(path.join(dist, "channels/1.0/manifest.json"), "utf8"));
});

test("refuses a signing key that clients do not trust", async () => {
  const { zip, dist, keyFile } = await setup();
  const other = generateSigningKey().publicKeyBase64;
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--target", "dist", "--signing-key", keyFile, "--public-key", other]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the key clients trust/);
  await assert.rejects(readFile(path.join(dist, "channels/1.0/manifest.json"), "utf8"));
});

test("without --public-key the publisher uses the Host release key", async () => {
  const { zip, dist, keyFile } = await setup();
  const baked = readBakedPublicKey();
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--target", "dist", "--signing-key", keyFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`\\(${keyIdOf(baked)} from Host release identity\\)`));
});

test("stable publishes a signed root manifest with GitHub Release asset URLs", async () => {
  const { zip, dist, publicKey, keyArgs } = await setup();
  const result = run(["--channel", "stable", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, ...keyArgs]);
  assert.equal(result.status, 0, result.stderr);
  const { manifest, signature } = await readSigned(dist, publicKey);
  assert.equal(manifest.version, "1.0.1");
  assert.equal(
    manifest.assets["darwin-arm64"].url,
    "https://github.com/officecli/officedex/releases/download/v1.0.1/OfficeDex-v1.0.1-darwin-arm64.zip",
  );
  assert.equal(signature.keyId, keyIdOf(publicKey));
  const archived = await readFile(path.join(dist, "archive/manifest-v1.0.1.json"), "utf8");
  verifyManifest(archived, await readFile(path.join(dist, "archive/manifest-v1.0.1.json.sig"), "utf8"), publicKey);
  // The legacy channel directory is never touched by a stable publish.
  await assert.rejects(readFile(path.join(dist, "channels/1.0/manifest.json"), "utf8"));
});

test("stable rejects a pre-release suffix", () => {
  const result = run(["--channel", "stable", "--version", "1.0.0-beta.1", "--darwin-arm64", "missing.zip"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /channel stable requires a plain version x\.y\.z/);
});

test("1.0 publishes to OBS by default and stops before uploading without credentials", async () => {
  const { root, zip, dist, keyArgs } = await setup();
  const env = { ...process.env, OBS_ACCESS_KEY_ID: "", OBS_SECRET_ACCESS_KEY: "", OBS_CREDENTIALS_FILE: path.join(root, "missing.env") };
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--bridge-dist", ...keyArgs], env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /OBS credentials not found/);
  // Nothing reached officedex-dist either: the bridge is written only after OBS succeeds.
  await assert.rejects(readFile(path.join(dist, "channels/1.0/manifest.json"), "utf8"));
});

test("--bridge-dist only applies to an OBS publish", async () => {
  const { zip, dist, keyArgs } = await setup();
  const result = run(["--channel", "1.0", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--target", "dist", "--bridge-dist", ...keyArgs]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--bridge-dist only applies to --target obs/);
});

test("the stable channel is never published to OBS", async () => {
  const { zip, keyArgs } = await setup();
  const result = run(["--channel", "stable", "--version", "0.6.10", "--darwin-arm64", zip, "--target", "obs", ...keyArgs]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not published to OBS/);
});

test("beta publishes a signed isolated manifest without touching stable or legacy", async () => {
  const { zip, dist, publicKey, keyArgs } = await setup();
  const before = await readFile(path.join(dist, "manifest.json"), "utf8");
  const legacy = path.join(dist, "channels/1.0");
  await mkdir(legacy, {recursive:true});
  await writeFile(path.join(legacy, "manifest.json"), "frozen");
  const result = run(["--channel", "beta", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, ...keyArgs]);
  assert.equal(result.status, 0, result.stderr);
  const {manifest} = await readSigned(path.join(dist, "channels/beta"), publicKey);
  assert.match(manifest.assets["darwin-arm64"].url, /^https:\/\/github.com\/officecli\/officedex\/releases\/download/);
  assert.equal(await readFile(path.join(dist, "manifest.json"), "utf8"), before);
  assert.equal(await readFile(path.join(legacy, "manifest.json"), "utf8"), "frozen");
});

test("channel commit refuses an existing index without changing or unstaging it", async () => {
  const { zip, dist, keyArgs } = await setup();
  const git = (...args) => {
    const result = spawnSync("git", args, {cwd:dist, encoding:"utf8"});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-q");
  await writeFile(path.join(dist, "unrelated.txt"), "keep staged");
  git("add", "unrelated.txt");
  const result = run(["--channel", "beta", "--version", "1.0.1", "--darwin-arm64", zip, "--dist", dist, "--commit", ...keyArgs]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /has staged changes/);
  assert.equal(git("diff", "--cached", "--name-only").trim(), "unrelated.txt");
  await assert.rejects(readFile(path.join(dist, "channels/beta/manifest.json")));
});

async function setupV2(t) {
  const { root, dist, keyFile, publicKey, keyArgs } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const assetsDir = path.join(root, "assets");
  await mkdir(assetsDir);
  const names = ["mac-arm64.zip", "mac-x64.zip", "mac-arm64.dmg", "mac-x64.dmg", "win-x64.exe"]
    .map(suffix => `OfficeDex-2.0.0-${suffix}`);
  for (const name of names) await writeFile(path.join(assetsDir, name), `release fixture ${name}`);

  const args = ["--assets-dir", assetsDir, "--version", "2.0.0", "--channel", "beta", "--dist", dist];
  const feed = path.join(dist, "channels", "beta");
  const events = [];
  const remote = new Map();
  function asset(file) {
    const bytes = readFileSync(file);
    return { name: path.basename(file), state: "uploaded", size: bytes.length,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  }
  function github(command, argv) {
    assert.equal(command, "gh");
    events.push(argv);
    assert.throws(() => readFileSync(path.join(feed, "manifest.json")), { code: "ENOENT" });
    assert.throws(() => readFileSync(path.join(feed, "latest.yml")), { code: "ENOENT" });
    if (argv[0] === "api" && argv.at(-1).endsWith("/tags/v2.0.0")) {
      return JSON.stringify({ id: 123, tag_name: "v2.0.0", draft: false, prerelease: true });
    }
    if (argv[0] === "api" && argv.at(-1).endsWith("/123/assets")) return JSON.stringify([[...remote.values()]]);
    assert.deepEqual(argv.slice(0, 5), ["release", "upload", "v2.0.0", "--repo", "github.com/officecli/officedex"]);
    assert.equal(argv[5], "--");
    for (const file of argv.slice(6)) {
      assert.notEqual(path.dirname(file), assetsDir, "upload reads the preflight snapshot");
      const item = asset(file);
      remote.set(item.name, item);
    }
    return "";
  }
  async function generate(options) {
    // Exercise the real writer with a fixture key, while injecting only the
    // credentials and network boundary in publication tests.
    const result = await generateV2UpdateChannel({ ...options, signingKey: keyFile, publicKey, dryRun: true });
    return { ...result, files: result.files.filter(file => path.basename(file) !== "public-key.txt") };
  }
  const publish = (extra = [], overrides = {}) => publishUpdateChannel(
    [process.execPath, script, ...args, ...extra], { env: {}, github, generate, ...overrides },
  );
  return { root, dist, assetsDir, publicKey, keyArgs, args, names, feed, events, remote, asset, generate, publish };
}

test("v2 CLI dry run generates the real signed manifest and both updater feeds", async t => {
  const { root, args, keyArgs, feed, publicKey } = await setupV2(t);
  const out = path.join(root, "dry");
  const result = run([...args, ...keyArgs, "--dry-run", "--out-dir", out]);
  assert.equal(result.status, 0, result.stderr);
  const dir = path.join(out, "dry-run", "channels", "beta");
  const { manifest } = await readSigned(dir, publicKey);
  assert.equal(manifest.version, "2.0.0");
  assert.match(await readFile(path.join(dir, "latest-mac.yml"), "utf8"), /OfficeDex-2\.0\.0-mac-arm64\.zip/);
  assert.match(await readFile(path.join(dir, "latest.yml"), "utf8"), /OfficeDex-2\.0\.0-win-x64\.exe/);
  await assert.rejects(readFile(path.join(feed, "manifest.json")), { code: "ENOENT" });
});

test("v2 verifies existing assets, uploads only missing ones, then writes both beta feeds", async t => {
  const { dist, assetsDir, publicKey, names, feed, events, remote, asset, publish } = await setupV2(t);
  remote.set(names[0], asset(path.join(assetsDir, names[0])));
  await publish();
  assert.equal(events.length, 4);
  assert.deepEqual(events[2].slice(6).map(file => path.basename(file)).sort(), names.slice(1).sort());
  const { manifest } = await readSigned(feed, publicKey);
  assert.equal(manifest.version, "2.0.0");
  assert.match(await readFile(path.join(feed, "latest-mac.yml"), "utf8"), /mac-x64\.dmg/);
  assert.match(await readFile(path.join(feed, "latest.yml"), "utf8"), /win-x64\.exe/);
  assert.equal(JSON.parse(await readFile(path.join(dist, "manifest.json"))).version, "0.5.43");
  const archive = path.join(feed, "archive", "manifest-v2.0.0.json");
  verifyManifest(await readFile(archive), await readFile(`${archive}.sig`), publicKey);
});

test("v2 preflights the destination and a changed final asset before calling GitHub", async t => {
  const { assetsDir, feed, events, names, generate, publish } = await setupV2(t);
  await mkdir(path.join(feed, "latest.yml"), { recursive: true });
  await assert.rejects(publish(), /Invalid publication destination.*latest\.yml/);
  await rm(path.join(feed, "latest.yml"), { recursive: true });
  await assert.rejects(publish([], {
    async generate(options) {
      const result = await generate(options);
      await writeFile(path.join(assetsDir, names.at(-1)), "changed fixture");
      return result;
    },
  }), /Release asset changed during preflight/);
  assert.deepEqual(events, []);
});

test("v2 leaves feeds untouched if GitHub reports a conflicting or incomplete release", async t => {
  const { assetsDir, feed, events, names, remote, asset, publish } = await setupV2(t);
  remote.set(names.at(-1), { ...asset(path.join(assetsDir, names.at(-1))), digest: "sha256:wrong" });
  await assert.rejects(publish(), /GitHub release asset does not match/);
  assert.equal(events.length, 2);
  remote.clear();
  let reads = 0;
  await assert.rejects(publish([], {
    github(_command, argv) {
      if (argv.at(-1).endsWith("/tags/v2.0.0")) {
        return JSON.stringify({ id: 123, tag_name: "v2.0.0", draft: false, prerelease: true });
      }
      if (argv[0] === "api") {
        reads++;
        return "[[]]";
      }
      assert.equal(argv[1], "upload");
      return "";
    },
  }), /GitHub release asset does not match/);
  assert.equal(reads, 2);
  for (const name of ["manifest.json", "manifest.json.sig", "latest-mac.yml", "latest.yml"]) {
    await assert.rejects(readFile(path.join(feed, name)), { code: "ENOENT" });
  }
});

test("v2 --skip-windows publishes macOS feeds without requiring Windows assets", async t => {
  const { assetsDir, publicKey, names, feed, events, publish } = await setupV2(t);
  await rm(path.join(assetsDir, names.find(name => name.endsWith(".exe"))));
  await publish(["--skip-windows"]);
  const macNames = names.filter(name => !name.endsWith(".exe"));
  assert.equal(events.length, 4);
  assert.deepEqual(events[2].slice(6).map(file => path.basename(file)).sort(), macNames.sort());
  const { manifest } = await readSigned(feed, publicKey);
  assert.equal(manifest.version, "2.0.0");
  assert.deepEqual(Object.keys(manifest.assets).sort(), ["darwin-amd64", "darwin-arm64"]);
  assert.match(await readFile(path.join(feed, "latest-mac.yml"), "utf8"), /mac-arm64\.zip/);
  await assert.rejects(readFile(path.join(feed, "latest.yml")), { code: "ENOENT" });
});
