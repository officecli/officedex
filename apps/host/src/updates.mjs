import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MANIFEST_URLS } from "../../../packages/contracts/src/update-feeds.mjs";

// These release identities are shared with signed 1.x clients.
export const updateManifestUrls = Object.freeze({ ...MANIFEST_URLS });
export const releaseUpdateKey = "/ngH1E85kcD3oOYsQXv9LM6xGalN2O37jOqvq44OSLE=";

const manifestLimit = 1024 * 1024;
const signatureLimit = 4096;
const cacheLimit = 2 * manifestLimit;
const versions = /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const updateRoutes = new Map([
  ["/v1/update/status", "status"], ["/v1/update/check", "check"], ["/v1/update/download", "download"],
  ["/v1/update/install", "install"], ["/v1/update/cancel", "cancel"],
]);

export function createUpdateClient(channel, { timeout = 5_000, installTimeout = 75_000 } = {}) {
  const pending = new Map();
  const unavailable = () => new Error("Desktop update service unavailable");
  let closed = false;
  function receive(message) {
    if (message?.type !== "desktop:update") return;
    pending.get(message.id)?.(message.ok === true ? null : unavailable(), message.value);
  }
  function close() {
    closed = true;
    channel.off("message", receive).off("disconnect", close);
    for (const finish of pending.values()) finish(unavailable());
  }
  channel.on("message", receive).once("disconnect", close);
  return {
    close,
    async request(action, authorization) {
      if (closed || !channel.connected || pending.size >= 16) throw unavailable();
      const id = randomUUID();
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(unavailable()), action === "install" ? installTimeout : timeout);
        timer.unref();
        function finish(error, value) {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        }
        pending.set(id, finish);
        try {
          channel.send({ type: "host:update", id, action, authorization }, error => {
            if (error) finish(unavailable());
          });
        } catch { finish(unavailable()); }
      });
    },
  };
}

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

function installerAsset(value) {
  if (typeof value?.url !== "string" || typeof value.sha256 !== "string" ||
      !/^[a-f\d]{64}$/i.test(value.sha256) || !Number.isSafeInteger(value.size) || value.size <= 0) return;
  const url = URL.parse(value.url);
  if (url?.protocol === "https:" && !url.username && !url.password && !url.hash) {
    return { url: url.href, sha256: value.sha256, size: value.size };
  }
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
  publicKey = releaseUpdateKey, fetch = globalThis.fetch, desktop, platform = process.platform, arch = process.arch,
  manifestOverride = process.env.OFFICEDEX_UPDATE_MANIFEST_URL } = {}) {
  const verifyManifest = manifestVerifier(publicKey);
  const versioned = join(userData, "v2");
  const directory = join(versioned, "updates");
  const lifetime = new AbortController();
  let state;
  let priming;
  let checking;
  let installing = false;
  const assetKey = `${platform === "win32" ? "windows" : platform}-${arch === "x64" ? "amd64" : arch}`;

  async function initialize() {
    const settings = await readBounded(join(userData, "settings.json"), manifestLimit)
      .then(bytes => bytes && JSON.parse(bytes.toString("utf8"))).catch(() => undefined);
    const preferred = settings?.updateChannel;
    const channel = preferred === "stable" || preferred === "beta" ? preferred : bakedChannel;
    if (!Object.hasOwn(updateManifestUrls, channel)) throw new Error("Invalid update channel");
    const override = currentVersion === "dev" ? "" : manifestOverride?.trim();
    const manifestUrl = URL.parse(override || updateManifestUrls[channel]);
    if (manifestUrl?.protocol !== "https:" || manifestUrl.username || manifestUrl.password || manifestUrl.hash) {
      throw new Error("Invalid update manifest URL");
    }
    const manifestAddress = manifestUrl.href;
    const signatureUrl = new URL(manifestUrl);
    signatureUrl.pathname += ".sig";
    const cachePath = join(directory, `${channel}.json`);
    if (currentVersion !== "dev" && await ensureDirectory(versioned, false) && await ensureDirectory(directory, false)) {
      try {
        const bytes = await readBounded(cachePath, cacheLimit);
        if (bytes) {
          const saved = JSON.parse(bytes.toString("utf8"));
          if (saved.manifestUrl !== manifestAddress) throw new Error("Unexpected cached update feed");
          const release = verifyManifest(decodeBase64(saved.manifest), decodeBase64(saved.signature));
          return { cachePath, channel, manifestUrl: manifestAddress, signatureUrl: signatureUrl.href, release,
            checkedAt: typeof saved.checkedAt === "string" ? saved.checkedAt : null };
        }
      } catch {
        // A bad snapshot cannot answer status. Try the configured signed feed.
      }
    }
    return { cachePath, channel, manifestUrl: manifestAddress, signatureUrl: signatureUrl.href };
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
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
        signal.throwIfAborted();
        const [body, signature] = await Promise.all([
          readFeed(fetch, current.manifestUrl, manifestLimit, signal),
          readFeed(fetch, current.signatureUrl, signatureLimit, signal),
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
    close() { lifetime.abort(); },
    prime() {
      if (typeof currentVersion !== "string" || !versions.test(currentVersion)) return;
      priming ??= (state ??= initialize()).then(async current => {
        if (!current.release) await refresh(current);
      }).catch(() => {});
      return priming;
    },
    async route({ method, pathname }) {
      const action = updateRoutes.get(pathname);
      if (!action) return;
      if (method !== (action === "status" ? "GET" : "POST")) return { status: 405 };
      if (typeof currentVersion !== "string" || (currentVersion !== "dev" && !versions.test(currentVersion))) {
        return { status: 503 };
      }
      const readsStatus = action === "status" || action === "check";
      const hasInstaller = currentVersion !== "dev" && desktop;
      if (!readsStatus && !hasInstaller) return;
      if (action === "cancel") {
        try { await desktop.request("cancel"); return { status: 204 }; }
        catch { return { status: 503 }; }
      }
      const current = await (state ??= initialize()).catch(() => undefined);
      if (!current) return { status: 503 };
      // 1.x development builds use the "dev" sentinel and never poll release channels.
      if (currentVersion === "dev") {
        if (action === "check") current.checkedAt = new Date().toISOString();
      } else if (action === "status" && priming) {
        // The first status read consumes the same verification attempt, including failures.
        const pending = priming;
        await pending;
        if (priming === pending) priming = undefined;
      } else if (!installing && (action === "check" || !current.release)) {
        await refresh(current);
      } else if (!readsStatus && checking) {
        await checking;
      }
      if (currentVersion !== "dev" && !current.release) return { status: 503 };
      const release = current.release;
      const available = Boolean(release && compareVersions(release.version, currentVersion) > 0);
      const mandatory = available && (release.mandatory || Boolean(release.minSupportedVersion &&
        compareVersions(currentVersion, release.minSupportedVersion) < 0));
      const asset = available && installerAsset(release.assets?.[assetKey]);
      const authorization = asset && {
        channel: current.channel, manifestUrl: current.manifestUrl, version: release.version, asset,
      };
      if (!readsStatus) {
        if (!authorization || installing) return { status: 409 };
        if (action === "install") installing = true;
        try { await desktop.request(action, authorization); return { status: 204 }; }
        catch { return { status: 503 }; }
        finally { if (action === "install") installing = false; }
      }
      let progress;
      if (hasInstaller && authorization) {
        try { progress = await desktop.request("status", authorization); }
        catch { progress = { lastError: "Desktop update service unavailable" }; }
      } else if (hasInstaller && available) {
        progress = { lastError: "No verified installer is available for this platform" };
      }
      return { status: 200, body: {
        currentVersion, latestVersion: release?.version ?? null, updateAvailable: available, mandatory,
        downloading: progress?.downloading ?? false, downloadedPath: progress?.downloadedPath ?? null,
        ...(progress?.downloading ? { bytesDone: progress.bytesDone, bytesTotal: progress.bytesTotal } : {}),
        lastCheckedAt: current.checkedAt ?? null,
        lastError: progress?.lastError ?? (progress?.downloading || progress?.downloadedPath ? null : current.error ?? null),
        notes: release?.notes ?? "", release: available ? release : null,
        updateChannel: current.channel, manifestUrl: current.manifestUrl,
      } };
    },
  };
}
