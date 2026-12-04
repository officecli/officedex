import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 200;
const MAX_SCANNED = 1024;
const STAGING_PREFIX = ".officedex-fs-";
const WORKER = fileURLToPath(import.meta.url);
const WORKER_FLAG = "--authorized-fs-worker";
const MAX_FRAME = 7 * MAX_BYTES;
const MAX_POLICY_BYTES = 96 * 1024;
const TIMEOUT_MS = 10_000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DOS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

class AuthorizedFsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AuthorizedFsError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new AuthorizedFsError(code, message);
}

async function checked(operation, signal) {
  signal?.throwIfAborted();
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AuthorizedFsError) throw error;
    signal?.throwIfAborted();
    switch (error?.code) {
      case "ENOENT": fail("NOT_FOUND", "The requested entry does not exist.");
      case "EEXIST": fail("ALREADY_EXISTS", "The requested file already exists.");
      case "EACCES":
      case "EPERM":
      case "EROFS":
      case "EXDEV":
      case "ELOOP":
      case "ENOTDIR":
        fail("ACCESS_DENIED", "The requested path is inaccessible.");
      default: fail("IO_ERROR", "The filesystem operation could not be completed.");
    }
  }
}

function portableName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 255 &&
    name.isWellFormed() && Buffer.byteLength(name) <= 255 &&
    !/[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/.test(name) && !DOS_DEVICE.test(name) &&
    !name.toLowerCase().startsWith(STAGING_PREFIX);
}

function pathParts(path, allowRoot = false) {
  if (allowRoot && (path === "." || path === "")) return [];
  if (typeof path !== "string" || path.length > 1024 || Buffer.byteLength(path) > 1024) {
    fail("INVALID_PATH", "Expected a bounded, root-relative path.");
  }
  const parts = path.split("/");
  if (parts.length > 32 || !parts.every(portableName)) {
    fail("INVALID_PATH", "Expected a root-relative path with ordinary file names.");
  }
  return parts;
}

function bound(value, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    fail("LIMIT_EXCEEDED", "The requested limit is out of range.");
  }
}

function info(path) {
  return lstat(path, { bigint: true, throwIfNoEntry: false }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

function sameEntry(a, b) {
  return !!a && !!b && identity(a) === identity(b);
}

function identity(entry) {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

function within(root, candidate) {
  const key = value => value.normalize("NFC").toLowerCase();
  const nested = relative(key(root), key(candidate));
  return nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}

function blocked(root, candidate, entry, write) {
  const rules = write ? [...root.excluded, ...root.protected] : root.excluded;
  return rules.some(rule => within(rule.path, candidate) ||
    (entry && rule.identity && identity(entry) === rule.identity));
}

function sameFile(a, b) {
  return sameEntry(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function regularFile(entry) {
  return entry?.isFile() && entry.nlink === 1n;
}

function changed() {
  fail("PATH_CHANGED", "The authorized path changed during the operation.");
}

async function walk(root, parts, write = false) {
  let absolute = root.path;
  const head = await info(absolute);
  if (!head?.isDirectory() || identity(head) !== root.identity || relative(absolute, await realpath(absolute))) changed();
  const entries = [head];
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    if (blocked(root, absolute, undefined, write)) fail("ACCESS_DENIED", "This entry is outside the grant.");
    const entry = await info(absolute);
    const leaf = index === parts.length - 1;
    if (!entry) {
      if (!leaf || !write) fail("NOT_FOUND", "The requested entry does not exist.");
    } else if (entry.dev !== head.dev || !(entry.isDirectory() || (leaf && regularFile(entry))) ||
        blocked(root, absolute, entry, write) || relative(absolute, await realpath(absolute))) {
      fail("ACCESS_DENIED", "Only ordinary files and directories in the authorized root are accessible.");
    }
    entries.push(entry);
  }
  return { absolute, entries, leaf: entries.at(-1) };
}

async function pinDirectory(parts, expected) {
  if (!sameEntry(expected.entries[0], await info("."))) changed();
  for (const [index, part] of parts.entries()) {
    process.chdir(part);
    if (!sameEntry(expected.entries[index + 1], await info("."))) changed();
  }
}

function verify(original, current) {
  if (!original.entries.every((entry, index) => {
    const now = current.entries[index];
    if (!entry || !now) return entry === now;
    return entry.isFile() ? sameFile(entry, now) : sameEntry(entry, now);
  })) changed();
}

function decode(bytes) {
  try {
    return UTF8.decode(bytes);
  } catch {
    fail("INVALID_ENCODING", "The file is not valid UTF-8 text.");
  }
}

async function readText(root, parts, limit, signal) {
  const original = await walk(root, parts);
  if (!regularFile(original.leaf)) fail("ACCESS_DENIED", "Expected an ordinary file.");
  if (original.leaf.size > BigInt(limit)) fail("LIMIT_EXCEEDED", "The file exceeds the read limit.");
  await pinDirectory(parts.slice(0, -1), original);
  const handle = await open(parts.at(-1), constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!regularFile(opened) || !sameFile(original.leaf, opened)) changed();
    verify(original, await walk(root, parts));
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== Number(opened.size) || !sameFile(opened, await handle.stat({ bigint: true }))) changed();
    verify(original, await walk(root, parts));
    signal?.throwIfAborted();
    return { content: decode(bytes.subarray(0, length)), bytes: length };
  } finally {
    await handle.close();
  }
}

async function listDirectory(root, parts, limit, signal) {
  const original = await walk(root, parts);
  if (!original.leaf.isDirectory()) fail("ACCESS_DENIED", "Expected a directory.");
  await pinDirectory(parts, original);
  const dir = await opendir(".", { encoding: "buffer", bufferSize: 16 });
  const entries = [];
  let truncated = true;
  try {
    verify(original, await walk(root, parts));
    for (let scanned = 0; scanned < MAX_SCANNED; scanned++) {
      signal?.throwIfAborted();
      const item = await dir.read();
      if (!item) {
        truncated = false;
        break;
      }
      if (!item.isFile() && !item.isDirectory()) continue;
      let name;
      try { name = UTF8.decode(item.name); } catch { continue; }
      if (!portableName(name)) continue;
      const absolute = join(original.absolute, name);
      if (blocked(root, absolute, undefined, false)) continue;
      const candidate = await info(name).catch(error => {
        if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
      });
      if (candidate?.dev !== original.leaf.dev || !(candidate.isDirectory() || regularFile(candidate)) ||
          blocked(root, absolute, candidate, false)) continue;
      if (entries.length === limit) break;
      entries.push({ name, type: candidate.isDirectory() ? "directory" : "file" });
    }
    verify(original, await walk(root, parts));
    signal?.throwIfAborted();
    return { entries: entries.sort((a, b) => a.name.localeCompare(b.name)), truncated };
  } finally {
    await dir.close();
  }
}

async function writeText(root, parts, content, overwrite, staged, signal) {
  const original = await walk(root, parts, true);
  if (original.leaf) {
    if (!regularFile(original.leaf)) fail("ACCESS_DENIED", "Expected an ordinary file.");
    if (!overwrite) fail("ALREADY_EXISTS", "The requested file already exists.");
  }
  const parentParts = parts.slice(0, -1);
  const parent = await walk(root, parentParts);
  verify({ entries: original.entries.slice(0, -1) }, parent);
  await pinDirectory(parentParts, parent);
  signal?.throwIfAborted();
  const destination = parts.at(-1);
  const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  let created;
  let published = false;
  try {
    try {
      created = await handle.stat({ bigint: true });
      verify(parent, await walk(root, parentParts));
      if (!regularFile(created) || !sameEntry(created, await info(staged))) changed();
      signal?.throwIfAborted();
      await handle.writeFile(content, { signal });
      await handle.sync();
    } finally {
      await handle.close();
    }
    verify(original, await walk(root, parts, true));
    const stagedEntry = await info(staged);
    if (!regularFile(stagedEntry) || !sameEntry(created, stagedEntry)) changed();
    signal?.throwIfAborted();
    // Publish complete bytes. A create never replaces a destination.
    if (original.leaf) await rename(staged, destination);
    else await link(staged, destination);
    published = true;
    return { bytes: Buffer.byteLength(content) };
  } finally {
    if (created) {
      try {
        const remaining = await info(staged);
        if (sameEntry(created, remaining)) await unlink(staged);
        else if (remaining) changed();
      } catch {
        if (published) fail("WRITE_UNCERTAIN", "The file was published, but staging cleanup could not be verified.");
      }
    }
  }
}

async function policyPaths(root, paths = []) {
  if (!Array.isArray(paths) || paths.length > 2048 || paths.some(path =>
    typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096)) {
    fail("INVALID_ROOT", "Expected absolute grant policy paths.");
  }
  const entries = [];
  for (const path of new Set(paths.map(path => resolve(path)))) {
    if (within(path, root)) fail("INVALID_ROOT", "A grant policy cannot block the entire root.");
    if (!within(root, path)) continue;
    const entry = await info(path).catch(error => {
      if (!["EACCES", "EPERM", "ENOTDIR"].includes(error.code)) throw error;
    });
    entries.push({ path, ...(entry && { identity: identity(entry) }) });
  }
  return entries;
}

function seatbelt(root, { executable, bundle, frameworks, infoPlist }, operation, parts, staged) {
  const target = join(root.path, ...parts);
  const bindings = { root: root.path, executable, worker: WORKER, target };
  const profile = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    "(deny network*)",
    '(allow process-exec (literal (param "executable")))',
    '(allow file-read* file-map-executable (literal (param "executable")) (literal (param "worker")))',
    '(allow file-read-metadata file-test-existence (subpath (param "root")) (path-ancestors (param "root")))',
    '(allow file-read-metadata file-test-existence (path-ancestors (param "worker")) (path-ancestors (param "executable")))',
    "(deny file-write*)",
    '(allow file-write-data (literal "/dev/null"))',
  ];
  if (bundle) {
    Object.assign(bindings, { bundle, frameworks, infoPlist });
    profile.push(
      '(allow file-read* file-map-executable (subpath (param "frameworks")) (literal (param "infoPlist")))',
      '(allow file-read-metadata file-test-existence (subpath (param "bundle")) (path-ancestors (param "bundle")))',
    );
  }
  if (operation !== "write") {
    profile.push('(allow file-read-data (literal (param "target")))');
  } else {
    bindings.staged = join(dirname(target), staged);
    profile.push('(allow file-write* (literal (param "target")) (literal (param "staged")))');
  }
  for (const [rules, operations] of [[root.excluded, "file-read* file-write*"], [root.protected, "file-write*"]]) {
    for (const { path } of rules) {
      const key = `rule${Object.keys(bindings).length}`;
      bindings[key] = path;
      profile.push(`(deny ${operations} (subpath (param "${key}")))`);
    }
  }
  profile.push('(deny file-write* (literal (param "worker")) (literal (param "executable")))');
  if (bundle) profile.push('(deny file-write* (subpath (param "bundle")))');
  const args = [
    ...Object.entries(bindings).flatMap(([name, value]) => ["-D", `${name}=${value}`]),
    "-p", profile.join("\n"), executable, WORKER, WORKER_FLAG,
  ];
  if (args.reduce((bytes, value) => bytes + Buffer.byteLength(value) + 1, 0) > MAX_POLICY_BYTES) {
    fail("LIMIT_EXCEEDED", "The directory grant policy is too large.");
  }
  return args;
}

async function runConfined(root, runtime, operation, parts, settings, signal) {
  signal?.throwIfAborted();
  const staged = operation === "write" ? `${STAGING_PREFIX}${randomUUID()}` : undefined;
  const args = seatbelt(root, runtime, operation, parts, staged);
  const frame = JSON.stringify({ root, operation, parts, staged, ...settings });
  return new Promise((resolveResult, reject) => {
    const child = execFile("/usr/bin/sandbox-exec", args, {
      cwd: root.path,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      timeout: TIMEOUT_MS, maxBuffer: MAX_FRAME,
      signal, killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (error) {
        if (operation === "write" && child.pid) {
          reject(new AuthorizedFsError("WRITE_UNCERTAIN", "The confined write was interrupted. Check the destination before retrying."));
        } else if (signal?.aborted) {
          reject(signal.reason);
        } else {
          reject(new AuthorizedFsError("SANDBOX_UNAVAILABLE", "The confined filesystem worker could not complete."));
        }
        return;
      }
      try {
        const response = JSON.parse(stdout);
        if (response.error) reject(new AuthorizedFsError(response.error.code, response.error.message));
        else if (response.result) resolveResult(response.result);
        else throw new Error();
      } catch {
        reject(new AuthorizedFsError(operation === "write" ? "WRITE_UNCERTAIN" : "IO_ERROR",
          "The confined filesystem worker returned an invalid result."));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(frame);
  });
}

async function worker() {
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > MAX_FRAME) fail("LIMIT_EXCEEDED", "The filesystem request is too large.");
      chunks.push(chunk);
    }
    const { root, operation, parts, maxBytes, limit, content, overwrite, staged } = JSON.parse(Buffer.concat(chunks));
    const result = await checked(() => {
      if (operation === "read") return readText(root, parts, maxBytes);
      if (operation === "list") return listDirectory(root, parts, limit);
      if (operation === "write" && root.writable) return writeText(root, parts, content, overwrite, staged);
      fail("ACCESS_DENIED", "Unknown or unauthorized filesystem operation.");
    });
    process.stdout.write(JSON.stringify({ result }));
  } catch (error) {
    const known = error instanceof AuthorizedFsError;
    process.stdout.write(JSON.stringify({ error: { code: known ? error.code : "IO_ERROR",
      message: known ? error.message : "The filesystem request failed." } }));
  }
}

async function workerRuntime() {
  const executable = await realpath(process.execPath);
  if (!process.versions.electron) return { executable };
  for (let dir = dirname(executable); dir !== dirname(dir); dir = dirname(dir)) {
    if (!/\.app\/Contents$/.test(dir)) continue;
    const frameworks = join(dir, "Frameworks");
    const framework = await info(join(frameworks, "Electron Framework.framework"));
    if (!framework?.isDirectory() || await realpath(frameworks) !== frameworks) continue;
    return { executable, bundle: dirname(dir), frameworks, infoPlist: join(dir, "Info.plist") };
  }
  fail("SANDBOX_UNAVAILABLE", "The Electron runtime bundle could not be verified.");
}

/**
 * The trusted Host supplies grants. Paths are slash-separated and relative
 * to a grant. "." lists the root.
 */
export async function createAuthorizedFs({ roots } = {}) {
  if (process.platform !== "darwin") fail("SANDBOX_UNAVAILABLE", "The confined filesystem worker is available on macOS.");
  if (!Array.isArray(roots) || roots.length > 32) fail("INVALID_ROOT", "Expected a bounded list of authorized roots.");
  const runtime = await checked(workerRuntime);
  const grants = new Map();
  for (const grant of roots) {
    if (!grant || typeof grant !== "object" || Array.isArray(grant)) fail("INVALID_ROOT", "Invalid directory grant.");
    const { id, path, writable = false, rootIdentity, excludedPaths, protectedPaths } = grant;
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id) || grants.has(id) ||
        typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || typeof writable !== "boolean" ||
        (rootIdentity !== undefined && (typeof rootIdentity !== "string" || !/^[0-9]+:[0-9]+:-?[0-9]+$/.test(rootIdentity)))) {
      fail("INVALID_ROOT", "Expected a unique local directory grant.");
    }
    const root = await checked(async () => {
      const source = resolve(path);
      const entry = await info(source);
      if (!entry?.isDirectory()) fail("INVALID_ROOT", "The authorized root is not a directory.");
      const canonical = await realpath(source);
      if (canonical === parse(canonical).root || !sameEntry(entry, await info(canonical)) ||
          (rootIdentity !== undefined && identity(entry) !== rootIdentity)) {
        fail("INVALID_ROOT", "The authorized root is not a stable local directory.");
      }
      const excluded = await policyPaths(canonical, excludedPaths);
      const protectedEntries = await policyPaths(canonical, protectedPaths);
      const root = { path: canonical, identity: identity(entry), writable, excluded, protected: protectedEntries };
      seatbelt(root, runtime, "list", []);
      return root;
    });
    grants.set(id, root);
  }

  function grant(id) {
    const root = grants.get(id);
    if (!root) fail("ACCESS_DENIED", "No matching directory grant.");
    return root;
  }

  return Object.freeze({
    async read({ rootId, path, maxBytes = MAX_BYTES, signal }) {
      const root = grant(rootId);
      bound(maxBytes, MAX_BYTES);
      const parts = pathParts(path);
      return runConfined(root, runtime, "read", parts, { maxBytes }, signal);
    },
    async write({ rootId, path, content, overwrite = false, signal }) {
      const root = grant(rootId);
      if (!root.writable) fail("ACCESS_DENIED", "The directory grant is read-only.");
      const parts = pathParts(path);
      if (typeof content !== "string" || typeof overwrite !== "boolean") {
        fail("INVALID_INPUT", "Expected UTF-8 text and an optional overwrite flag.");
      }
      if (content.length > MAX_BYTES || Buffer.byteLength(content) > MAX_BYTES) {
        fail("LIMIT_EXCEEDED", "The content exceeds the write limit.");
      }
      if (!content.isWellFormed()) fail("INVALID_ENCODING", "The content is not valid Unicode text.");
      return runConfined(root, runtime, "write", parts, { content, overwrite }, signal);
    },
    async list({ rootId, path = ".", limit = 100, signal }) {
      const root = grant(rootId);
      bound(limit, MAX_ENTRIES);
      const parts = pathParts(path, true);
      return runConfined(root, runtime, "list", parts, { limit }, signal);
    },
  });
}

if (process.argv[2] === WORKER_FLAG && process.argv[1] === WORKER) await worker();
