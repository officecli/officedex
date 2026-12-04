import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createCredentialStore } from "../credential-store.mjs";
import { credentialChannel } from "./fixtures/credential-channel.mjs";

const providerId = "demo-provider";
const example = "synthetic-credential-for-unit-tests";
const get = { method: "get", providerId };
const set = (value, expectedRevision) => ({ method: "set", providerId, value, expectedRevision });
const remove = expectedRevision => ({ method: "delete", providerId, expectedRevision });

function testStorage() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(ciphertext) {
      const decipher = createDecipheriv("aes-256-gcm", key, ciphertext.subarray(0, 12));
      decipher.setAuthTag(ciphertext.subarray(12, 28));
      return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-credential-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, vault: join(root, "v2", "provider-credentials.v1") };
}

async function assertNoPlaintext(directory, value) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await assertNoPlaintext(path, value);
    else if (entry.isFile()) assert.equal((await readFile(path)).includes(value), false, entry.name);
  }
}

test("stores a private ciphertext vault and reloads provider revisions independently", async t => {
  const { root, vault } = await setup(t);
  const storage = testStorage();
  const store = createCredentialStore(root, storage);
  assert.deepEqual(store.get(providerId), { value: null, revision: 0 });
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(store.set(providerId, example, 0), { revision: 1 });
  assert.deepEqual(store.set("other-provider", `${example}-other`, 0), { revision: 1 });

  const reopened = createCredentialStore(root, storage);
  assert.deepEqual(reopened.get(providerId), { value: example, revision: 1 });
  assert.deepEqual(reopened.get("other-provider"), { value: `${example}-other`, revision: 1 });
  assert.deepEqual(await readdir(join(root, "v2")), ["provider-credentials.v1"]);
  if (process.platform !== "win32") assert.equal((await lstat(vault)).mode & 0o777, 0o600);
  await assertNoPlaintext(root, example);
});

test("rejects stale writes and deletes across store instances and preserves tombstones", async t => {
  const { root, vault } = await setup(t);
  const storage = testStorage();
  const first = createCredentialStore(root, storage);
  const second = createCredentialStore(root, storage);
  const stale = second.get(providerId);
  first.set(providerId, example, 0);
  const original = await readFile(vault);
  assert.throws(() => second.set(providerId, `${example}-stale`, stale.revision), { code: "credential_conflict" });
  assert.throws(() => second.delete(providerId, stale.revision), { code: "credential_conflict" });
  assert.deepEqual(await readFile(vault), original);
  assert.deepEqual(second.delete(providerId, 1), { revision: 2 });
  const reopened = createCredentialStore(root, storage);
  assert.deepEqual(reopened.get(providerId), { value: null, revision: 2 });
  assert.throws(() => first.set(providerId, example, 0), { code: "credential_conflict" });
  assert.throws(() => second.set(providerId, example, 1), { code: "credential_conflict" });
  assert.deepEqual(reopened.set(providerId, `${example}-new`, 2), { revision: 3 });
  await assertNoPlaintext(root, example);
});

test("fails closed with unavailable encryption, basic_text or a plaintext adapter", async t => {
  const { root } = await setup(t);
  for (const storage of [
    { isEncryptionAvailable: () => false },
    { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "basic_text" },
  ]) {
    const store = createCredentialStore(root, storage);
    for (const operation of [() => store.get(providerId), () => store.set(providerId, example, 0),
      () => store.delete(providerId, 0)]) assert.throws(operation, { code: "credential_unavailable" });
  }
  const plaintext = createCredentialStore(root, { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value) });
  assert.throws(() => plaintext.set(providerId, example, 0), { code: "credential_unavailable" });
  assert.deepEqual(await readdir(root), []);
});

test("leaves a previous vault intact when encryption or decoding fails", async t => {
  const { root, vault } = await setup(t);
  const storage = testStorage();
  createCredentialStore(root, storage).set(providerId, example, 0);
  const original = await readFile(vault);
  const failing = createCredentialStore(root, { ...storage, encryptString: () => { throw new Error("Keychain locked"); } });
  assert.throws(() => failing.set(providerId, `${example}-new`, 1), /Keychain locked/);
  assert.deepEqual(await readFile(vault), original);
  const corrupted = Buffer.from([1, 2, 3]);
  await writeFile(vault, corrupted);
  assert.throws(() => failing.get(providerId));
  assert.throws(() => failing.set(providerId, example, 0));
  assert.deepEqual(await readFile(vault), corrupted);
  assert.deepEqual(await readdir(join(root, "v2")), ["provider-credentials.v1"]);
});

test("refuses unsafe provider IDs, invalid revisions, and a linked storage directory", async t => {
  const { root } = await setup(t);
  const store = createCredentialStore(root, testStorage());
  assert.throws(() => store.set("../provider", example, 0), { code: "invalid_credential" });
  assert.throws(() => store.set(providerId, example), { code: "invalid_credential" });
  assert.throws(() => store.set(providerId, "  ", 0), { code: "invalid_credential" });
  const directory = join(root, "elsewhere");
  await mkdir(directory);
  await symlink(directory, join(root, "v2"), "junction");
  assert.throws(() => store.get(providerId), /Unsafe credential storage directory/);
  assert.throws(() => store.set(providerId, example, 0), /Unsafe credential storage directory/);
  assert.deepEqual(await readdir(directory), []);
});

test("serializes compares across real Host children and keeps legacy IPC compatible", { timeout: 10_000 }, async t => {
  const { root } = await setup(t);
  const storage = testStorage();
  const first = await credentialChannel(root, storage);
  const second = await credentialChannel(root, storage);
  try {
    assert.deepEqual(Object.keys(first.connection).sort(), ["origin", "token"]);
    assert.deepEqual(await first.request(get), { ok: true, value: null, revision: 0 });
    const pair = await Promise.all([first.request(set(example, 0)), second.request(set(`${example}-other`, 0))]);
    assert.equal(pair.filter(reply => reply.ok).length, 1);
    for (const reply of pair) {
      if (reply.ok) assert.deepEqual(reply, { ok: true, revision: 1 });
      else assert.deepEqual(reply, { ok: false, error: "Credential operation failed", code: "credential_conflict" });
    }
    assert.deepEqual(await second.request(get), { ok: true, value: pair[0].ok ? example : `${example}-other`, revision: 1 });
    assert.deepEqual(await first.request(remove(1)), { ok: true, revision: 2 });
    assert.deepEqual(await second.request(get), { ok: true, value: null, revision: 2 });
    const encrypted = await first.request({ method: "encrypt", value: example });
    assert.equal(encrypted.ok, true);
    assert.deepEqual(await second.request({ method: "decrypt", value: encrypted.value }), { ok: true, value: example });
    await assertNoPlaintext(root, example);
  } finally { await Promise.all([first.close(), second.close()]); }
});

test("returns sanitized failures over the child channel", { timeout: 10_000 }, async t => {
  const { root } = await setup(t);
  const channel = await credentialChannel(root, {
    isEncryptionAvailable: () => true,
    encryptString() { throw new Error(example); },
  });
  try {
    assert.deepEqual(await channel.request(set(example, 0)),
      { ok: false, error: "Credential operation failed", code: "credential_store_failed" });
    assert.deepEqual(await channel.request({ method: "encrypt", value: example }), { ok: false, error: "Credential operation failed" });
    assert.deepEqual(await readdir(root), []);
  } finally { await channel.close(); }
});

const electron = process.env.OFFICEDEX_ELECTRON_BINARY;
if (electron && process.platform === "darwin") {
  test("macOS Electron safeStorage survives an application restart through real Host IPC", { timeout: 40_000 }, async t => {
    const { root, vault } = await setup(t);
    const fixture = fileURLToPath(new URL("./fixtures/credential-electron.mjs", import.meta.url));
    for (const phase of ["write", "restart"]) {
      const env = { ...process.env, OFFICEDEX_DEV_USER_DATA_DIR: root, OFFICEDEX_CREDENTIAL_PROBE_PHASE: phase };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await promisify(execFile)(electron, [fixture], { env, timeout: 15_000 });
      assert.match(stdout, new RegExp(`Credential probe ${phase} passed on Electron \\d+`));
      t.diagnostic(stdout.trim());
      assert.ok((await lstat(vault)).size > 0);
      await assertNoPlaintext(root, "synthetic-credential-for-electron-ipc-probe");
    }
  });
}
