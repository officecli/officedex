import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createUpdateChannel } from "../update-channel.mjs";

const bytes = Buffer.from("installer bytes");
const digest = algorithm => createHash(algorithm).update(bytes).digest(algorithm === "sha256" ? "hex" : "base64");

async function fixture(t, { platform = "win32", channel = "stable", sign, ...options } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "officedex-update-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = platform === "darwin" ? "OfficeDex-2.1.0-mac-arm64.zip" : "OfficeDex-2.1.0-win-x64.exe";
  const file = join(directory, filename);
  await writeFile(file, bytes);
  const grant = { channel, version: "2.1.0", asset: {
    url: `https://github.com/officecli/officedex/releases/download/v2.1.0/${filename}`,
    sha256: digest("sha256"), size: bytes.length,
  } };
  const updater = new EventEmitter();
  const nativeUpdater = new EventEmitter();
  const record = [];
  const result = {
    isUpdateAvailable: true,
    updateInfo: { version: grant.version, files: [{ url: filename, size: bytes.length, sha512: digest("sha512") }] },
    cancellationToken: { cancel() { record.push("cancel"); } },
  };
  updater.setFeedURL = feed => record.push(feed);
  updater.checkForUpdates = async () => result;
  updater.downloadUpdate = async token => {
    assert.equal(token, result.cancellationToken);
    record.push("download");
    updater.emit("update-downloaded", { downloadedFile: file });
    // MacUpdater resolves with an empty array and reports the file in the event.
    return platform === "darwin" ? [] : [file];
  };
  updater.quitAndInstall = () => record.push("install");
  nativeUpdater.setFeedURL = options => { nativeUpdater.feed = options.url; };
  nativeUpdater.on("error", error => updater.emit("error", error));
  nativeUpdater.checkForUpdates = () => nativeUpdater.emit("checking");
  const service = createUpdateChannel({
    platform, nativeUpdater, loadUpdater: async () => updater,
    verifySignature: sign ?? (async checked => { assert.equal(checked, file); record.push("authenticode"); }),
    ...options,
  });
  t.after(() => service.close());
  return { service, updater, nativeUpdater, record, result, file, grant, filename };
}

async function settled(service, grant) {
  for (let count = 0; count < 200; count++) {
    const status = await service.request("status", grant);
    if (!status.downloading) return status;
    await delay(5);
  }
  assert.fail("Download did not finish");
}

test("uses stable generic metadata and requires an explicit, verified Windows installation", async t => {
  const { service, updater, record, result, file, grant } = await fixture(t);
  // A generic feed can list multiple platform files, but only the signed one reaches the updater.
  result.updateInfo.files.push({ ...result.updateInfo.files[0], url: "other.exe" });
  await assert.rejects(service.request("install", grant));
  await service.request("download", grant);
  assert.deepEqual(await settled(service, grant), { downloading: false, downloadedPath: file });
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.disableWebInstaller, true);
  assert.equal(updater.disableDifferentialDownload, true);
  assert.deepEqual(result.updateInfo.files, [{
    url: grant.asset.url, size: bytes.length, sha512: digest("sha512"), sha2: grant.asset.sha256,
  }]);
  assert.deepEqual(record, [{
    provider: "generic", url: "https://raw.githubusercontent.com/officecli/officedex-dist/main/", channel: "latest",
  }, "download", "authenticode"]);
  await service.request("install", grant);
  assert.deepEqual(record.slice(-2), ["authenticode", "install"]);
  await assert.rejects(service.request("install", grant));
});

test("uses beta's separate generic feed and waits for native signature validation on Mac", async t => {
  const { service, updater, nativeUpdater, record, file, grant, result } = await fixture(t, { platform: "darwin", channel: "beta" });
  result.updateInfo.files[0].url = grant.asset.url;
  await service.request("download", grant);
  assert.deepEqual(await settled(service, grant), { downloading: false, downloadedPath: file });
  assert.equal(updater.allowPrerelease, true);
  assert.deepEqual(record, [{
    provider: "generic", url: "https://raw.githubusercontent.com/officecli/officedex-dist/main/channels/beta/", channel: "latest",
  }, "download"]);
  const checking = once(nativeUpdater, "checking");
  const installing = service.request("install", grant);
  await checking;
  const nativeFeed = await (await fetch(nativeUpdater.feed)).json();
  assert.equal(nativeFeed.sha256, grant.asset.sha256);
  assert.equal(nativeFeed.size, grant.asset.size);
  assert.deepEqual(Buffer.from(await (await fetch(nativeFeed.url)).arrayBuffer()), bytes);
  assert.equal(record.includes("install"), false);
  nativeUpdater.emit("update-downloaded");
  await installing;
  assert.equal(record.at(-1), "install");
});

test("fails closed for mismatched metadata, unverified bytes, and unsigned installers", async t => {
  for (const reason of ["version", "url", "size", "duplicate", "web package", "tampered bytes", "Windows signature"]) {
    await t.test(reason, async t => {
      const { service, grant, result, record, file } = await fixture(t, {
        sign: reason === "Windows signature" ? async () => { throw new Error("NotSigned"); } : undefined,
      });
      const info = result.updateInfo;
      if (reason === "version") info.version = "2.2.0";
      if (reason === "url") info.files[0].url = `https://other.invalid/${info.files[0].url}`;
      if (reason === "size") info.files[0].size++;
      if (reason === "duplicate") info.files.push({ ...info.files[0] });
      if (reason === "web package") info.packages = { x64: {} };
      if (reason === "tampered bytes") {
        const other = Buffer.alloc(bytes.length, "x");
        await writeFile(file, other);
        info.files[0].sha512 = createHash("sha512").update(other).digest("base64");
      }
      await service.request("download", grant);
      const status = await settled(service, grant);
      assert.equal(status.downloadedPath, null);
      assert.match(status.lastError, /Unable to download/);
      assert.equal(record.includes("download"), ["tampered bytes", "Windows signature"].includes(reason));
      await assert.rejects(service.request("install", grant));
      assert.equal(record.includes("install"), false);
    });
  }
});

test("rejects a stale download grant and rehashes a same-size cache modification before install", async t => {
  const { service, grant, record, file } = await fixture(t);
  await service.request("download", grant);
  assert.equal((await settled(service, grant)).downloadedPath, file);
  const next = { ...grant, version: "2.2.0" };
  assert.equal((await service.request("status", next)).downloadedPath, null);
  await assert.rejects(service.request("install", next));
  await writeFile(file, Buffer.alloc(bytes.length, "x"));
  await assert.rejects(service.request("install", grant));
  assert.equal(record.includes("install"), false);
});

test("cancels in-flight downloads and ignores late completion", async t => {
  const { service, updater, result, record, file, grant } = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  updater.downloadUpdate = async () => {
    started.resolve();
    await finish.promise;
    updater.emit("update-downloaded", { downloadedFile: file });
  };
  await service.request("download", grant);
  await started.promise;
  updater.emit("download-progress", { transferred: 3 });
  assert.deepEqual(await service.request("status", grant), {
    downloadedPath: null, downloading: true, bytesDone: 3, bytesTotal: bytes.length,
  });
  await service.request("cancel");
  assert.ok(record.includes("cancel"));
  assert.equal((await service.request("status", grant)).downloading, false);
  finish.resolve();
  await assert.rejects(service.request("install", grant));
  assert.equal((await service.request("status", grant)).downloadedPath, null);
  assert.equal(result.updateInfo.files[0].url, grant.asset.url);
});

test("Mac native signature failure cannot authorize a subsequent install", async t => {
  const { service, grant, nativeUpdater, record } = await fixture(t, { platform: "darwin" });
  await service.request("download", grant);
  assert.ok((await settled(service, grant)).downloadedPath);
  const checking = once(nativeUpdater, "checking");
  const installation = assert.rejects(service.request("install", grant));
  await checking;
  nativeUpdater.emit("error", new Error("Signature does not match installed app"));
  await installation;
  nativeUpdater.emit("update-downloaded");
  await assert.rejects(service.request("install", grant));
  assert.equal(record.includes("install"), false);
});

test("does not install if the Mac download changes during native preparation", async t => {
  const { service, grant, file, nativeUpdater, record } = await fixture(t, { platform: "darwin" });
  await service.request("download", grant);
  assert.ok((await settled(service, grant)).downloadedPath);
  const checking = once(nativeUpdater, "checking");
  const installation = assert.rejects(service.request("install", grant));
  await checking;
  await writeFile(file, Buffer.alloc(bytes.length, "x"));
  nativeUpdater.emit("update-downloaded");
  await installation;
  assert.equal(record.includes("install"), false);
});

test("a timed-out transfer cannot publish or install a late result", async t => {
  const { service, updater, record, grant, file } = await fixture(t, { downloadTimeout: 30 });
  const finish = Promise.withResolvers();
  updater.downloadUpdate = async () => {
    await finish.promise;
    updater.emit("update-downloaded", { downloadedFile: file });
  };
  await service.request("download", grant);
  const timedOut = await settled(service, grant);
  assert.match(timedOut.lastError, /Unable to download/);
  assert.ok(record.includes("cancel"));
  finish.resolve();
  assert.equal((await settled(service, grant)).downloadedPath, null);
  await assert.rejects(service.request("install", grant));
  assert.equal(record.includes("install"), false);
});

test("a newer signed release supersedes an active transfer without using its completion event", async t => {
  const { service, updater, result, record, grant, file } = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const next = { ...grant, version: "2.2.0" };
  let attempts = 0;
  updater.downloadUpdate = async () => {
    if (++attempts === 1) {
      started.resolve();
      await finish.promise;
    }
    updater.emit("update-downloaded", { downloadedFile: file });
  };
  await service.request("download", grant);
  await started.promise;
  await assert.rejects(service.request("install", grant));
  assert.match((await service.request("status", next)).lastError, /release changed/);
  await service.request("download", next);
  assert.ok(record.includes("cancel"));
  assert.equal(attempts, 1);
  result.updateInfo.version = next.version;
  finish.resolve();
  assert.equal((await settled(service, next)).downloadedPath, file);
  assert.equal((await service.request("status", grant)).downloadedPath, null);
  assert.equal(attempts, 2);
});

test("an authorized manifest mirror supplies the generic metadata directory", async t => {
  const { service, record, grant, file } = await fixture(t);
  const mirror = { ...grant, manifestUrl: "https://updates.example/staging/release.json?mirror=1" };
  await service.request("download", mirror);
  assert.equal((await settled(service, mirror)).downloadedPath, file);
  assert.deepEqual(record[0], { provider: "generic", url: "https://updates.example/staging/", channel: "latest" });
});
