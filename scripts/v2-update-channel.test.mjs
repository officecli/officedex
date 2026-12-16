import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createUpdates, releaseUpdateKey, updateManifestUrls } from "../apps/host/src/updates.mjs";
import { generateSigningKey, readBakedPublicKey, verifyManifest } from "./manifest-signing.mjs";
import { generateV2UpdateChannel } from "./v2-update-channel.mjs";

const script = fileURLToPath(new URL("./v2-update-channel.mjs", import.meta.url));
const requirePackaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
const { findFile, parseUpdateInfo, resolveFiles } = requirePackaging("electron-updater/out/providers/Provider");
const { MacUpdater } = requirePackaging("electron-updater/out/MacUpdater");
const version = "2.3.4";
const publishedAt = "2026-01-02T03:04:05.000Z";
const base = `https://github.com/officecli/officedex/releases/download/v${version}/`;
const name = (suffix, ver = version) => `OfficeDex-${ver}-${suffix}`;
const required = ["mac-x64.zip", "mac-arm64.zip", "mac-x64.dmg", "mac-arm64.dmg", "win-x64.exe"];

async function fixture(t, suffixes = required) {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-v2-update-channel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assetsDir = path.join(root, "assets");
  const outDir = path.join(root, "out");
  await mkdir(assetsDir);
  const inputs = new Map();
  async function add(filename, body = Buffer.from(`release fixture for ${filename}\0\n`)) {
    inputs.set(filename, body);
    await writeFile(path.join(assetsDir, filename), body);
  }
  for (const suffix of suffixes) await add(name(suffix));
  const { privateKeyPem, publicKeyBase64 } = generateSigningKey();
  const signingKey = path.join(root, "test-key.pem");
  await writeFile(signingKey, privateKeyPem, { mode: 0o600 });
  const options = { assetsDir, outDir, version, publishedAt, env: {}, dryRun: true, signingKey, publicKey: publicKeyBase64 };
  return { root, assetsDir, outDir, inputs, add, options };
}

async function signedRelease(directory, publicKey) {
  const manifest = await readFile(path.join(directory, "manifest.json"));
  const signature = await readFile(path.join(directory, "manifest.json.sig"), "utf8");
  assert.equal(verifyManifest(manifest, signature, publicKey), true);
  return { manifest, signature, release: JSON.parse(manifest) };
}

async function metadata(directory, file) {
  const data = await readFile(path.join(directory, file), "utf8");
  return parseUpdateInfo(data, file, new URL(file, "https://updates.example.invalid/"));
}

function checksums(input) {
  return {
    size: input.length,
    sha256: createHash("sha256").update(input).digest("hex"),
    sha512: createHash("sha512").update(input).digest("base64"),
  };
}

test("accepts 1.1+ releases for both feed formats while keeping 1.0 on its legacy path", async t => {
  const { options, add } = await fixture(t, []);
  await assert.rejects(generateV2UpdateChannel({ ...options, version: "1.0.36" }), /dual-channel release/);
  for (const releaseVersion of ["1.1.0", "1.1.1", "1.2.0"]) {
    for (const suffix of required) await add(name(suffix, releaseVersion));
    const { output } = await generateV2UpdateChannel({
      ...options, version: releaseVersion, outDir: path.join(options.outDir, releaseVersion),
    });
    assert.equal((await signedRelease(output, options.publicKey)).release.version, releaseVersion);
    assert.equal((await metadata(output, "latest-mac.yml")).version, releaseVersion);
    assert.equal((await metadata(output, "latest.yml")).version, releaseVersion);
  }
});

test("signs both channels' legacy manifest and emits architecture-safe electron-updater metadata", async t => {
  const { root, options, inputs, add } = await fixture(t, [...required, "win-arm64.exe"]);
  await add(name("mac-arm64.zip", "2.0.0"));
  const notes = "Release notes for both platforms.";
  const generated = await generateV2UpdateChannel({ ...options, channel: "beta", mandatory: true, minSupportedVersion: "1.0.20", notes });
  assert.deepEqual(generated.missing, []);
  assert.equal(generated.output, path.join(options.outDir, "dry-run"));
  assert.deepEqual(await readdir(generated.output), ["channels"]);
  const dir = path.join(generated.output, "channels", "beta");
  assert.deepEqual((await readdir(dir)).sort(), ["latest-mac.yml", "latest.yml", "manifest.json", "manifest.json.sig", "public-key.txt"]);
  assert.equal((await readFile(path.join(dir, "public-key.txt"), "utf8")).trim(), options.publicKey);
  const { manifest, signature, release } = await signedRelease(dir, options.publicKey);
  assert.deepEqual({ ...release, assets: undefined }, {
    version, notes, minSupportedVersion: "1.0.20", mandatory: true, publishedAt, assets: undefined,
  });
  const legacy = {
    "darwin-amd64": name("mac-x64.zip"), "darwin-arm64": name("mac-arm64.zip"),
    "windows-amd64": name("win-x64.exe"), "windows-arm64": name("win-arm64.exe"),
  };
  assert.deepEqual(release.assets, Object.fromEntries(Object.entries(legacy).map(([slot, filename]) => {
    const { size, sha256 } = checksums(inputs.get(filename));
    return [slot, { size, sha256, url: base + filename }];
  })));
  assert.throws(() => verifyManifest(Buffer.concat([manifest, Buffer.from("\n")]), signature, options.publicKey));

  const feed = new URL(".", updateManifestUrls.beta);
  const mac = await metadata(dir, "latest-mac.yml");
  const win = await metadata(dir, "latest.yml");
  for (const [info, suffixes] of [[mac, required.slice(0, 4)], [win, ["win-x64.exe", "win-arm64.exe"]]]) {
    assert.equal(info.version, version);
    assert.equal(info.releaseDate, publishedAt);
    assert.deepEqual(info.files, suffixes.map(suffix => {
      const filename = name(suffix);
      const { sha512, size } = checksums(inputs.get(filename));
      return { url: base + filename, sha512, size };
    }));
    assert.equal(info.path, info.files[0].url);
    assert.equal(info.sha512, info.files[0].sha512);
  }
  const macFiles = resolveFiles(mac, feed);
  assert.equal(findFile(MacUpdater.filterFilesForArch(macFiles, false), "zip").url.href, release.assets["darwin-amd64"].url);
  assert.equal(findFile(MacUpdater.filterFilesForArch(macFiles, true), "zip").url.href, release.assets["darwin-arm64"].url);
  assert.equal(findFile(resolveFiles(win, feed), "exe").url.href, release.assets[process.arch === "arm64" ? "windows-arm64" : "windows-amd64"].url);

  const userData = path.join(root, "user-data");
  await mkdir(userData);
  await writeFile(path.join(userData, "settings.json"), '{"updateChannel":"beta"}');
  const updates = createUpdates(userData, {
    currentVersion: "1.0.19", publicKey: options.publicKey,
    fetch: async url => {
      assert.ok(url === updateManifestUrls.beta || url === `${updateManifestUrls.beta}.sig`);
      return new Response(url.endsWith(".sig") ? signature : manifest);
    },
  });
  const result = await updates.route({ method: "POST", pathname: "/v1/update/check" });
  assert.equal(result.status, 200);
  assert.equal(result.body.mandatory, true);
  assert.deepEqual(result.body.release, release);
});

test("CLI dry-run writes an isolated partial feed and derives metadata from staged bytes", async t => {
  const { outDir, assetsDir } = await fixture(t, ["mac-arm64.zip", "mac-arm64.dmg"]);
  const run = spawnSync(process.execPath, [script, "--version", `v${version}`, "--assets-dir", assetsDir, "--out-dir", outDir,
    "--asset-base-url", "https://releases.example.invalid/custom", "--dry-run"], {
    encoding: "utf8", env: { ...process.env, OFFICEDEX_MANIFEST_SIGNING_KEY: path.join(assetsDir, "absent.pem") },
  });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  const dir = path.join(outDir, "dry-run");
  assert.deepEqual(result.missing, ["mac:x64:zip", "mac:x64:dmg", "win:x64:exe"]);
  assert.deepEqual((await readdir(dir)).sort(), ["latest-mac.yml", "manifest.json", "manifest.json.sig", "public-key.txt"]);
  const { release } = await signedRelease(dir, result.publicKey);
  assert.deepEqual(Object.keys(release.assets), ["darwin-arm64"]);
  assert.equal((await metadata(dir, "latest-mac.yml")).path, `https://releases.example.invalid/custom/${name("mac-arm64.zip")}`);
});

test("release mode requires all production assets and refuses a public key override or fixture key", async t => {
  const { options, add, outDir } = await fixture(t, ["mac-arm64.zip"]);
  const release = { ...options, dryRun: false, publicKey: undefined };
  await assert.rejects(generateV2UpdateChannel(release), /Incomplete v2 release.*mac:x64:zip.*win:x64:exe/);
  for (const suffix of required.filter(suffix => suffix !== "mac-arm64.zip")) await add(name(suffix));
  await assert.rejects(generateV2UpdateChannel({ ...release, publicKey: options.publicKey }), /only allowed with --dry-run/);
  await assert.rejects(generateV2UpdateChannel(release), /does not match the trusted public key/);
  await assert.rejects(readdir(outDir), { code: "ENOENT" });
  assert.equal(readBakedPublicKey(), releaseUpdateKey);
});

test("rejects ambiguous or wrong-platform artifacts before writing metadata", async t => {
  const { options, add, assetsDir, outDir } = await fixture(t);
  const duplicate = name("darwin-amd64.zip");
  await add(duplicate);
  await assert.rejects(generateV2UpdateChannel(options), /Multiple artifacts for mac:x64:zip/);
  await rm(path.join(assetsDir, duplicate));
  await add(name("windows-amd64.zip"));
  await assert.rejects(generateV2UpdateChannel(options), /Unexpected staged release artifact/);
  await assert.rejects(readdir(outDir), { code: "ENOENT" });
});

test("checks asset origin, concrete files and output collisions", async t => {
  const { options, assetsDir } = await fixture(t);
  for (const assetBaseUrl of ["http://updates.invalid/", "https://user:pass@updates.invalid/", "https://updates.invalid/?a=1", "https://updates.invalid/arm64/"]) {
    await assert.rejects(generateV2UpdateChannel({ ...options, assetBaseUrl }), /asset base/);
  }
  const zip = path.join(assetsDir, name("mac-arm64.zip"));
  await writeFile(zip, "");
  await assert.rejects(generateV2UpdateChannel(options), /Expected a nonempty staged release file/);
  await writeFile(zip, "zip fixture");
  const first = await generateV2UpdateChannel(options);
  const before = await readFile(path.join(first.output, "manifest.json"));
  await assert.rejects(generateV2UpdateChannel({ ...options, notes: "different" }), /output already exists/);
  assert.deepEqual(await readFile(path.join(first.output, "manifest.json")), before);
});

test("skipWindows allows macOS-only feeds and omits Windows artifacts and latest.yml", async t => {
  const { options } = await fixture(t, ["mac-x64.zip", "mac-arm64.zip", "mac-x64.dmg", "mac-arm64.dmg"]);
  const generated = await generateV2UpdateChannel({ ...options, skipWindows: true });
  assert.deepEqual(generated.missing, []);
  assert.deepEqual((await readdir(generated.output)).sort(), ["latest-mac.yml", "manifest.json", "manifest.json.sig", "public-key.txt"]);
  const { release } = await signedRelease(generated.output, options.publicKey);
  assert.deepEqual(Object.keys(release.assets).sort(), ["darwin-amd64", "darwin-arm64"]);
  const mac = await metadata(generated.output, "latest-mac.yml");
  assert.equal(mac.version, version);
  assert.equal(mac.files.length, 4);
});
