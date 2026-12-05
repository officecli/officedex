import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createUpdates, updateManifestUrls } from "../../../apps/host/src/updates.mjs";
import { generateManifest } from "./manifest.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const checkRoute = { method: "POST", pathname: "/v1/update/check" };
const statusRoute = { method: "GET", pathname: "/v1/update/status" };

// Exercise the real 1.x verification and status path. Only feed retrieval is replaced.
const legacyCheck = `package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"officedex/internal/appupdate"
)

func main() {
	const manifestURL = "https://updates.example.invalid/manifest.json"
	var cases []struct {
		CurrentVersion, Manifest, Signature, PublicKey string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&cases); err != nil {
		panic(err)
	}
	type result struct {
		Status appupdate.Status
		Error string
		InvalidSignature bool
	}
	results := make([]result, 0, len(cases))
	for _, c := range cases {
		key, err := appupdate.ParsePublicKey(c.PublicKey)
		if err != nil {
			panic(err)
		}
		manager, err := appupdate.New(appupdate.Options{
			ManifestURL: manifestURL,
			ManifestPublicKey: key,
			CurrentVersion: c.CurrentVersion,
			UpdatesDir: os.TempDir(),
			FetchManifest: func(_ context.Context, url string) ([]byte, error) {
				switch url {
				case manifestURL:
					return []byte(c.Manifest), nil
				case manifestURL + ".sig":
					return []byte(c.Signature), nil
				default:
					return nil, fmt.Errorf("unexpected fixture URL %q", url)
				}
			},
		})
		if err != nil {
			panic(err)
		}
		_, status, err := manager.CheckLatestStatus(context.Background())
		entry := result{Status: status}
		if err != nil {
			entry.Error = err.Error()
			entry.InvalidSignature = errors.Is(err, appupdate.ErrSignatureInvalid)
		}
		results = append(results, entry)
	}
	if err := json.NewEncoder(os.Stdout).Encode(results); err != nil {
		panic(err)
	}
}
`;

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
      if (check.rejection) {
        assert.deepEqual(result, { status: 503 });
        return;
      }
      assert.equal(result.status, 200);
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

async function checkLegacyGo(t) {
  const { root, checks } = await setup(t);
  const program = join(root, "check.go");
  const overlay = join(root, "overlay.json");
  // Give the temporary program an in-module path so Go permits the internal import.
  const programInModule = join(repoRoot, "test", "fixtures", "v2", "manifest-check.go");
  await writeFile(program, legacyCheck);
  await writeFile(overlay, JSON.stringify({ Replace: { [programInModule]: program } }));
  const results = JSON.parse(execFileSync("go", ["run", "-overlay", overlay, programInModule], {
    cwd: repoRoot,
    env: { ...process.env, GOTOOLCHAIN: "local", GOWORK: "off", GOPROXY: "off" },
    input: JSON.stringify(checks.map(({ input }) => ({
      ...input, manifest: input.manifest.toString("utf8"), signature: input.signature.toString("utf8"),
    }))),
    encoding: "utf8",
    timeout: 120_000,
  }));
  assert.equal(results.length, checks.length);

  for (const [index, check] of checks.entries()) {
    await t.test(check.name, () => {
      const { Status: status, Error: error, InvalidSignature: invalidSignature } = results[index];
      if (check.rejection) {
        if (check.rejection === "invalid signature") assert.equal(invalidSignature, true, error);
        else assert.match(error, /this build trusts/);
        assert.equal(status.latestVersion, null);
        assert.equal(status.updateAvailable, false);
        assert.equal(status.mandatory, false);
      } else {
        assert.equal(error, "");
        assert.equal(status.latestVersion, "2.0.0");
        assert.equal(status.updateAvailable, check.available);
        assert.equal(status.mandatory, check.forced);
      }
    });
  }
}

// Run before removing the 1.x updater: OFFICEDEX_V2_LEGACY_GO=1 node --test test/fixtures/v2/manifest.test.mjs
if (process.env.OFFICEDEX_V2_LEGACY_GO === "1") {
  test("1.x Go updater verifies fixture signatures and reports force-update decisions", checkLegacyGo);
}
