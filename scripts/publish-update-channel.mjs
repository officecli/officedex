#!/usr/bin/env node
// Publish a locally compiled OfficeDex build onto an auto-update channel.
//
// For the legacy publishing path, the stable channel defaults to GitHub. Upload
// the DMG and the updater zip to a GitHub Release first (`gh release create
// vX.Y.Z ...`, same file names), then run this to write the signed manifest
// into officedex-dist and push it:
//
//   node scripts/publish-update-channel.mjs \
//     --channel stable \
//     --darwin-arm64 dist-artifacts/OfficeDex-v1.0.13-darwin-arm64.zip \
//     [--version 1.0.13] [--darwin-amd64 path.zip] [--notes "..."] \
//     [--dist ../officedex-dist] [--commit]
//
// For 2.x, pass --assets-dir <flat Builder staging directory> instead of the
// legacy platform flags. Create the public GitHub release tag first. This
// command stages its ZIP, DMG and NSIS assets before writing both feeds to
// officedex-dist. --dry-run builds both feeds locally without invoking gh.
//
// --channel 1.0 is the legacy OBS channel (zip uploaded to the bucket and
// checked by an anonymous download before the manifest that names it). It was
// written one last time to move 1.0.6–1.0.12 clients onto stable and is frozen.
//
// Every manifest is signed (scripts/manifest-signing.mjs) and uploaded with a
// detached manifest.json.sig; the desktop updater rejects a manifest whose
// signature does not verify under the public key baked into the binary. The
// private key is read from ~/.officedex-signing/manifest-signing-key.pem (or
// OFFICEDEX_MANIFEST_SIGNING_KEY / --signing-key) and must correspond to the
// baked key, or — for a dev build made with
// `-X main.appUpdateManifestPublicKey=...` — to --public-key.
//
//   --dry-run [--out-dir dir]   build + sign the manifest locally, no upload
//
// --bridge-dist also writes the same manifest (OBS URLs) to officedex-dist's
// channels/1.0/, which is what 1.0.1–1.0.5 poll. Use it for the first OBS
// release only; after that those clients have moved and the file is frozen.
//
// --target dist is the GitHub path (manifest in officedex-dist, assets on
// GitHub Releases); the stable channel always uses it and never touches OBS.
// OBS credentials: see scripts/obs-client.mjs.

import { access, readFile, writeFile, mkdir, copyFile, lstat, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import { constants, createReadStream, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  CHANNEL_10,
  CHANNEL_STABLE,
  MANIFEST_URLS,
  OBS_BUCKET,
  OBS_PREFIX,
  OBS_REGION,
  assertVersionMatchesChannel,
  distArchiveDir,
  distManifestPath,
  forbiddenGitPaths,
  gitAddPaths,
  obsArchiveKey,
  obsAssetBaseUrl,
  obsAssetKey,
  obsManifestKey,
} from "./update-channel.mjs";
import { loadObsCredentials, obsObjectUrl, putObject } from "./obs-client.mjs";
import {
  SIGNATURE_SUFFIX,
  keyIdOf,
  loadSigningKey,
  publicKeyBase64Of,
  readBakedPublicKey,
  signManifest,
  verifyManifest,
} from "./manifest-signing.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OFFICEDEX_ROOT = path.resolve(HERE, "..");
const BUILD_MANIFEST = path.join(HERE, "build-manifest.mjs");
const RELEASE_REPOSITORY = "officecli/officedex";
const legacyFlags = ["darwin", "darwin-arm64", "darwin-amd64", "windows"];

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function run(cmd, cmdArgs, cwd) {
  const result = spawnSync(cmd, cmdArgs, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`${cmd} ${cmdArgs.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function publishUpdateChannel(argv, { github = run, generate, env = process.env } = {}) {
  const args = parseArgs(argv);
  const channel = String(args.channel || CHANNEL_STABLE);
  const version = String(args.version || (await readJson(path.join(OFFICEDEX_ROOT, "package.json"))).version).replace(/^v/, "");
  assertVersionMatchesChannel(channel, version);
  const target = String(args.target || (channel === CHANNEL_10 ? "obs" : "dist"));
  if (target !== "obs" && target !== "dist") throw new Error(`--target must be obs or dist, got ${target}`);
  if (target === "obs" && channel !== CHANNEL_10) throw new Error(`channel ${channel} is not published to OBS`);
  if (args["bridge-dist"] && target !== "obs") throw new Error("--bridge-dist only applies to --target obs");
  // OBS_PREFIX_OVERRIDE exists for a live end-to-end check under a scratch
  // prefix; a real release always uses the default.
  const prefix = String(env.OBS_PREFIX_OVERRIDE || OBS_PREFIX);
  if (args["assets-dir"] !== undefined) {
    return publishV2({ args, channel, version, target, github, generate, env });
  }

  const assets = [];
  for (const flag of legacyFlags) {
    if (args[flag]) assets.push({ flag, file: path.resolve(String(args[flag])) });
  }
  if (assets.length === 0) {
    throw new Error("Need at least one of --darwin / --darwin-arm64 / --darwin-amd64 / --windows");
  }
  // Fail before building anything if the manifest cannot be signed with the
  // key clients trust.
  const signer = loadSigner(args, env);

  const scratch = await mkdtemp(path.join(os.tmpdir(), "officedex-manifest-"));
  const tmpOut = path.join(scratch, `manifest-${channel}-${version}.json`);
  const buildArgs = [
    BUILD_MANIFEST,
    "--version", version,
    "--channel", channel,
    "--out", tmpOut,
    ...assets.flatMap(({ flag, file }) => [`--${flag}`, file]),
  ];
  if (typeof args.notes === "string") buildArgs.push("--notes", args.notes);
  const baseUrl = target === "obs" ? obsAssetBaseUrl(prefix) : args["base-url"];
  if (baseUrl) buildArgs.push("--base-url", String(baseUrl));
  if (args["min-supported"]) buildArgs.push("--min-supported", String(args["min-supported"]));
  if (args.mandatory) buildArgs.push("--mandatory");
  let incoming;
  try {
    run(process.execPath, buildArgs, OFFICEDEX_ROOT);
    incoming = await readJson(tmpOut);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  if (args["dry-run"]) {
    await writeDryRun({ args, channel, version, incoming, signer });
    return;
  }

  if (target === "obs") {
    if (args["bridge-dist"]) await preflightDist(args, legacyDistPaths(channel, version));
    await publishToObs({ channel, version, prefix, assets, incoming, signer, env });
    if (!args["bridge-dist"]) return;
  }
  await writeDist({ args, channel, version, incoming, signer, merge: target === "dist" });
}

async function publishV2({ args, channel, version, target, github, generate, env }) {
  if (target !== "dist" || channel === CHANNEL_10) throw new Error("--assets-dir requires the stable or beta dist channel");
  if (legacyFlags.some(flag => args[flag] !== undefined) || args["base-url"] !== undefined) {
    throw new Error("--assets-dir replaces the legacy platform flags and --base-url");
  }
  for (const flag of ["assets-dir", "out-dir", "asset-base-url", "min-supported", "signing-key", "public-key"]) {
    if (args[flag] === true) throw new Error(`--${flag} requires a value`);
  }
  const dryRun = Boolean(args["dry-run"]);
  if (!dryRun && (args["out-dir"] || args["asset-base-url"])) {
    throw new Error("--out-dir and --asset-base-url are only allowed with --dry-run for v2");
  }
  const assetsDir = path.resolve(args["assets-dir"]);
  generate ??= (await import("./v2-update-channel.mjs")).generateV2UpdateChannel;
  const options = {
    assetsDir, channel, version, dryRun, env,
    skipWindows: Boolean(args["skip-windows"] && args["skip-windows"] !== "false"),
    assetBaseUrl: args["asset-base-url"],
    minSupportedVersion: args["min-supported"],
    mandatory: Boolean(args.mandatory && args.mandatory !== "false"),
    notes: typeof args.notes === "string" ? args.notes : undefined,
    signingKey: args["signing-key"],
    publicKey: args["public-key"],
  };
  if (dryRun) {
    const result = await generate({
      ...options,
      outDir: path.resolve(args["out-dir"] || path.join(OFFICEDEX_ROOT, "dist-artifacts", "manifest-dry-run")),
    });
    console.log(`Dry run: wrote both update formats to ${result.output}`);
    return;
  }

  const scratch = await mkdtemp(path.join(os.tmpdir(), "officedex-v2-publish-"));
  try {
    const { output, files, publicKey, missing } = await generate({
      ...options, outDir: path.join(scratch, "feeds"),
    });
    const manifest = distManifestPath(channel);
    const signature = `${manifest}${SIGNATURE_SUFFIX}`;
    const feedDirectory = path.dirname(manifest);
    const electronFeeds = (options.skipWindows ? ["latest-mac.yml"] : ["latest-mac.yml", "latest.yml"])
      .map(name => path.join(feedDirectory, name));
    const [archivedManifest, archivedSignature] = legacyDistPaths(channel, version).slice(2);
    const expectedFiles = [manifest, signature, ...electronFeeds];
    if (missing.length || files.length !== expectedFiles.length || !expectedFiles.every(file => files.includes(file))) {
      throw new Error(options.skipWindows
        ? "The v2 release must provide the signed manifest and macOS Electron updater feed"
        : "The v2 release must provide the signed manifest and both Electron updater feeds");
    }
    const contents = new Map(await Promise.all(files.map(async file => [file, await readFile(path.join(output, file), "utf8")])));
    verifyManifest(contents.get(manifest), contents.get(signature), publicKey);
    const artifacts = releaseArtifacts({ version, manifest: contents.get(manifest), feeds: electronFeeds, contents });
    const writes = [
      ...electronFeeds.map(file => [file, contents.get(file)]),
      [archivedSignature, contents.get(signature)],
      [archivedManifest, contents.get(manifest)],
      [signature, contents.get(signature)],
      [manifest, contents.get(manifest)],
    ];
    const paths = writes.map(([file]) => file);
    const distRoot = await preflightDist(args, paths);
    const staged = await stageArtifacts(assetsDir, path.join(scratch, "assets"), artifacts);
    await uploadReleaseAssets({ version, channel, staged, github });
    await preflightDist(args, paths);
    for (const [file, body] of writes) await replaceDistFile(path.join(distRoot, file), body);
    console.log(`Wrote both update formats (channel=${channel}, version=${version})`);
    if (args.commit) commitDist({ channel, version, distRoot, addPaths: paths });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function releaseArtifacts({ version, manifest, feeds, contents }) {
  const require = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
  const { parseUpdateInfo } = require("electron-updater/out/providers/Provider");
  const base = new URL(`https://github.com/${RELEASE_REPOSITORY}/releases/download/v${version}/`);
  const assets = new Map();
  for (const feed of feeds) {
    const metadata = parseUpdateInfo(contents.get(feed), path.basename(feed), base);
    if (metadata.version !== version || !Array.isArray(metadata.files) || !metadata.files.length || metadata.packages != null) {
      throw new Error(`Invalid Electron updater feed: ${feed}`);
    }
    for (const { url, size, sha512 } of metadata.files) {
      const name = typeof url === "string" && url.startsWith(base.href) ? url.slice(base.href.length) : "";
      if (!/^[\w.-]+\.(?:zip|dmg|exe)$/.test(name) || !Number.isSafeInteger(size) || size < 1 ||
          !/^[a-z\d+/]{86}==$/i.test(sha512) || assets.has(url)) {
        throw new Error(`Invalid Electron release asset in ${feed}: ${name || "(URL)"}`);
      }
      assets.set(url, { name, size, sha512 });
    }
  }
  const legacy = JSON.parse(manifest);
  if (legacy.version !== version || !legacy.assets || typeof legacy.assets !== "object") {
    throw new Error("Invalid signed v2 release manifest");
  }
  for (const { url, size, sha256 } of Object.values(legacy.assets)) {
    const asset = assets.get(url);
    if (!asset || asset.size !== size || !/^[\da-f]{64}$/.test(sha256)) {
      throw new Error(`Signed release asset is missing or inconsistent in the Electron feed: ${url}`);
    }
    asset.sha256 = sha256;
  }
  return assets.values();
}

async function stageArtifacts(source, destination, artifacts) {
  await mkdir(destination);
  const staged = new Map();
  for (const { name, size, sha256, sha512 } of artifacts) {
    const original = path.join(source, name);
    if (!(await lstat(original)).isFile()) throw new Error(`Expected a regular release asset: ${name}`);
    const file = path.join(destination, name);
    await copyFile(original, file);
    const sha256Hash = createHash("sha256");
    const sha512Hash = createHash("sha512");
    let copied = 0;
    for await (const chunk of createReadStream(file)) {
      sha256Hash.update(chunk);
      sha512Hash.update(chunk);
      copied += chunk.length;
    }
    const digest = sha256Hash.digest("hex");
    if (copied !== size || sha512Hash.digest("base64") !== sha512 || (sha256 && digest !== sha256)) {
      throw new Error(`Release asset changed during preflight: ${name}`);
    }
    staged.set(name, { file, size, sha256: digest });
  }
  return staged;
}

async function uploadReleaseAssets({ version, channel, staged, github }) {
  const tag = `v${version}`;
  const api = (...args) => JSON.parse(github("gh", ["api", "--hostname", "github.com", ...args], OFFICEDEX_ROOT));
  const release = api(`repos/${RELEASE_REPOSITORY}/releases/tags/${tag}`);
  if (release.tag_name !== tag || !Number.isSafeInteger(release.id) || release.draft !== false ||
      (channel === CHANNEL_STABLE && release.prerelease !== false)) {
    throw new Error(`Expected a published GitHub release for ${tag} on ${channel}`);
  }
  const readAssets = () => new Map(api("--paginate", "--slurp", `repos/${RELEASE_REPOSITORY}/releases/${release.id}/assets`)
    .flat().map(asset => [asset.name, asset]));
  const existing = readAssets();
  const missing = [];
  function verify(asset, name, { sha256, size }) {
    if (asset?.state !== "uploaded" || asset.size !== size || asset.digest !== `sha256:${sha256}`) {
      throw new Error(`GitHub release asset does not match the staged file: ${name}`);
    }
  }
  for (const [name, artifact] of staged) {
    if (existing.has(name)) verify(existing.get(name), name, artifact);
    else missing.push(artifact.file);
  }
  if (missing.length) {
    github("gh", ["release", "upload", tag, "--repo", `github.com/${RELEASE_REPOSITORY}`, "--", ...missing], OFFICEDEX_ROOT);
    const uploaded = readAssets();
    for (const [name, artifact] of staged) verify(uploaded.get(name), name, artifact);
  }
}

/**
 * Loads the manifest signing key and checks it against the public key the
 * clients trust: the shared release key, or --public-key
 * for a dev build. Returns { sign(bodyText) -> sigText, publicKey, keyId }.
 */
function loadSigner(args, env) {
  const privateKey = loadSigningKey({ env, file: args["signing-key"] ? String(args["signing-key"]) : undefined });
  const localPublicKey = publicKeyBase64Of(privateKey);
  const trusted = args["public-key"] ? String(args["public-key"]).trim() : readBakedPublicKey();
  const trustedSource = args["public-key"] ? "--public-key" : "Host release identity";
  if (localPublicKey !== trusted) {
    throw new Error(
      `manifest signing key ${keyIdOf(localPublicKey)} does not match the key clients trust (${keyIdOf(trusted)} from ${trustedSource}); ` +
      "a manifest signed with it would be rejected by every installed client",
    );
  }
  return {
    publicKey: trusted,
    keyId: keyIdOf(trusted),
    sign(bodyText) {
      const sig = signManifest(bodyText, privateKey);
      verifyManifest(bodyText, sig, trusted);
      return sig;
    },
  };
}

function manifestBody(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** --dry-run: write manifest.json + manifest.json.sig locally and stop. */
async function writeDryRun({ args, channel, version, incoming, signer }) {
  const outDir = path.resolve(args["out-dir"] ? String(args["out-dir"]) : path.join(OFFICEDEX_ROOT, "dist-artifacts", "manifest-dry-run"));
  await mkdir(outDir, { recursive: true });
  const body = manifestBody(incoming);
  const manifestPath = path.join(outDir, "manifest.json");
  const sigPath = `${manifestPath}${SIGNATURE_SUFFIX}`;
  await writeFile(manifestPath, body);
  await writeFile(sigPath, signer.sign(body));
  verifyManifest(await readFile(manifestPath), await readFile(sigPath, "utf8"), signer.publicKey);
  console.log(`Dry run: wrote ${manifestPath} and ${sigPath} (channel=${channel}, version=${version}, key id ${signer.keyId}); nothing uploaded`);
}

/**
 * Upload order is the safety: every zip is up and downloadable anonymously at
 * the size the manifest will claim before the manifest that names it exists.
 */
async function publishToObs({ channel, version, prefix, assets, incoming, signer, env }) {
  const credentials = loadObsCredentials(env);
  const manifestUrl = obsObjectUrl({ bucket: OBS_BUCKET, region: OBS_REGION, key: obsManifestKey(channel, prefix) });
  if (prefix === OBS_PREFIX && manifestUrl !== MANIFEST_URLS[channel]) {
    throw new Error(`OBS manifest ${manifestUrl} is not the URL clients poll (${MANIFEST_URLS[channel]})`);
  }

  // Same version, second arch: keep what is already published.
  const current = await fetch(`${manifestUrl}?t=${Date.now()}`, { cache: "no-store" });
  if (current.ok) {
    const existing = await current.json();
    if (existing.version === version && existing.assets && typeof existing.assets === "object") {
      incoming.assets = { ...existing.assets, ...incoming.assets };
    }
  } else if (current.status !== 404 && current.status !== 403) {
    throw new Error(`reading the current OBS manifest failed: HTTP ${current.status}`);
  }

  // Validate every asset and sign the combined feed before the first upload.
  const uploads = new Map();
  for (const { file } of assets) {
    const name = path.basename(file);
    const key = obsAssetKey(version, name, prefix);
    const bytes = await readFile(file);
    const url = obsObjectUrl({ bucket: OBS_BUCKET, region: OBS_REGION, key });
    const listed = Object.values(incoming.assets).find((asset) => asset.url === url);
    if (!listed || bytes.length !== listed.size || createHash("sha256").update(bytes).digest("hex") !== listed.sha256) {
      throw new Error(`OBS release asset does not match the manifest: ${name}`);
    }
    uploads.set(key, { name, bytes, url });
  }
  const body = manifestBody(incoming);
  const signature = signer.sign(body);
  for (const [key, { name, bytes, url }] of uploads) {
    console.log(`Uploading ${name} (${bytes.length} bytes) to obs://${OBS_BUCKET}/${key}`);
    await putObject(credentials, { bucket: OBS_BUCKET, region: OBS_REGION, key, body: bytes, contentType: "application/zip" });
    const head = await fetch(url, { method: "HEAD" });
    const size = Number(head.headers.get("content-length"));
    if (!head.ok || size !== bytes.length) {
      throw new Error(`anonymous check of ${url} failed: HTTP ${head.status}, ${size} bytes (expected ${bytes.length})`);
    }
  }

  const archiveKey = obsArchiveKey(channel, version, prefix);
  const manifestKey = obsManifestKey(channel, prefix);
  await putObject(credentials, {
    bucket: OBS_BUCKET, region: OBS_REGION, key: `${archiveKey}${SIGNATURE_SUFFIX}`,
    body: signature, contentType: "application/json",
  });
  await putObject(credentials, {
    bucket: OBS_BUCKET, region: OBS_REGION, key: archiveKey,
    body, contentType: "application/json",
  });
  // Clients poll these two files; a cached copy would hide a release. The
  // signature goes first so there is never a new manifest without one (a
  // stale pair fails verification and the client just retries later).
  await putObject(credentials, {
    bucket: OBS_BUCKET, region: OBS_REGION, key: `${manifestKey}${SIGNATURE_SUFFIX}`,
    body: signature, contentType: "application/json", cacheControl: "no-cache, max-age=0",
  });
  await putObject(credentials, {
    bucket: OBS_BUCKET, region: OBS_REGION, key: manifestKey,
    body, contentType: "application/json", cacheControl: "no-cache, max-age=0",
  });
  const check = await fetch(`${manifestUrl}?t=${Date.now()}`, { cache: "no-store" });
  const publishedText = check.ok ? await check.text() : null;
  const published = publishedText ? JSON.parse(publishedText) : null;
  if (published?.version !== version) {
    throw new Error(`OBS manifest reads back ${published?.version ?? `HTTP ${check.status}`}, expected ${version}`);
  }
  const sigCheck = await fetch(`${manifestUrl}${SIGNATURE_SUFFIX}?t=${Date.now()}`, { cache: "no-store" });
  if (!sigCheck.ok) throw new Error(`OBS manifest signature reads back HTTP ${sigCheck.status}`);
  // What an anonymous client fetches must verify exactly as the client will check it.
  verifyManifest(publishedText, await sigCheck.text(), signer.publicKey);
  console.log(`Published ${manifestUrl} + ${SIGNATURE_SUFFIX} (channel=${channel}, version=${version}, key id ${signer.keyId}, assets=${Object.keys(incoming.assets).join(",")})`);
}

function legacyDistPaths(channel, version) {
  const manifest = distManifestPath(channel);
  const archive = path.join(distArchiveDir(channel), `manifest-v${version}.json`);
  return [manifest, `${manifest}${SIGNATURE_SUFFIX}`, archive, `${archive}${SIGNATURE_SUFFIX}`];
}

async function preflightDist(args, files) {
  if (args.dist === true) throw new Error("--dist requires a path");
  const distRoot = path.resolve(OFFICEDEX_ROOT, args.dist || "../officedex-dist");
  if (args.commit) {
    const workTree = run("git", ["rev-parse", "--show-toplevel"], distRoot).trim();
    if (await realpath(workTree) !== await realpath(distRoot)) throw new Error("Expected the root of the officedex-dist worktree");
    assertCleanIndex(distRoot);
  }
  for (const file of files) {
    const pieces = file.split(/[\\/]/);
    let parent = distRoot;
    for (const [index, piece] of pieces.entries()) {
      if (!piece || piece === "." || piece === "..") throw new Error(`Invalid publication path: ${file}`);
      const target = path.join(parent, piece);
      const leaf = index === pieces.length - 1;
      const entry = await lstat(target).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (entry && (leaf ? !entry.isFile() : !entry.isDirectory())) {
        throw new Error(`Invalid publication destination: ${target}`);
      }
      if (!entry || leaf) {
        let existing = parent;
        while (!existsSync(existing)) existing = path.dirname(existing);
        await access(existing, constants.W_OK | constants.X_OK);
        break;
      }
      parent = target;
    }
  }
  return distRoot;
}

function assertCleanIndex(distRoot) {
  if (run("git", ["diff", "--cached", "--name-only"], distRoot).trim()) {
    throw new Error("officedex-dist has staged changes; commit or unstage them before publishing a channel");
  }
}

async function replaceDistFile(destination, body) {
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(path.join(parent, ".officedex-feed-"));
  try {
    const staged = path.join(temporary, "feed");
    await writeFile(staged, body);
    await rename(staged, destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function writeDist({ args, channel, version, incoming, signer, merge }) {
  const distRoot = await preflightDist(args, legacyDistPaths(channel, version));
  const manifestRel = distManifestPath(channel);
  const archiveRel = distArchiveDir(channel);
  const outPath = path.join(distRoot, manifestRel);

  if (merge && existsSync(outPath)) {
    const existing = await readJson(outPath);
    if (existing.version === version && existing.assets && typeof existing.assets === "object") {
      incoming.assets = { ...existing.assets, ...incoming.assets };
    }
  }

  const body = manifestBody(incoming);
  const signature = signer.sign(body);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, body);
  await writeFile(`${outPath}${SIGNATURE_SUFFIX}`, signature);
  await mkdir(path.join(distRoot, archiveRel), { recursive: true });
  await copyFile(outPath, path.join(distRoot, archiveRel, `manifest-v${version}.json`));
  await copyFile(`${outPath}${SIGNATURE_SUFFIX}`, path.join(distRoot, archiveRel, `manifest-v${version}.json${SIGNATURE_SUFFIX}`));

  console.log(`Wrote ${path.relative(distRoot, outPath) || outPath} (channel=${channel}, version=${version}, assets=${Object.keys(incoming.assets).join(",")})`);

  if (args.commit) commitDist({ channel, version, distRoot, addPaths: gitAddPaths(channel) });
}

function commitDist({ channel, version, distRoot, addPaths }) {
  assertCleanIndex(distRoot);
  run("git", ["add", "--", ...addPaths], distRoot);
  const staged = run("git", ["diff", "--cached", "--name-only"], distRoot).split("\n").filter(Boolean);
  for (const prefix of forbiddenGitPaths(channel)) {
    if (staged.some((name) => name === prefix || name.startsWith(prefix))) {
      run("git", ["reset", "HEAD", "--", ...addPaths], distRoot);
      throw new Error(`channel ${channel} refused to modify ${prefix}`);
    }
  }
  if (staged.length === 0) {
    console.log("Nothing to commit in officedex-dist.");
    return;
  }
  run("git", ["commit", "-m", `release: v${version} (${channel})`], distRoot);
  console.log(`Committed v${version} (${channel}) in ${distRoot}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  publishUpdateChannel(process.argv).catch((err) => {
    const cause = err instanceof Error && err.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : "";
    console.error(err instanceof Error ? `${err.message}${cause}` : String(err));
    process.exit(1);
  });
}
