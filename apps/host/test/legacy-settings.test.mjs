import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderSettings } from "../src/provider-settings.mjs";

const endpoint = "https://provider.example.invalid/v1";
const fixtureKey = "sk-test-fixture-not-a-real-key-0000";
const provider = { type: "openai", baseUrl: `${endpoint}/`, model: "fixture-model", apiKey: fixtureKey };
const providerId = createHash("sha256").update(`openai\n${endpoint}`).digest("hex");
const prefsRoute = { method: "GET", pathname: "/v1/settings" };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-legacy-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = new Map();
  const writes = [];
  const credentials = {
    async get(id) { return entries.get(id) ?? { revision: 0, value: null }; },
    async set(id, value, expectedRevision) {
      assert.equal((await credentials.get(id)).revision, expectedRevision);
      const revision = expectedRevision + 1;
      entries.set(id, { revision, value });
      writes.push({ id, expectedRevision });
      return { revision };
    },
  };
  return {
    root, entries, writes, credentials,
    settingsPath: join(root, "v2", "settings.json"),
    open: () => createProviderSettings(root, { credentials }),
  };
}

test("explicit import projects 1.x settings and stores only the provider credential in the vault", async t => {
  const { root, settingsPath, entries, writes, open } = await fixture(t);
  const service = open();
  const workspace = join(root, "documents");
  const timestamp = "2025-01-02T03:04:00.000000000Z";
  const legacyPath = join(root, "settings.json");
  const legacy = {
    version: 1,
    workspaceDir: workspace,
    outputDir: join(root, "old-output"),
    onboardingCompletedAt: timestamp,
    updateChannel: "beta",
    defaults: { documentType: "xlsx", enableImages: false, enableWebSearch: true, imageQuality: "standard", extra: fixtureKey },
    proxy: { enabled: true, url: "socks5h://127.0.0.1:7890", extra: fixtureKey },
    imageWatermark: { showWatermark: false, preferenceSource: "user", extra: fixtureKey },
    waiting2048Enabled: true,
    usageAnalyticsEnabled: false,
    llmProvider: { ...provider, extra: fixtureKey },
    bridgeBinaryPath: join(root, "old-engine"),
    supportReportEndpoint: "https://support.example.invalid/report",
    supportReportToken: fixtureKey,
  };
  assert.equal((await service.route(prefsRoute)).body.workspaceDir, null);
  await writeFile(legacyPath, JSON.stringify(legacy));
  const sourceBytes = await readFile(legacyPath);
  assert.deepEqual(await Promise.all([service.importLegacy(legacy), service.importLegacy(legacy)]), [true, false]);
  assert.deepEqual(writes, [{ id: providerId, expectedRevision: 0 }]);
  assert.deepEqual(entries.get(providerId), { revision: 1, value: fixtureKey });
  assert.deepEqual(await readFile(legacyPath), sourceBytes);

  const saved = await readFile(settingsPath, "utf8");
  assert.equal(saved.includes(fixtureKey), false);
  assert.deepEqual(await readdir(join(root, "v2")), ["settings.json"]);
  assert.deepEqual(JSON.parse(saved), {
    version: 1, workspaceDir: workspace, outputDir: null, onboardingCompletedAt: timestamp, updateChannel: "beta",
    defaults: { documentType: "xlsx", enableImages: false, enableWebSearch: true, imageQuality: "standard" },
    proxy: { enabled: true, url: "socks5h://127.0.0.1:7890" },
    imageWatermark: { showWatermark: false, preferenceSource: "user" },
    waiting2048Enabled: true, usageAnalyticsEnabled: false, selectedModelId: "custom",
    llmProvider: { type: "openai", baseUrl: endpoint, model: "fixture-model", name: "fixture-model", protocol: "chat" },
  });

  const reopened = open();
  const settings = (await reopened.route(prefsRoute)).body;
  assert.equal(settings.llmProvider.apiKey, "[stored credential]");
  assert.equal(JSON.stringify(settings).includes(fixtureKey), false);
  assert.equal((await reopened.resolveProvider()).provider.apiKey, fixtureKey);
  await reopened.route({ method: "PATCH", pathname: "/v1/settings", body: { updateChannel: "stable" } });
  await reopened.route({ method: "PUT", pathname: "/v1/models/selection", body: { id: "official" } });
  const changed = await readFile(settingsPath);
  assert.equal(await open().importLegacy(legacy), false);
  assert.deepEqual(await readFile(settingsPath), changed);
  assert.equal(writes.length, 1);
  assert.equal((await open().resolveProvider()).provider.mode, "hosted");
});

test("legacy nullable and partial preferences use 1.x defaults and the deprecated workspace alias", async t => {
  const { root, writes, open } = await fixture(t);
  const service = open();
  const workspace = join(root, "formerly-output");
  assert.equal(await service.importLegacy({
    workspaceDir: null,
    outputDir: ` ${workspace} `,
    defaults: { documentType: "invalid", enableImages: "false", enableWebSearch: true },
    usageAnalyticsEnabled: false,
    imageWatermark: { showWatermark: false },
    proxy: { url: "http://127.0.0.1:7890" },
    llmProvider: { type: "official", apiKey: fixtureKey },
  }), true);
  const { body } = await service.route(prefsRoute);
  assert.equal(body.workspaceDir, workspace);
  assert.equal(body.outputDir, null);
  assert.deepEqual(body.defaults, { documentType: "pptx", enableImages: true, enableWebSearch: true, imageQuality: "premium" });
  assert.deepEqual(body.imageWatermark, { showWatermark: false, preferenceSource: "system" });
  assert.deepEqual(body.proxy, { enabled: false, url: "http://127.0.0.1:7890" });
  assert.equal(body.usageAnalyticsEnabled, false);
  assert.equal(body.llmProvider, null);
  assert.deepEqual(writes, []);
});

test("import preserves an existing vault revision including an explicit removal", async t => {
  for (const [label, value] of [["rotated", "fixture-rotated-key"], ["removed", null]]) {
    await t.test(label, async t => {
      const { entries, writes, open } = await fixture(t);
      entries.set(providerId, { revision: 3, value });
      const service = open();
      assert.equal(await service.importLegacy({ llmProvider: { ...provider, type: null } }), true);
      assert.deepEqual(writes, []);
      assert.deepEqual(entries.get(providerId), { revision: 3, value });
      if (value) assert.equal((await service.resolveProvider()).provider.apiKey, value);
      else await assert.rejects(service.resolveProvider(), { status: 409 });
    });
  }
});

test("retry after the vault stores the key but the IPC reply is lost", async t => {
  const { credentials, settingsPath, entries, writes, open } = await fixture(t);
  const set = credentials.set;
  credentials.set = async (...args) => {
    await set(...args);
    throw new Error(`IPC failed with fixture input ${args[1]}`);
  };
  const legacy = { llmProvider: provider, waiting2048Enabled: true };
  await assert.rejects(open().importLegacy(legacy), {
    status: 503, message: "Unable to import the legacy provider credential",
  });
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.deepEqual(entries.get(providerId), { value: fixtureKey, revision: 1 });

  const retry = open();
  assert.equal(await retry.importLegacy(legacy), true);
  assert.equal((await retry.route(prefsRoute)).body.waiting2048Enabled, true);
  assert.equal((await retry.resolveProvider()).provider.apiKey, fixtureKey);
  assert.equal(writes.length, 1);
  assert.equal((await readFile(settingsPath, "utf8")).includes(fixtureKey), false);
});

test("retry after publishing v2 settings fails skips the already saved credential", async t => {
  const { root, settingsPath, credentials, writes, open } = await fixture(t);
  const set = credentials.set;
  credentials.set = async (...args) => {
    const saved = await set(...args);
    await mkdir(settingsPath);
    return saved;
  };
  const legacy = { llmProvider: provider, updateChannel: "beta" };
  await assert.rejects(open().importLegacy(legacy));
  assert.deepEqual(await readdir(join(root, "v2")), ["settings.json"], "failed publish removed its staging file");
  await rm(settingsPath, { recursive: true });
  const retry = open();
  assert.equal(await retry.importLegacy(legacy), true);
  assert.equal((await retry.route(prefsRoute)).body.updateChannel, "beta");
  assert.equal((await retry.resolveProvider()).provider.apiKey, fixtureKey);
  assert.equal(writes.length, 1);
});

test("credential-bearing URLs are never copied into v2 settings or reported in import errors", async t => {
  const { settingsPath, writes, open } = await fixture(t);
  const service = open();
  await assert.rejects(service.importLegacy({
    llmProvider: { ...provider, baseUrl: `https://test:${fixtureKey}@provider.example.invalid/v1` },
  }), { status: 400, message: "Invalid provider endpoint" });
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });

  assert.equal(await service.importLegacy({
    proxy: { enabled: true, url: `http://test:${fixtureKey}@localhost:7890` },
  }), true);
  assert.deepEqual((await service.route(prefsRoute)).body.proxy, { enabled: true, url: "" });
  assert.equal((await readFile(settingsPath, "utf8")).includes(fixtureKey), false);
  assert.deepEqual(writes, []);
});
