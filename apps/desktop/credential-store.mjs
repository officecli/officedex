import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const filename = "provider-credentials.v1";
const maxValueBytes = 16 * 1024;
const maxVaultBytes = 1024 * 1024;
const empty = { revision: 0, value: null };

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

export function requireCredentialEncryption(storage) {
  if (storage?.isEncryptionAvailable?.() !== true || storage.getSelectedStorageBackend?.() === "basic_text") {
    throw failure("credential_unavailable", "System credential storage unavailable");
  }
}

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function validValue(value) {
  return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value) <= maxValueBytes;
}

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_DIRECTORY || "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function load(path, storage) {
  const entry = stat(path);
  if (!entry) return new Map();
  if (!entry.isFile() || entry.nlink !== 1) throw new Error("Unsafe credential vault");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let ciphertext;
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || !file.size || file.size > maxVaultBytes) {
      throw new Error("Invalid credential vault file");
    }
    ciphertext = readFileSync(fd);
  } finally { closeSync(fd); }

  const snapshot = JSON.parse(storage.decryptString(ciphertext));
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries)) throw new Error("Invalid credential vault");
  const entries = new Map();
  for (const record of snapshot.entries) {
    const { providerId, revision, value } = record ?? {};
    if (!validId(providerId) || entries.has(providerId) || !Number.isSafeInteger(revision) || revision < 1 ||
        (value !== null && !validValue(value))) throw new Error("Invalid credential record");
    entries.set(providerId, { revision, value });
  }
  return entries;
}

/** Desktop's single main process serializes synchronous compare-and-replace transactions. */
export function createCredentialStore(userData, storage) {
  function access(providerId, change) {
    if (!validId(providerId)) throw failure("invalid_credential", "Invalid provider ID");
    requireCredentialEncryption(storage);
    if (typeof userData !== "string" || !isAbsolute(userData)) throw new Error("Invalid credential data directory");
    const base = stat(userData);
    if (base && !base.isDirectory()) throw new Error("Unsafe credential data directory");
    if (!base && !change) return { ...empty };
    if (!base) {
      mkdirSync(userData, { recursive: true, mode: 0o700 });
      if (!stat(userData)?.isDirectory()) throw new Error("Unsafe credential data directory");
    }
    const root = realpathSync(userData);
    const directory = join(root, "v2");
    const versioned = stat(directory);
    if (versioned && !versioned.isDirectory()) throw new Error("Unsafe credential storage directory");
    const path = join(directory, filename);
    const entries = load(path, storage);
    const current = entries.get(providerId) ?? empty;
    if (!change) return { ...current };

    if (change.expectedRevision !== current.revision) {
      throw failure("credential_conflict", "Credential has changed");
    }
    const revision = current.revision + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("Invalid credential revision");
    // Keep deletion revisions so an old writer cannot recreate a deleted credential.
    entries.set(providerId, { revision, value: change.value });
    const plaintext = JSON.stringify({ version: 1,
      entries: Array.from(entries, ([id, record]) => ({ providerId: id, ...record })) });
    const ciphertext = storage.encryptString(plaintext);
    if (!Buffer.isBuffer(ciphertext) || !ciphertext.length || ciphertext.equals(Buffer.from(plaintext))) {
      throw failure("credential_unavailable", "System credential encryption failed");
    }
    if (ciphertext.length > maxVaultBytes) throw failure("invalid_credential", "Credential storage limit exceeded");
    if (!versioned) mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!stat(directory)?.isDirectory()) throw new Error("Unsafe credential storage directory");
    const staging = join(directory, `.${filename}-${randomUUID()}`);
    let fd;
    try {
      fd = openSync(staging, "wx", 0o600);
      try {
        writeFileSync(fd, ciphertext);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(staging, path);
      try {
        syncDirectory(directory);
        syncDirectory(root);
      } catch {
        // The replacement is already visible. Retrying with the old revision would conflict.
        process.emitWarning("Credential revision saved; directory sync could not be confirmed");
      }
    } finally {
      if (fd !== undefined) {
        try { unlinkSync(staging); } catch { /* An abandoned staging file holds ciphertext. */ }
      }
    }
    return { revision };
  }

  function update(providerId, value, expectedRevision) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw failure("invalid_credential", "Expected a credential revision");
    }
    return access(providerId, { value, expectedRevision });
  }

  return {
    get: providerId => access(providerId),
    set(providerId, value, expectedRevision) {
      if (!validValue(value)) throw failure("invalid_credential", "Expected a credential value");
      return update(providerId, value, expectedRevision);
    },
    delete: (providerId, expectedRevision) => update(providerId, null, expectedRevision),
  };
}
