#!/usr/bin/env node

import { createHash, generateKeyPairSync } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  loadSigningKey, publicKeyBase64Of, readBakedPublicKey, SIGNATURE_SUFFIX, SIGNING_KEY_ENV, signManifest, verifyManifest,
} from "./manifest-signing.mjs";
import { assertVersionMatchesChannel, CHANNEL_BETA, CHANNEL_STABLE, distManifestPath } from "./update-channel.mjs";

const supported = new Map([
  ["mac:x64:zip", "darwin-amd64"], ["mac:arm64:zip", "darwin-arm64"],
  ["mac:x64:dmg", null], ["mac:arm64:dmg", null],
  ["win:x64:exe", "windows-amd64"], ["win:arm64:exe", "windows-arm64"],
]);
const required = [...supported.keys()].filter(slot => slot !== "win:arm64:exe");
const artifactName = /^OfficeDex-v?(\d+\.\d+\.\d+)-(mac|darwin|win|windows)-(x64|amd64|arm64)\.(zip|dmg|exe)$/;
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function validateVersion(value, label) {
  if (typeof value !== "string" || !semver.test(value) || !value.split(".").every(part => Number.isSafeInteger(Number(part)))) {
    throw new Error(`${label} must be a plain version x.y.z`);
  }
}

function assetBase(value, version) {
  let url;
  try {
    url = new URL(value ?? `https://github.com/officecli/officedex/releases/download/v${version}/`);
  } catch {
    throw new Error("Invalid release asset base URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("The release asset base must be an HTTPS directory URL without credentials, query, or fragment");
  }
  // MacUpdater infers the architecture from the full URL pathname.
  if (url.pathname.includes("arm64")) throw new Error("The release asset base path must not contain arm64");
  url.pathname = url.pathname.replace(/\/+$/, "") + "/";
  return url;
}

function signer({ dryRun, signingKey, publicKey, env }) {
  if (publicKey !== undefined && !dryRun) throw new Error("--public-key is only allowed with --dry-run");
  if (dryRun && !signingKey && publicKey === undefined) {
    const { privateKey } = generateKeyPairSync("ed25519");
    return { privateKey, publicKey: publicKeyBase64Of(privateKey), testKey: true };
  }
  if (dryRun && !signingKey && !env[SIGNING_KEY_ENV]?.trim()) {
    throw new Error("--public-key requires --signing-key or OFFICEDEX_MANIFEST_SIGNING_KEY");
  }
  const privateKey = loadSigningKey({ file: signingKey, env });
  const trusted = publicKey?.trim() ?? readBakedPublicKey();
  if (publicKeyBase64Of(privateKey) !== trusted) throw new Error("Manifest signing key does not match the trusted public key");
  return { privateKey, publicKey: trusted, testKey: publicKey !== undefined };
}

async function selectAssets(directory, version) {
  const assets = new Map();
  for (const name of (await readdir(directory)).sort()) {
    const match = artifactName.exec(name);
    if (!match || match[1] !== version) continue;
    const [, , os, cpu, extension] = match;
    const platform = os === "mac" || os === "darwin" ? "mac" : "win";
    const arch = cpu === "amd64" ? "x64" : cpu;
    const slot = `${platform}:${arch}:${extension}`;
    if (!supported.has(slot)) throw new Error(`Unexpected staged release artifact: ${name}`);
    if (assets.has(slot)) throw new Error(`Multiple artifacts for ${slot}: ${assets.get(slot)} and ${name}`);
    assets.set(slot, name);
  }
  return assets;
}

async function hashAsset(directory, name, base) {
  const file = path.join(directory, name);
  const before = await lstat(file);
  if (!before.isFile() || !before.size) throw new Error(`Expected a nonempty staged release file: ${name}`);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const entered = await handle.stat();
    if (!entered.isFile() || entered.dev !== before.dev || entered.ino !== before.ino) {
      throw new Error(`Staged release asset changed while opening: ${name}`);
    }
    const sha256 = createHash("sha256");
    const sha512 = createHash("sha512");
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: before.size - 1 })) {
      sha256.update(chunk);
      sha512.update(chunk);
      size += chunk.length;
    }
    const after = await handle.stat();
    const current = await lstat(file);
    if (size !== before.size || [entered, after, current].some(info =>
      info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size ||
      info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs)) {
      throw new Error(`Staged release asset changed while hashing: ${name}`);
    }
    return { url: new URL(name, base).href, size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
  } finally {
    await handle.close();
  }
}

// electron-updater's YAML schema uses `path` and `sha512` for older clients.
// Quote every string with JSON escaping, which is supported by its YAML parser.
function updateYaml(version, releaseDate, assets) {
  const primary = assets[0];
  return [
    `version: ${JSON.stringify(version)}`,
    "files:",
    ...assets.flatMap(({ url, sha512, size }) => [
      `  - url: ${JSON.stringify(url)}`, `    sha512: ${JSON.stringify(sha512)}`, `    size: ${size}`,
    ]),
    `path: ${JSON.stringify(primary.url)}`,
    `sha512: ${JSON.stringify(primary.sha512)}`,
    `releaseDate: ${JSON.stringify(releaseDate)}`,
    "",
  ].join("\n");
}

/** Build both feeds locally under a new output directory, suitable for staging as a unit. */
export async function generateV2UpdateChannel({
  version, assetsDir, outDir, channel = CHANNEL_STABLE, dryRun = false, skipWindows = false, assetBaseUrl, signingKey, publicKey,
  mandatory = false, minSupportedVersion = "", notes = "", publishedAt = new Date(), env = process.env,
}) {
  ({ channel, version } = assertVersionMatchesChannel(channel, version));
  if (![CHANNEL_STABLE, CHANNEL_BETA].includes(channel)) throw new Error("v2 requires the stable or beta channel");
  validateVersion(version, "Release version");
  const [major, minor] = version.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 1)) {
    throw new Error("A dual-channel release requires version 1.1.0 or newer");
  }
  if (minSupportedVersion !== "") validateVersion(minSupportedVersion, "Minimum supported version");
  if (typeof notes !== "string" || typeof mandatory !== "boolean" || typeof dryRun !== "boolean" || typeof skipWindows !== "boolean") {
    throw new Error("Invalid release options");
  }
  const releaseDate = new Date(publishedAt).toISOString();
  const base = assetBase(assetBaseUrl, version);
  const staged = await selectAssets(assetsDir, version);
  const activeSlots = [...supported.keys()].filter(slot => !skipWindows || !slot.startsWith("win:"));
  const requiredSlots = required.filter(slot => !skipWindows || !slot.startsWith("win:"));
  const missing = requiredSlots.filter(slot => !staged.has(slot));
  if (!dryRun && missing.length) throw new Error(`Incomplete v2 release. Missing artifacts: ${missing.join(", ")}`);
  if (!activeSlots.some(slot => staged.has(slot) && supported.get(slot))) {
    throw new Error("No staged macOS ZIP or Windows NSIS installer");
  }

  const signing = signer({ dryRun, signingKey, publicKey, env });
  const assets = new Map();
  for (const slot of activeSlots) {
    if (staged.has(slot)) assets.set(slot, await hashAsset(assetsDir, staged.get(slot), base));
  }
  const legacyAssets = Object.fromEntries([...assets].flatMap(([slot, { url, sha256, size }]) => {
    const platform = supported.get(slot);
    return platform ? [[platform, { url, sha256, size }]] : [];
  }));
  const manifest = `${JSON.stringify({
    version, notes, minSupportedVersion, mandatory, publishedAt: releaseDate, assets: legacyAssets,
  }, null, 2)}\n`;
  const signature = signManifest(manifest, signing.privateKey);
  verifyManifest(manifest, signature, signing.publicKey);

  const manifestFile = distManifestPath(channel);
  const feedDir = path.dirname(manifestFile);
  const files = new Map([[manifestFile, manifest], [manifestFile + SIGNATURE_SUFFIX, signature]]);
  const macZips = ["x64", "arm64"].filter(arch => assets.has(`mac:${arch}:zip`));
  const mac = [...macZips.map(arch => assets.get(`mac:${arch}:zip`)),
    ...macZips.map(arch => assets.get(`mac:${arch}:dmg`)).filter(Boolean)];
  const win = [assets.get("win:x64:exe"), assets.get("win:arm64:exe")].filter(Boolean);
  if (mac.length) files.set(path.join(feedDir, "latest-mac.yml"), updateYaml(version, releaseDate, mac));
  if (win.length) files.set(path.join(feedDir, "latest.yml"), updateYaml(version, releaseDate, win));
  if (signing.testKey) files.set(path.join(feedDir, "public-key.txt"), `${signing.publicKey}\n`);

  const output = path.resolve(outDir, ...(dryRun ? ["dry-run"] : []));
  await publishLocal(output, files);
  return { channel, version, missing, output, files: [...files.keys()], publicKey: signing.publicKey };
}

async function publishLocal(output, files) {
  const parent = path.dirname(output);
  await mkdir(parent, { recursive: true });
  try {
    await lstat(output);
    throw new Error(`Release output already exists: ${output}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = await mkdtemp(path.join(parent, ".officedex-update-"));
  try {
    for (const [name, body] of files) {
      const file = path.join(temporary, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body, { flag: "wx" });
    }
    await rename(temporary, output);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const usage = `Usage: node scripts/v2-update-channel.mjs --version <1.y.z|2.x.y> --assets-dir <dir> --out-dir <new-dir>
  [--channel stable|beta] [--asset-base-url <https://host/release-directory/>]
  [--notes <text>] [--min-supported <x.y.z>] [--mandatory] [--published-at <ISO date>]
  [--signing-key <PEM path>] [--skip-windows] [--dry-run [--public-key <base64>]]

Reads flat OfficeDex-<version>-mac-<x64|arm64>.<zip|dmg> and OfficeDex-<version>-win-<x64|arm64>.exe assets.
Release mode requires both Mac ZIP/DMG pairs and Windows x64 NSIS (unless --skip-windows is set), and uses the trusted release signing key.
Dry run allows a partial release, uses a throwaway key when no key is supplied, and writes under <out-dir>/dry-run.
All writes are local.`;

async function main() {
  const { values } = parseArgs({ options: {
    version: { type: "string" }, "assets-dir": { type: "string" }, "out-dir": { type: "string" },
    channel: { type: "string" }, "asset-base-url": { type: "string" }, notes: { type: "string" },
    "min-supported": { type: "string" }, mandatory: { type: "boolean" }, "published-at": { type: "string" },
    "signing-key": { type: "string" }, "public-key": { type: "string" }, "skip-windows": { type: "boolean" },
    "dry-run": { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.version || !values["assets-dir"] || !values["out-dir"]) throw new Error(usage);
  const result = await generateV2UpdateChannel({
    version: values.version, assetsDir: values["assets-dir"], outDir: values["out-dir"],
    channel: values.channel, assetBaseUrl: values["asset-base-url"], notes: values.notes,
    minSupportedVersion: values["min-supported"], mandatory: values.mandatory, publishedAt: values["published-at"],
    signingKey: values["signing-key"], publicKey: values["public-key"], skipWindows: values["skip-windows"],
    dryRun: values["dry-run"],
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
