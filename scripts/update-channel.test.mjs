import assert from "node:assert/strict";
import test from "node:test";
import { updateManifestUrls } from "../apps/host/src/updates.mjs";

import {
  CHANNEL_10,
  CHANNEL_STABLE,
  MANIFEST_URLS,
  OBS_ORIGIN,
  assertVersionMatchesChannel,
  distArchiveDir,
  distManifestPath,
  forbiddenGitPaths,
  gitAddPaths,
  isPrereleaseChannel,
  obsManifestKey,
} from "./update-channel.mjs";

test("1.0 channel accepts 1.0.N and rejects everything else", () => {
  assert.deepEqual(assertVersionMatchesChannel(CHANNEL_10, "v1.0.1"), {
    channel: CHANNEL_10,
    version: "1.0.1",
  });
  assert.throws(() => assertVersionMatchesChannel(CHANNEL_10, "1.0.0-beta.1"), /1\.0\.N/);
  assert.throws(() => assertVersionMatchesChannel(CHANNEL_10, "0.5.43"), /1\.0\.N/);
  assert.throws(() => assertVersionMatchesChannel(CHANNEL_10, "1.1.0"), /1\.0\.N/);
});

test("stable channel accepts any plain x.y.z and rejects pre-release suffixes", () => {
  assert.deepEqual(assertVersionMatchesChannel(CHANNEL_STABLE, "0.5.43"), {
    channel: CHANNEL_STABLE,
    version: "0.5.43",
  });
  assert.deepEqual(assertVersionMatchesChannel(CHANNEL_STABLE, "v1.0.13"), {
    channel: CHANNEL_STABLE,
    version: "1.0.13",
  });
  assert.throws(() => assertVersionMatchesChannel(CHANNEL_STABLE, "1.0.0-beta.1"), /x\.y\.z/);
  assert.throws(() => assertVersionMatchesChannel("nightly", "0.5.43"), /unknown update channel/);
});

test("dist paths keep the legacy 1.0 channel under channels/1.0", () => {
  assert.equal(distManifestPath(CHANNEL_STABLE), "manifest.json");
  assert.equal(distManifestPath(CHANNEL_10), "channels/1.0/manifest.json");
  assert.equal(distArchiveDir(CHANNEL_10), "channels/1.0/archive");
  assert.deepEqual(gitAddPaths(CHANNEL_10), ["channels/1.0/"]);
  assert.deepEqual(forbiddenGitPaths(CHANNEL_10), ["manifest.json"]);
  assert.deepEqual(forbiddenGitPaths(CHANNEL_STABLE), ["channels/"]);
  assert.equal(isPrereleaseChannel(CHANNEL_10), true);
  assert.equal(isPrereleaseChannel(CHANNEL_STABLE), false);
});

test("the Host and publisher preserve the 1.x manifest URLs", () => {
  assert.deepEqual(updateManifestUrls, MANIFEST_URLS);
  assert.equal(MANIFEST_URLS[CHANNEL_10], "https://aichatoffice-test.obs.cn-north-4.myhuaweicloud.com/officedex/channels/1.0/manifest.json");
  assert.equal(MANIFEST_URLS[CHANNEL_STABLE], "https://raw.githubusercontent.com/officecli/officedex-dist/main/manifest.json");
  assert.equal(MANIFEST_URLS[CHANNEL_10], `${OBS_ORIGIN}/${obsManifestKey(CHANNEL_10)}`);
});

test("beta uses an isolated signed feed with plain versions", () => {
  assert.deepEqual(assertVersionMatchesChannel("beta", "1.0.14"), {channel: "beta", version: "1.0.14"});
  assert.throws(() => assertVersionMatchesChannel("beta", "1.0.14-beta.1"));
  assert.equal(distManifestPath("beta"), "channels/beta/manifest.json");
  assert.equal(distArchiveDir("beta"), "channels/beta/archive");
  assert.deepEqual(gitAddPaths("beta"), ["channels/beta/"]);
  assert.ok(forbiddenGitPaths("beta").includes("manifest.json"));
  assert.ok(forbiddenGitPaths("beta").includes("channels/1.0/"));
  assert.equal(isPrereleaseChannel("beta"), true);
  assert.equal(MANIFEST_URLS.beta, "https://raw.githubusercontent.com/officecli/officedex-dist/main/channels/beta/manifest.json");
});
