import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MANIFEST_URLS } from "../../../packages/contracts/src/update-feeds.mjs";

// Keep these in step with app_update_channel.go. Interop tests check both.
export const updateManifestUrls = Object.freeze({ ...MANIFEST_URLS });
export const releaseUpdateKey = "/ngH1E85kcD3oOYsQXv9LM6xGalN2O37jOqvq44OSLE=";

const manifestLimit = 1024 * 1024;
const signatureLimit = 4096;
const cacheLimit = 2 * manifestLimit;
const versions = /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;

function decodeBase64(value) {
  if (typeof value !== "string") throw new Error("Invalid base64");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid base64");
  return bytes;
}

function manifestVerifier(publicKey) {
  const raw = decodeBase64(publicKey);
  if (raw.length !== 32) throw new Error("Invalid update public key");
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = createPublicKey({ key: Buffer.concat([prefix, raw]), type: "spki", format: "der" });
  const keyId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return (body, signatureFile) => {
    const envelope = JSON.parse(signatureFile.toString("utf8"));
    if (envelope?.format !== "officedex-manifest-signature" || envelope.version !== 1 ||
        envelope.algorithm?.trim().toLowerCase() !== "ed25519" || (envelope.keyId && envelope.keyId !== keyId)) {
      throw new Error("Invalid update signature format");
    }
    const signature = decodeBase64(envelope.signature?.trim());
    if (signature.length !== 64 || !verify(null, body, key, signature)) throw new Error("Invalid update signature");
    const release = JSON.parse(body.toString("utf8"));
    if (typeof release?.version !== "string" || !versions.test(release.version) ||
        (release.mandatory !== undefined && typeof release.mandatory !== "boolean") ||
        (release.minSupportedVersion !== undefined && (typeof release.minSupportedVersion !== "string" ||
          (release.minSupportedVersion !== "" && !versions.test(release.minSupportedVersion))))) {
      throw new Error("Invalid update manifest");
    }
    return { notes: "", minSupportedVersion: "", mandatory: false, assets: {}, ...release };
  };
}

// Like CompareSemver in 1.x, only the three numeric components affect policy.
function compareVersions(left, right) {
  const parts = value => value.replace(/^v/, "").split(/[-+]/, 1)[0].split(".").map(BigInt);
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

async function readBounded(path, limit) {
  const entry = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return;
  if (!entry.isFile() || entry.size > limit) throw new Error("Invalid update storage file");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset <= limit) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return bytes.subarray(0, offset);
      offset += bytesRead;
    }
    throw new Error("Update storage file too large");
  } finally { await handle.close(); }
}

async function readFeed(fetch, url, limit, signal) {
  const response = await fetch(url, { method: "GET", credentials: "omit", redirect: "error", signal,
    headers: { Accept: "application/json", "User-Agent": "officedex-app-update" } });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Update feed unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error("Update feed payload too large");
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally { await reader.cancel().catch(() => {}); }
}

async function ensureDirectory(path, create) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const entry = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry && !entry.isDirectory()) throw new Error("Invalid update storage directory");
  return Boolean(entry);
}

export function createUpdates(userData, { currentVersion, channel: bakedChannel = "stable",
  publicKey = releaseUpdateKey, fetch = globalThis.fetch } = {}) {
  const verifyManifest = manifestVerifier(publicKey);
  const versioned = join(userData, "v2");
  const directory = join(versioned, "updates");
  let state;
  let checking;

  async function initialize() {
    const settings = await readBounded(join(userData, "settings.json"), manifestLimit)
      .then(bytes => bytes && JSON.parse(bytes.toString("utf8"))).catch(() => undefined);
    const preferred = settings?.updateChannel;
    const channel = preferred === "stable" || preferred === "beta" ? preferred : bakedChannel;
    if (!Object.hasOwn(updateManifestUrls, channel)) throw new Error("Invalid update channel");
    const manifestUrl = updateManifestUrls[channel];
    const cachePath = join(directory, `${channel}.json`);
    if (currentVersion !== "dev" && await ensureDirectory(versioned, false) && await ensureDirectory(directory, false)) {
      try {
        const bytes = await readBounded(cachePath, cacheLimit);
        if (bytes) {
          const saved = JSON.parse(bytes.toString("utf8"));
          if (saved.manifestUrl !== manifestUrl) throw new Error("Unexpected cached update channel");
          const release = verifyManifest(decodeBase64(saved.manifest), decodeBase64(saved.signature));
          return { cachePath, channel, manifestUrl, release,
            checkedAt: typeof saved.checkedAt === "string" ? saved.checkedAt : null };
        }
      } catch {
        // A bad snapshot cannot answer status. Try the configured signed feed.
      }
    }
    return { cachePath, channel, manifestUrl };
  }

  async function save(cachePath, snapshot) {
    await ensureDirectory(versioned, true);
    await ensureDirectory(directory, true);
    const pending = join(directory, `.pending-${randomUUID()}`);
    try {
      await writeFile(pending, JSON.stringify(snapshot), { flag: "wx", mode: 0o600, flush: true });
      await rename(pending, cachePath);
    } finally { await rm(pending, { force: true }).catch(() => {}); }
  }

  async function refresh(current) {
    if (checking) return checking;
    checking = (async () => {
      try {
        const signal = AbortSignal.timeout(15_000);
        const [body, signature] = await Promise.all([
          readFeed(fetch, current.manifestUrl, manifestLimit, signal),
          readFeed(fetch, current.manifestUrl + ".sig", signatureLimit, signal),
        ]);
        const release = verifyManifest(body, signature);
        if (current.release && compareVersions(release.version, current.release.version) < 0) {
          throw new Error("Update feed regressed");
        }
        const checkedAt = new Date().toISOString();
        current.release = release;
        current.checkedAt = checkedAt;
        current.error = null;
        await save(current.cachePath, { manifestUrl: current.manifestUrl, checkedAt,
          manifest: body.toString("base64"), signature: signature.toString("base64") });
      } catch {
        current.error = "Unable to refresh verified update status";
      }
    })().finally(() => { checking = undefined; });
    return checking;
  }

  return {
    async route({ method, pathname }) {
      if (pathname !== "/v1/update/status" && pathname !== "/v1/update/check") return;
      const check = pathname === "/v1/update/check";
      if (method !== (check ? "POST" : "GET")) return { status: 405 };
      if (typeof currentVersion !== "string" || (currentVersion !== "dev" && !versions.test(currentVersion))) {
        return { status: 503 };
      }
      const current = await (state ??= initialize());
      // 1.x development builds use the "dev" sentinel and never poll release channels.
      if (currentVersion === "dev") {
        if (check) current.checkedAt = new Date().toISOString();
      } else if (check || !current.release) {
        await refresh(current);
      }
      if (currentVersion !== "dev" && !current.release) return { status: 503 };
      const release = current.release;
      const available = Boolean(release && compareVersions(release.version, currentVersion) > 0);
      const mandatory = available && (release.mandatory || Boolean(release.minSupportedVersion &&
        compareVersions(currentVersion, release.minSupportedVersion) < 0));
      return { status: 200, body: {
        currentVersion, latestVersion: release?.version ?? null, updateAvailable: available, mandatory,
        downloading: false, downloadedPath: null, lastCheckedAt: current.checkedAt ?? null,
        lastError: current.error ?? null, notes: release?.notes ?? "", release: available ? release : null,
        updateChannel: current.channel, manifestUrl: current.manifestUrl,
      } };
    },
  };
}
