import assert from "node:assert/strict";
import { createPrivateKey, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateSigningKey, readBakedPublicKey, signManifest } from "../../../scripts/manifest-signing.mjs";
import { MANIFEST_URLS } from "../../../scripts/update-channel.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createUpdates, releaseUpdateKey, updateManifestUrls } from "../src/updates.mjs";

const status = { method: "GET", pathname: "/v1/update/status" };
const check = { method: "POST", pathname: "/v1/update/check" };
const key = generateSigningKey();
const privateKey = createPrivateKey(key.privateKeyPem);
const defaults = { currentVersion: "2.0.0", publicKey: key.publicKeyBase64 };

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

test("accepts the exact Go/Node interop fixture and coalesces concurrent status and check", async t => {
  const root = await setup(t);
  const fixture = name => readFile(new URL(`../../../internal/appupdate/testdata/${name}`, import.meta.url));
  const snapshot = { manifest: await fixture("manifest.json"), signature: await fixture("manifest.json.sig") };
  const publicKey = (await fixture("public-key.txt")).toString().trim();
  const calls = [];
  const service = createUpdates(root, { currentVersion: "0.0.1", publicKey, fetch: feed(snapshot, calls) });
  const [first, second] = await Promise.all([service.route(status), service.route(check)]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, second);
  assert.equal(first.body.release.version, JSON.parse(snapshot.manifest).version);
  assert.deepEqual(calls, [updateManifestUrls.stable, updateManifestUrls.stable + ".sig"]);
});

test("uses the persisted channel and preserves a verified mandatory release across offline restart", async t => {
  const root = await setup(t);
  await writeFile(join(root, "settings.json"), JSON.stringify({ updateChannel: "beta" }));
  const calls = [];
  const service = createUpdates(root, { ...defaults, fetch: feed(signed({ minSupportedVersion: "2.0.1" }), calls) });
  const first = await service.route(status);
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
  assert.equal((await service.route(status)).body.mandatory, true);
  snapshot = signed({ version: "2.0.0", mandatory: false });
  const stale = await service.route(check);
  assert.equal(stale.body.mandatory, true);
  assert.match(stale.body.lastError, /Unable to refresh/);
  snapshot = { ...signed(), signature: "invalid" };
  const invalid = await service.route(check);
  assert.equal(invalid.body.mandatory, true);
  assert.equal(invalid.body.latestVersion, "2.1.0");
});

test("fails closed with missing, corrupt, or unverified policy for a packaged version", async t => {
  const root = await setup(t);
  const directory = join(root, "v2", "updates");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "stable.json"), JSON.stringify({
    manifestUrl: updateManifestUrls.stable,
    manifest: Buffer.from('{"version":"2.1.0","mandatory":false}').toString("base64"),
    signature: Buffer.from(signed().signature).toString("base64"),
  }));
  const service = createUpdates(root, { ...defaults, fetch: feed({ ...signed(), signature: "invalid" }) });
  assert.deepEqual(await service.route(status), { status: 503 });
  const unversioned = createUpdates(root, { fetch: () => assert.fail("Unknown version must fail closed") });
  assert.deepEqual(await unversioned.route(status), { status: 503 });
});

test("retains the 1.x version comparison and the network-free dev sentinel", async t => {
  const root = await setup(t);
  const service = createUpdates(root, { ...defaults, currentVersion: "v2.1.0-beta.1", fetch: feed(signed({ mandatory: true })) });
  const { body } = await service.route(status);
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

test("registers authenticated startup routes and leaves the installer endpoints outside this service", async t => {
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
