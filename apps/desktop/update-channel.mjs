import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, posix } from "node:path";
import { promisify } from "node:util";
import { MANIFEST_URLS } from "../../packages/contracts/src/update-feeds.mjs";

const run = promisify(execFile);
const downloadError = "Unable to download a verified OfficeDex update";
const installError = "Unable to install a verified OfficeDex update";
const superseded = "The release changed. Download the current verified update to continue.";
const emptyStatus = { downloading: false, downloadedPath: null };
const normalizeVersion = version => version.replace(/^v/, "");

function authorize(grant, platform) {
  const { channel, version, asset, manifestUrl } = grant ?? {};
  if ((channel !== "stable" && channel !== "beta") || typeof version !== "string" ||
      !/^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ||
      !["darwin", "win32"].includes(platform) ||
      typeof asset?.url !== "string" || typeof asset.sha256 !== "string" ||
      !/^[a-f\d]{64}$/i.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size <= 0) return;
  const url = URL.parse(asset.url);
  const extension = platform === "darwin" ? "zip" : "exe";
  const filename = url && posix.basename(url.pathname);
  if (url?.protocol !== "https:" || url.username || url.password || url.hash ||
      !/^[a-z\d][a-z\d._-]+$/i.test(filename) || !filename.toLowerCase().endsWith(`.${extension}`)) return;
  const feed = URL.parse(manifestUrl ?? MANIFEST_URLS[channel]);
  if (feed?.protocol !== "https:" || feed.username || feed.password || feed.hash) return;
  const feedBase = new URL(".", feed).href;
  return {
    key: JSON.stringify([channel, feedBase, version, url.href, asset.sha256.toLowerCase(), asset.size]),
    channel, feedBase, version: normalizeVersion(version), url: url.href, filename,
    sha256: asset.sha256.toLowerCase(), size: asset.size,
  };
}

function bindMetadata(result, grant) {
  const info = result?.updateInfo;
  if (!result?.isUpdateAvailable || typeof info?.version !== "string" ||
      normalizeVersion(info.version) !== grant.version || !Array.isArray(info.files) || info.packages != null) {
    throw new Error("Generic feed does not match the verified release");
  }
  // Builder emits relative filenames. The signed URL is the download authority.
  const matches = info.files.filter(file => file?.url === grant.filename || file?.url === grant.url);
  const file = matches[0];
  if (matches.length !== 1 || file.size !== grant.size || typeof file.sha512 !== "string" ||
      !/^[a-z\d+/]{86}==$/i.test(file.sha512)) throw new Error("Generic feed does not match the verified asset");

  // AppUpdater.downloadUpdate uses the same UpdateInfo returned by its check.
  // Limit platform selection to this one file and discard unsigned file options.
  info.files = [{ url: grant.url, size: grant.size, sha512: file.sha512, sha2: grant.sha256 }];
}

function assertUnchanged(entry, current) {
  if (!current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino ||
      current.size !== entry.size || current.ctimeNs !== entry.ctimeNs || current.mtimeNs !== entry.mtimeNs) {
    throw new Error("Updater download changed");
  }
}

async function verifyFile(file, grant) {
  if (typeof file !== "string" || !isAbsolute(file)) throw new Error("Missing updater download");
  const entry = await lstat(file, { bigint: true });
  if (!entry.isFile() || entry.size !== BigInt(grant.size)) throw new Error("Invalid updater download");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assertUnchanged(entry, await handle.stat({ bigint: true }));
    const hash = createHash("sha256");
    // Read the authorized size only, even if the file grows while being checked.
    for await (const chunk of handle.createReadStream({ end: grant.size - 1, autoClose: false })) hash.update(chunk);
    if (hash.digest("hex") !== grant.sha256) throw new Error("Updater download does not match the verified release");
    assertUnchanged(entry, await lstat(file, { bigint: true }));
    return entry;
  } finally {
    await handle.close();
  }
}

async function verifyWindowsSignature(file) {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  if (!isAbsolute(root)) throw new Error("Windows signature verification is unavailable");
  const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference = 'Stop';" +
    "Import-Module \"$PSHOME\\Modules\\Microsoft.PowerShell.Security\";" +
    "function Get-Publisher($file) {" +
    "  $signature = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $file;" +
    "  if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { exit 1 };" +
    "  $signature.SignerCertificate.Subject" +
    "};" +
    "if ((Get-Publisher $env:OFFICEDEX_UPDATE_VERIFY_FILE) -cne (Get-Publisher $env:OFFICEDEX_UPDATE_RUNNING_EXE)) { exit 1 };" +
    "[Console]::WriteLine('verified')";
  const { stdout, stderr } = await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, OFFICEDEX_UPDATE_VERIFY_FILE: file, OFFICEDEX_UPDATE_RUNNING_EXE: process.execPath },
    windowsHide: true,
    timeout: 20_000, maxBuffer: 32_768,
  });
  if (stdout.trim() !== "verified" || stderr.trim()) throw new Error("Windows signature verification failed");
}

function waitForMacUpdate(nativeUpdater, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => finish(new Error(installError));
    const done = () => finish();
    function finish(error) {
      nativeUpdater.off("update-downloaded", done).off("update-not-available", fail).off("error", fail);
      signal.removeEventListener("abort", fail);
      if (error) reject(error);
      else resolve();
    }
    nativeUpdater.once("update-downloaded", done).once("update-not-available", fail).once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
    try { nativeUpdater.checkForUpdates(); }
    catch { fail(); }
  });
}

async function prepareMacUpdate(nativeUpdater, file, grant, signal) {
  // Pass the signed digest through to Squirrel so it checks the bytes it
  // actually receives, even if the cache changes during native preparation.
  const secret = `/${randomBytes(32).toString("hex")}`;
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === `${secret}/feed`) {
      const url = `http://127.0.0.1:${server.address().port}${secret}/update.zip`;
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ url, sha256: grant.sha256, size: grant.size }));
    } else if (request.method === "GET" && request.url === `${secret}/update.zip`) {
      response.writeHead(200, { "Content-Type": "application/zip", "Content-Length": grant.size, "Cache-Control": "no-store" });
      const stream = createReadStream(file, { end: grant.size - 1,
        flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) });
      stream.on("error", () => response.destroy());
      response.on("close", () => stream.destroy());
      stream.pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    signal.throwIfAborted();
    nativeUpdater.setFeedURL({ url: `http://127.0.0.1:${server.address().port}${secret}/feed` });
    await waitForMacUpdate(nativeUpdater, signal);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export function createUpdateChannel({ loadUpdater, nativeUpdater, platform = process.platform,
  verifySignature = verifyWindowsSignature, downloadTimeout = 20 * 60_000, installTimeout = 60_000 } = {}) {
  let updater;
  let running = false;
  let transfer;
  let downloaded;
  let installation;
  let nativePreparationStarted = false;
  let failure;

  function onUpdaterError() {
    if (installation?.handedOff) failure = { key: installation.key, message: installError };
  }

  async function download(grant, job) {
    let file;
    const onDownloaded = event => { file = event.downloadedFile; };
    const onProgress = event => {
      if (Number.isFinite(event.transferred)) job.bytesDone = Math.max(0, Math.min(grant.size, event.transferred));
    };
    try {
      if (!updater) {
        updater = await loadUpdater();
        updater.logger = null;
        updater.on("error", onUpdaterError);
      }
      if (job.cancelled) return;
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      updater.allowDowngrade = false;
      updater.allowPrerelease = grant.channel === "beta";
      updater.disableWebInstaller = true;
      updater.disableDifferentialDownload = true;
      updater.setFeedURL({ provider: "generic", url: grant.feedBase, channel: "latest" });
      const result = await updater.checkForUpdates();
      if (job.cancelled) return;
      bindMetadata(result, grant);
      job.token = result.cancellationToken;
      if (typeof job.token?.cancel !== "function") throw new Error("Updater did not supply a cancellation token");
      updater.on("update-downloaded", onDownloaded).on("download-progress", onProgress);
      await updater.downloadUpdate(job.token);
      if (job.cancelled) return;
      const entry = await verifyFile(file, grant);
      if (platform === "win32") {
        await verifySignature(file);
        assertUnchanged(entry, await lstat(file, { bigint: true }));
      }
      if (!job.cancelled) downloaded = { key: grant.key, file };
    } catch {
      if (!job.cancelled) failure = { key: grant.key, message: downloadError };
    } finally {
      clearTimeout(job.timer);
      updater?.off("update-downloaded", onDownloaded).off("download-progress", onProgress);
      if (transfer === job) transfer = undefined;
    }
  }

  async function runTransfers() {
    if (running) return;
    running = true;
    try {
      // AppUpdater owns one metadata/download state. Allow a cancelled transfer
      // to unwind before checking or downloading its replacement.
      while (transfer) await download(transfer.grant, transfer);
    } finally {
      running = false;
    }
  }

  function cancel() {
    if (transfer) {
      transfer.cancelled = true;
      clearTimeout(transfer.timer);
      transfer.token?.cancel();
      transfer = undefined;
    }
    downloaded = undefined;
    failure = undefined;
  }

  return {
    close() {
      cancel();
      installation?.controller.abort();
    },
    async request(action, authorization) {
      if (action === "cancel" && !installation) { cancel(); return {}; }
      const grant = authorize(authorization, platform);
      if (action === "status") {
        if (!grant) return emptyStatus;
        const downloading = transfer?.key === grant.key && !transfer.cancelled;
        const replaced = (transfer && !downloading) || (downloaded && downloaded.key !== grant.key);
        const lastError = failure?.key === grant.key ? failure.message : replaced ? superseded : undefined;
        return {
          downloading,
          downloadedPath: downloaded?.key === grant.key ? downloaded.file : null,
          ...(downloading ? { bytesDone: transfer.bytesDone, bytesTotal: grant.size } : {}),
          ...(lastError && { lastError }),
        };
      }
      if (!grant || installation || nativePreparationStarted) throw new Error(installError);
      if (action === "download") {
        if (transfer?.key === grant.key || downloaded?.key === grant.key) return {};
        cancel();
        const job = { grant, key: grant.key, bytesDone: 0 };
        transfer = job;
        job.timer = setTimeout(() => {
          cancel();
          failure = { key: grant.key, message: "Update download timed out" };
        }, downloadTimeout);
        job.timer.unref();
        void runTransfers();
        return {};
      }
      if (action !== "install" || downloaded?.key !== grant.key || transfer) throw new Error(installError);
      const file = downloaded.file;
      downloaded = undefined;
      const controller = new AbortController();
      installation = { key: grant.key, controller, handedOff: false };
      const timer = setTimeout(() => controller.abort(), installTimeout);
      timer.unref();
      try {
        const entry = await verifyFile(file, grant);
        controller.signal.throwIfAborted();
        if (platform === "win32") await verifySignature(file);
        else {
          if (!nativeUpdater) throw new Error(installError);
          // Squirrel validates the app signature before raising update-downloaded.
          // A native attempt is single-use, so a late event cannot authorize a retry.
          nativePreparationStarted = true;
          await prepareMacUpdate(nativeUpdater, file, grant, controller.signal);
        }
        assertUnchanged(entry, await lstat(file, { bigint: true }));
        controller.signal.throwIfAborted();
        installation.handedOff = true;
        updater.quitAndInstall();
        if (failure?.key === grant.key) throw new Error(installError);
        return {};
      } catch {
        failure = { key: grant.key, message: installError };
        throw new Error(installError);
      } finally {
        clearTimeout(timer);
        // A successful handoff is single-use. A Windows verification failure
        // before launch may still be recovered with a new verified download.
        if (failure?.key === grant.key) installation = undefined;
      }
    },
  };
}
