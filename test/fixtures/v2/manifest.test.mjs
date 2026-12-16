import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUpdates, updateManifestUrls } from "../../../apps/host/src/updates.mjs";
import { generateManifest } from "./manifest.mjs";

const checkRoute = { method: "POST", pathname: "/v1/update/check" };
const statusRoute = { method: "GET", pathname: "/v1/update/status" };

async function readFixture(fixture) {
  return {
    manifest: await readFile(fixture.manifestPath),
    signature: await readFile(fixture.signaturePath),
    publicKey: (await readFile(fixture.publicKeyPath, "utf8")).trim(),
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const minimumDir = join(root, "minimum");
  const minimumFixture = await generateManifest(minimumDir);
  const mandatoryFixture = await generateManifest(join(root, "mandatory"), { mandatory: true, minSupportedVersion: "" });
  const minimum = await readFixture(minimumFixture);
  const mandatory = await readFixture(mandatoryFixture);

  assert.deepEqual((await readdir(minimumDir)).sort(), ["manifest.json", "manifest.json.sig", "public-key.txt"]);
  assert.equal(minimum.publicKey, minimumFixture.publicKeyBase64);
  assert.notEqual(minimum.publicKey, mandatory.publicKey, "each fixture uses a fresh key");
  assert.deepEqual(Object.keys(JSON.parse(minimum.manifest).assets).sort(), ["darwin-amd64", "darwin-arm64", "windows-amd64"]);

  const tamperedSignature = JSON.parse(minimum.signature);
  const rawSignature = Buffer.from(tamperedSignature.signature, "base64");
  rawSignature[0] ^= 1;
  tamperedSignature.signature = rawSignature.toString("base64");
  const checks = [
    { name: "below minimum", input: { ...minimum, currentVersion: "1.0.19" }, available: true, forced: true },
    { name: "at minimum", input: { ...minimum, currentVersion: "1.0.20" }, available: true, forced: false },
    { name: "above minimum", input: { ...minimum, currentVersion: "1.0.21" }, available: true, forced: false },
    { name: "mandatory flag", input: { ...mandatory, currentVersion: "1.0.21" }, available: true, forced: true },
    { name: "already current", input: { ...mandatory, currentVersion: "2.0.0" }, available: false, forced: false },
    {
      name: "manifest bytes changed",
      input: { ...minimum, currentVersion: "1.0.19", manifest: Buffer.concat([minimum.manifest, Buffer.from("\n")]) },
      rejection: "invalid signature",
    },
    {
      name: "signature bytes changed",
      input: { ...minimum, currentVersion: "1.0.19", signature: JSON.stringify(tamperedSignature) },
      rejection: "invalid signature",
    },
    {
      name: "different fixture key",
      input: { ...minimum, currentVersion: "1.0.19", publicKey: mandatory.publicKey },
      rejection: "wrong key",
    },
  ];
  return { root, checks };
}

test("2.0 Host verifies fixture signatures and reports force-update decisions", async t => {
  const { root, checks } = await setup(t);
  const manifestUrl = updateManifestUrls.stable;
  for (const [index, check] of checks.entries()) {
    await t.test(check.name, async () => {
      const userData = join(root, `host-${index}`);
      const { currentVersion, publicKey, manifest, signature } = check.input;
      const calls = [];
      const service = createUpdates(userData, {
        currentVersion, publicKey,
        fetch: async url => {
          calls.push(url);
          if (url === manifestUrl) return new Response(manifest);
          if (url === `${manifestUrl}.sig`) return new Response(signature);
          throw new Error(`Unexpected fixture URL ${url}`);
        },
      });
      const result = await service.route(checkRoute);
      assert.deepEqual(calls, [manifestUrl, `${manifestUrl}.sig`]);
      assert.equal(result.status, 200);
      if (check.rejection) {
        assert.equal(result.body.latestVersion, null);
        assert.equal(result.body.updateAvailable, false);
        assert.equal(result.body.mandatory, false);
        assert.equal(result.body.release, null);
        assert.match(result.body.lastError, /Unable to refresh/);
        return;
      }
      assert.equal(result.body.latestVersion, "2.0.0");
      assert.equal(result.body.updateAvailable, check.available);
      assert.equal(result.body.mandatory, check.forced);
      assert.deepEqual(result.body.release, check.available ? JSON.parse(manifest) : null);
      assert.equal(result.body.lastError, null);

      const reopened = createUpdates(userData, {
        currentVersion, publicKey,
        fetch: async url => {
          calls.push(url);
          throw new Error("Fixture feed is offline");
        },
      });
      assert.deepEqual(await reopened.route(statusRoute), result);
      assert.equal(calls.length, 2, "status should use the persisted signed feed");
    });
  }
});
