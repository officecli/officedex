import assert from "node:assert/strict";
import { createPrivateKey, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateSigningKey, readBakedPublicKey, signManifest } from "../../../scripts/manifest-signing.mjs";
import { MANIFEST_URLS } from "../../../scripts/update-channel.mjs";
import { attachUpdateChannel } from "../../desktop/host-channel.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createUpdateClient, createUpdates, releaseUpdateKey, updateManifestUrls } from "../src/updates.mjs";

const status = { method: "GET", pathname: "/v1/update/status" };
const check = { method: "POST", pathname: "/v1/update/check" };
const key = generateSigningKey();
const privateKey = createPrivateKey(key.privateKeyPem);
const defaults = { currentVersion: "2.0.0", publicKey: key.publicKeyBase64, manifestOverride: "" };

function signed(fields = {}) {
  const manifest = new TextEncoder().encode(JSON.stringify({ version: "2.1.0", ...fields }));
  return { manifest, signature: signManifest(manifest, privateKey) };
}

function feed(snapshot, calls = []) {
  return async (url, options) => {
    assert.ok(Object.values(updateManifestUrls).some(base => url === base || url === base + ".sig"));
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    calls.push(url);
    return new Response(url.endsWith(".sig") ? snapshot.signature : snapshot.manifest);
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-updates-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("uses the same feed URLs and baked public key as 1.x", () => {
  assert.deepEqual(updateManifestUrls, MANIFEST_URLS);
  assert.equal(releaseUpdateKey, readBakedPublicKey());
});

test("accepts the exact Go/Node interop fixture and coalesces concurrent checks without blocking status", async t => {
  const root = await setup(t);
  const fixture = name => readFile(new URL(`../../../test/fixtures/v2/legacy-update/${name}`, import.meta.url));
  const snapshot = { manifest: await fixture("manifest.json"), signature: await fixture("manifest.json.sig") };
  const publicKey = (await fixture("public-key.txt")).toString().trim();
  const calls = [];
  const service = createUpdates(root, { ...defaults, currentVersion: "0.0.1", publicKey, fetch: feed(snapshot, calls) });
  const initial = await service.route(status);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.updateAvailable, false);
  assert.equal(initial.body.mandatory, false);
  assert.equal(initial.body.release, null);
  assert.deepEqual(calls, []);
  const [first, second] = await Promise.all([service.route(check), service.route(check)]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, second);
  assert.equal(first.body.release.version, JSON.parse(snapshot.manifest).version);
  assert.deepEqual(calls, [updateManifestUrls.stable, updateManifestUrls.stable + ".sig"]);
});

test("status reads local cache immediately without waiting on background prime", async t => {
  const calls = [];
  const started = Promise.withResolvers();
  const verify = Promise.withResolvers();
  const service = createUpdates(await setup(t), { ...defaults, async fetch(url, options) {
    if (url.endsWith(".sig")) started.resolve();
    return feed(await verify.promise, calls)(url, options);
  } });
  const priming = service.prime();
  await started.promise;
  const before = await service.route(status);
  assert.equal(before.status, 200);
  assert.equal(before.body.mandatory, false);
  assert.equal(before.body.release, null);
  verify.resolve(signed({ mandatory: true }));
  await priming;
  assert.equal((await service.route(status)).body.mandatory, true);
  assert.equal(calls.length, 2);
});

test("a failed startup check does not block status and recovers when a signed check succeeds", async t => {
  let snapshot = { ...signed(), signature: "invalid" };
  const calls = [];
  const service = createUpdates(await setup(t), { ...defaults, fetch: (url, options) => feed(snapshot, calls)(url, options) });
  const failed = await service.route(check);
  assert.equal(failed.status, 200);
  assert.equal(failed.body.mandatory, false);
  assert.equal(failed.body.release, null);
  assert.match(failed.body.lastError, /Unable to refresh/);
  assert.equal((await service.route(status)).status, 200);
  assert.equal(calls.length, 2);
  snapshot = signed({ mandatory: true });
  assert.equal((await service.route(check)).body.mandatory, true);
  assert.equal(calls.length, 4);
});

test("shutting down the Host cancels both startup feed requests", async t => {
  const requests = [];
  const started = Promise.withResolvers();
  const service = createUpdates(await setup(t), { ...defaults, fetch(_url, { signal }) {
    requests.push(signal);
    if (requests.length === 2) started.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const priming = service.prime();
  await started.promise;
  service.close();
  await priming;
  assert.equal(requests.length, 2);
  assert.ok(requests.every(signal => signal.aborted));
});

test("uses the persisted channel and preserves a verified mandatory release across offline restart", async t => {
  const root = await setup(t);
  await writeFile(join(root, "settings.json"), JSON.stringify({ updateChannel: "beta" }));
  const calls = [];
  const service = createUpdates(root, { ...defaults, fetch: feed(signed({ minSupportedVersion: "2.0.1" }), calls) });
  const first = await service.route(check);
  assert.equal(first.status, 200);
  assert.equal(first.body.mandatory, true);
  assert.equal(first.body.updateChannel, "beta");
  assert.deepEqual(calls, [updateManifestUrls.beta, updateManifestUrls.beta + ".sig"]);

  let requests = 0;
  const offline = createUpdates(root, { ...defaults, fetch: async () => { requests++; throw new Error("Offline"); } });
  assert.deepEqual(await offline.route(status), first);
  assert.equal(requests, 0);
  const refresh = await offline.route(check);
  assert.equal(refresh.body.mandatory, true);
  assert.equal(refresh.body.release.version, "2.1.0");
  assert.match(refresh.body.lastError, /Unable to refresh/);
  assert.equal(requests, 2);
});

test("keeps mandatory policy when the public feed regresses or fails verification", async t => {
  const root = await setup(t);
  let snapshot = signed({ mandatory: true });
  const service = createUpdates(root, { ...defaults, fetch: (...args) => feed(snapshot)(...args) });
  assert.equal((await service.route(check)).body.mandatory, true);
  snapshot = signed({ version: "2.0.0", mandatory: false });
  const stale = await service.route(check);
  assert.equal(stale.body.mandatory, true);
  assert.match(stale.body.lastError, /Unable to refresh/);
  snapshot = { ...signed(), signature: "invalid" };
  const invalid = await service.route(check);
  assert.equal(invalid.body.mandatory, true);
  assert.equal(invalid.body.latestVersion, "2.1.0");
});

test("ignores corrupt cached policy on status while failing closed for unknown versions", async t => {
  const root = await setup(t);
  const directory = join(root, "v2", "updates");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "stable.json"), JSON.stringify({
    manifestUrl: updateManifestUrls.stable,
    manifest: Buffer.from('{"version":"2.1.0","mandatory":false}').toString("base64"),
    signature: Buffer.from(signed().signature).toString("base64"),
  }));
  const service = createUpdates(root, { ...defaults, fetch: feed({ ...signed(), signature: "invalid" }) });
  const corruptStatus = await service.route(status);
  assert.equal(corruptStatus.status, 200);
  assert.equal(corruptStatus.body.release, null);
  const corruptCheck = await service.route(check);
  assert.equal(corruptCheck.status, 200);
  assert.equal(corruptCheck.body.release, null);
  assert.match(corruptCheck.body.lastError, /Unable to refresh/);
  const unversioned = createUpdates(root, { fetch: () => assert.fail("Unknown version must fail closed") });
  assert.deepEqual(await unversioned.route(status), { status: 503 });
});

test("retains the 1.x version comparison and the network-free dev sentinel", async t => {
  const root = await setup(t);
  const service = createUpdates(root, { ...defaults, currentVersion: "v2.1.0-beta.1", fetch: feed(signed({ mandatory: true })) });
  const { body } = await service.route(check);
  assert.equal(body.latestVersion, "2.1.0");
  assert.equal(body.updateAvailable, false);
  assert.equal(body.mandatory, false);
  const dev = createUpdates(root, { currentVersion: "dev", fetch: () => assert.fail("Dev build must remain offline") });
  const before = await dev.route(status);
  const after = await dev.route(check);
  assert.equal(before.body.currentVersion, "dev");
  assert.equal(before.body.lastCheckedAt, null);
  assert.equal(after.body.updateAvailable, false);
  assert.ok(after.body.lastCheckedAt);
});

test("registers authenticated startup routes and keeps dev installation offline", async t => {
  const root = await setup(t);
  const service = createUpdates(root, { currentVersion: "dev" });
  const token = randomBytes(32).toString("hex");
  const host = await startGateway({ token, routes: [service.route], readEvents: () => [] });
  t.after(() => host.close());
  const rootUrl = `http://127.0.0.1:${host.port}`;
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(rootUrl + status.pathname)).status, 401);
  assert.equal((await fetch(rootUrl + status.pathname, { headers })).status, 200);
  assert.equal((await fetch(rootUrl + check.pathname, { method: "POST", headers })).status, 200);
  assert.equal((await fetch(rootUrl + check.pathname, { headers })).status, 405);
  assert.equal((await fetch(`${rootUrl}/v1/update/install`, { method: "POST", headers })).status, 404);
});

function ipcPair() {
  const parent = new EventEmitter();
  const child = new EventEmitter();
  for (const [source, destination] of [[parent, child], [child, parent]]) {
    source.connected = true;
    source.send = (message, callback) => setImmediate(() => {
      if (source.connected) destination.emit("message", structuredClone(message));
      callback?.(source.connected ? null : new Error("Disconnected"));
    });
  }
  return { parent, child, disconnect() {
    child.connected = parent.connected = false;
    child.emit("disconnect");
    parent.emit("disconnect");
  } };
}

test("authenticated Host requests drive the desktop over IPC using only the current signed platform asset", async t => {
  const root = await setup(t);
  const asset = { url: "https://release.example/signed.exe", sha256: "a".repeat(64), size: 100 };
  const other = { url: "https://release.example/signed.zip", sha256: "b".repeat(64), size: 200 };
  let snapshot = signed({ mandatory: true, assets: { "windows-amd64": asset, "darwin-arm64": other } });
  const ipc = ipcPair();
  const calls = [];
  let progress;
  attachUpdateChannel(ipc.parent, {
    async request(action, authorization) {
      calls.push({ action, authorization });
      if (action === "download") progress = { downloading: true, bytesDone: 7, bytesTotal: 100 };
      if (action === "status") return progress;
    },
    close() {},
  });
  const client = createUpdateClient(ipc.child);
  t.after(() => ipc.disconnect());
  const service = createUpdates(root, { ...defaults, arch: "x64", platform: "win32", desktop: client,
    fetch: (...args) => feed(snapshot)(...args) });
  const token = randomBytes(32).toString("hex");
  const host = await startGateway({ token, routes: [service.route], readEvents: () => [] });
  t.after(() => host.close());
  const request = (method, route, body) => fetch(`http://127.0.0.1:${host.port}/v1/update/${route}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  const forged = { channel: "beta", version: "99.0.0", asset: other };
  assert.equal((await request("POST", "download", forged)).status, 204);
  const status = await (await request("GET", "status")).json();
  assert.equal(status.mandatory, true);
  assert.equal(status.downloading, true);
  assert.equal(status.bytesDone, 7);
  progress = { downloading: false, downloadedPath: "/update/verified.exe" };
  assert.equal((await (await request("GET", "status")).json()).downloadedPath, "/update/verified.exe");
  assert.equal((await request("POST", "install", forged)).status, 204);
  const expected = { channel: "stable", manifestUrl: updateManifestUrls.stable, version: "2.1.0", asset };
  assert.deepEqual(calls, ["download", "status", "status", "install"].map(action => ({ action, authorization: expected })));
  assert.equal((await request("POST", "cancel")).status, 204);
  assert.equal(calls.at(-1).action, "cancel");

  snapshot = signed({ version: "2.2.0", assets: { "darwin-arm64": other } });
  assert.equal((await request("POST", "check")).status, 200);
  assert.equal((await request("POST", "install", forged)).status, 409);
  assert.equal(calls.at(-1).action, "cancel");
});

test("an unverified manifest cannot invoke desktop download or install", async t => {
  const installation = createUpdates(await setup(t), {
    ...defaults, fetch: feed({ ...signed(), signature: "invalid" }),
    desktop: { request() { assert.fail("Unverified manifest reached desktop"); } },
  });
  for (const action of ["download", "install"]) {
    assert.equal((await installation.route({ method: "POST", pathname: `/v1/update/${action}` })).status, 503);
  }
});

test("a signed mandatory policy cannot authorize a malformed platform installer", async t => {
  const root = await setup(t);
  const service = createUpdates(root, {
    ...defaults, platform: "darwin", arch: "x64",
    desktop: { request() { assert.fail("Malformed installer reached Desktop"); } },
    fetch: feed(signed({ mandatory: true, assets: {
      "darwin-amd64": { url: "http://release.example/app.zip", size: 1, sha256: "a".repeat(64) },
    } })),
  });
  const result = await service.route(check);
  assert.equal(result.body.mandatory, true);
  assert.match(result.body.lastError, /No verified installer/);
  assert.equal((await service.route({ method: "POST", pathname: "/v1/update/download" })).status, 409);
});

test("an HTTPS manifest override keeps detached verification and supplies the same feed to Desktop", async t => {
  const root = await setup(t);
  const asset = { url: "https://release.example/app.zip", size: 1, sha256: "a".repeat(64) };
  const snapshot = signed({ assets: { "darwin-arm64": asset } });
  const manifestOverride = "https://updates.example/staging/release.json?mirror=1";
  const requests = [];
  let desktopGrant;
  const service = createUpdates(root, {
    ...defaults, platform: "darwin", arch: "arm64", manifestOverride,
    desktop: { request(_action, grant) { desktopGrant = grant; } },
    fetch(url) {
      requests.push(url);
      return new Response(url.includes(".sig?") ? snapshot.signature : snapshot.manifest);
    },
  });
  assert.equal((await service.route(check)).body.manifestUrl, manifestOverride);
  assert.equal(desktopGrant.manifestUrl, manifestOverride);
  assert.deepEqual(requests, [manifestOverride, "https://updates.example/staging/release.json.sig?mirror=1"]);
  const insecure = createUpdates(root, { ...defaults, manifestOverride: "http://updates.example/release.json",
    fetch: () => assert.fail("Insecure override reached the network") });
  assert.equal((await insecure.route(status)).status, 503);
});

test("IPC replies are correlated and pending requests reject on disconnect", async () => {
  const ipc = ipcPair();
  const slow = Promise.withResolvers();
  let closed = false;
  attachUpdateChannel(ipc.parent, {
    request: action => action === "install" ? slow.promise : action,
    close() { closed = true; },
  });
  const client = createUpdateClient(ipc.child);
  const failing = assert.rejects(client.request("install"), /unavailable/);
  assert.equal(await client.request("status"), "status");
  ipc.disconnect();
  await failing;
  assert.equal(closed, true);
  await assert.rejects(client.request("cancel"), /unavailable/);
  slow.resolve();
});
