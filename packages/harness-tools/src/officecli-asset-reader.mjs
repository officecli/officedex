import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_PATH = fileURLToPath(import.meta.url);
const WORKER_FLAG = "--officecli-asset-reader";
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_STDOUT_BYTES = 12 * 1024 * 1024;
const SAFE_SEGMENT = /^[^\x00/\\]{1,255}$/;
const SAFE_FILENAME = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const SAFE_ASSET_NAME = /^[^\x00-\x1f\x7f/\\]{1,256}$/;
const DOS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

function supportsPosixFdConfinement() {
  return (
    process.platform !== "win32" &&
    typeof fsConstants.O_NOFOLLOW === "number" &&
    typeof fsConstants.O_DIRECTORY === "number" &&
    typeof fsConstants.O_NONBLOCK === "number"
  );
}

export function supportsConfinedAssetReader() {
  return supportsPosixFdConfinement() || process.platform === "win32";
}

function sameCanonicalPath(a, b, caseInsensitive) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!caseInsensitive) return a === b;
  return relative(a.normalize("NFC").toLowerCase(), b.normalize("NFC").toLowerCase()) === "";
}

function isSafeSegmentForMode(segment, win32Mode) {
  if (typeof segment !== "string" || !SAFE_SEGMENT.test(segment) || segment === "." || segment === "..") {
    return false;
  }
  if (win32Mode && (/[<>:"|?*\x00-\x1f\x7f]|[. ]$/.test(segment) || DOS_DEVICE.test(segment))) {
    return false;
  }
  return true;
}

/**
 * Anchors the Host-owned task output root so preview assets can only be read from
 * ordinary subdirectories beneath it:
 * - On POSIX (`mode: "posix"`): holds an open `O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`
 *   directory handle so `(dev, ino)` cannot be recycled while assets are read.
 * - On Windows (`mode: "win32"`): verifies non-symlink/non-junction directory via
 *   `lstat` + `realpath` and pins `(dev, ino, birthtimeNs)` + canonical root path.
 */
export async function openTaskRootAnchor(canonicalRoot, { mode } = {}) {
  if (!supportsConfinedAssetReader() || typeof canonicalRoot !== "string" || !canonicalRoot) {
    return undefined;
  }
  const effectiveMode = mode === "win32" ? "win32" : (supportsPosixFdConfinement() ? "posix" : "win32");
  if (effectiveMode === "win32") {
    try {
      const stat = await lstat(canonicalRoot, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
      const resolved = await realpath(canonicalRoot);
      if (!sameCanonicalPath(canonicalRoot, resolved, process.platform === "win32")) return undefined;
      return {
        mode: "win32",
        rootPath: resolved,
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
        birthtimeNs: stat.birthtimeNs.toString(),
        close: async () => {},
      };
    } catch {
      return undefined;
    }
  }
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  let handle;
  try {
    handle = await open(canonicalRoot, flags);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isDirectory()) {
      await handle.close().catch(() => {});
      return undefined;
    }
    return {
      mode: "posix",
      rootPath: canonicalRoot,
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      birthtimeNs: stat.birthtimeNs.toString(),
      close: () => handle.close().catch(() => {}),
    };
  } catch {
    await handle?.close().catch(() => {});
    return undefined;
  }
}

/**
 * Spawns an isolated short-lived worker whose CWD is anchored to `anchor.rootPath`:
 * - POSIX (`mode: "posix"`): verifies `(dev, ino)` matches the Host's still-open root handle,
 *   walks each relative directory segment via single-component `open(O_DIRECTORY | O_NOFOLLOW)` +
 *   `chdir` + `lstat(".")` identity check, and opens each candidate asset file via
 *   single-component `open(O_NOFOLLOW | O_NONBLOCK)` relative to the pinned CWD.
 * - Windows (`mode: "win32"`): walks each relative directory segment with `lstat` (rejecting
 *   symlinks & NTFS junctions), `realpath` containment equality, `chdir`, and `(dev, ino, birthtimeNs)`
 *   re-verification, then reads each regular file with pre-open `lstat`/`realpath` + `handle.stat()`
 *   identity pinning before & after bounded reads.
 * Both modes reject symlinks, hardlinks (`nlink !== 1`), cross-device files, oversized files,
 * and SHA-256 mismatches.
 */
export function readConfinedSlideAssets({
  anchor,
  relSegments,
  items,
  maxSlideBytes,
  maxAssets,
  timeoutMs,
  signal,
}) {
  if (!supportsConfinedAssetReader() || !anchor || !Array.isArray(relSegments) || relSegments.length === 0) {
    return Promise.resolve(undefined);
  }
  if (!Array.isArray(items) || items.length === 0 || maxSlideBytes < 0 || timeoutMs <= 0) {
    return Promise.resolve(undefined);
  }
  if (signal?.aborted) return Promise.resolve(undefined);

  const payload = JSON.stringify({
    mode: anchor.mode === "win32" ? "win32" : "posix",
    rootPath: anchor.rootPath,
    rootDev: anchor.dev,
    rootIno: anchor.ino,
    rootBirthtimeNs: anchor.birthtimeNs ?? "0",
    relSegments,
    items,
    maxSlideBytes,
    maxAssets,
    deadlineAt: Date.now() + timeoutMs,
  });
  if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) return Promise.resolve(undefined);

  const env = {
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.platform === "win32" && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  return new Promise(resolvePromise => {
    const child = execFile(
      process.execPath,
      [WORKER_PATH, WORKER_FLAG],
      {
        cwd: anchor.rootPath,
        env,
        timeout: timeoutMs,
        maxBuffer: MAX_STDOUT_BYTES,
        windowsHide: true,
        signal,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error || typeof stdout !== "string" || !stdout) {
          resolvePromise(undefined);
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          resolvePromise(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined);
        } catch {
          resolvePromise(undefined);
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(payload);
  });
}

async function readRegularFileInPinnedCwd(fileName, expectedDev, maxBytes, deadlineAt, { win32Mode, expectedDirPath, expectedDirStat }) {
  if (!SAFE_FILENAME.test(fileName) || Date.now() >= deadlineAt || maxBytes < 0) return undefined;
  let handle;
  try {
    let preIdentity;
    if (win32Mode) {
      if (DOS_DEVICE.test(fileName)) return undefined;
      const pre = await lstat(fileName, { bigint: true });
      if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n || pre.dev !== expectedDev) return undefined;
      if (pre.size < 0n || pre.size > BigInt(maxBytes)) return undefined;
      const expectedFilePath = join(expectedDirPath, fileName);
      if (!sameCanonicalPath(expectedFilePath, await realpath(fileName), process.platform === "win32")) {
        return undefined;
      }
      preIdentity = pre;
      handle = await open(fileName, fsConstants.O_RDONLY);
    } else {
      const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
      handle = await open(fileName, flags);
    }
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== expectedDev) return undefined;
    if (preIdentity && (stat.ino !== preIdentity.ino || stat.birthtimeNs !== preIdentity.birthtimeNs)) {
      return undefined;
    }
    if (stat.size < 0n || stat.size > BigInt(maxBytes)) return undefined;

    const chunks = [];
    let total = 0;
    if (stat.size > 0n) {
      const chunkBuf = Buffer.allocUnsafe(Math.min(Number(stat.size), 65536));
      while (true) {
        if (Date.now() >= deadlineAt) return undefined;
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) return undefined;
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
    }
    const after = await handle.stat({ bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== expectedDev ||
      after.ino !== stat.ino ||
      after.birthtimeNs !== stat.birthtimeNs ||
      after.size !== BigInt(total)
    ) {
      return undefined;
    }
    if (win32Mode) {
      const cwdAfter = await lstat(".", { bigint: true });
      if (
        !cwdAfter.isDirectory() ||
        cwdAfter.isSymbolicLink() ||
        cwdAfter.dev !== expectedDirStat.dev ||
        cwdAfter.ino !== expectedDirStat.ino ||
        cwdAfter.birthtimeNs !== expectedDirStat.birthtimeNs
      ) {
        return undefined;
      }
      const expectedFilePath = join(expectedDirPath, fileName);
      if (!sameCanonicalPath(expectedFilePath, await realpath(fileName), process.platform === "win32")) {
        return undefined;
      }
    }
    return Buffer.concat(chunks, total);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function runWorker() {
  if (!supportsConfinedAssetReader()) {
    process.stdout.write("{}");
    return;
  }
  let currentDir;
  try {
    const chunks = [];
    let reqBytes = 0;
    for await (const chunk of process.stdin) {
      reqBytes += chunk.length;
      if (reqBytes > MAX_REQUEST_BYTES) {
        process.stdout.write("{}");
        return;
      }
      chunks.push(chunk);
    }
    const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const win32Mode = req.mode === "win32" || !supportsPosixFdConfinement();
    const rootDev = BigInt(req.rootDev);
    const rootIno = BigInt(req.rootIno);
    const rootBirthtimeNs = req.rootBirthtimeNs !== undefined ? BigInt(req.rootBirthtimeNs) : undefined;
    const rootPath = typeof req.rootPath === "string" ? req.rootPath : "";
    const relSegments = Array.isArray(req.relSegments) ? req.relSegments : [];
    const items = Array.isArray(req.items) ? req.items : [];
    const maxSlideBytes = Number.isSafeInteger(req.maxSlideBytes) && req.maxSlideBytes >= 0 ? req.maxSlideBytes : -1;
    const maxAssets = Number.isSafeInteger(req.maxAssets) && req.maxAssets > 0 ? req.maxAssets : 0;
    const deadlineAt = Number.isFinite(req.deadlineAt) ? req.deadlineAt : Date.now() + 1500;
    if (relSegments.length === 0 || relSegments.length > 16 || items.length === 0 || maxSlideBytes < 0 || maxAssets === 0) {
      process.stdout.write("{}");
      return;
    }

    let expectedDirPath = rootPath;
    let expectedDirStat;

    if (win32Mode) {
      if (!rootPath) {
        process.stdout.write("{}");
        return;
      }
      const cwdStat = await lstat(".", { bigint: true });
      if (
        !cwdStat.isDirectory() ||
        cwdStat.isSymbolicLink() ||
        cwdStat.dev !== rootDev ||
        cwdStat.ino !== rootIno ||
        (rootBirthtimeNs !== undefined && cwdStat.birthtimeNs !== rootBirthtimeNs)
      ) {
        process.stdout.write("{}");
        return;
      }
      if (!sameCanonicalPath(rootPath, await realpath("."), process.platform === "win32")) {
        process.stdout.write("{}");
        return;
      }
      expectedDirStat = cwdStat;

      for (const segment of relSegments) {
        if (!isSafeSegmentForMode(segment, true)) {
          process.stdout.write("{}");
          return;
        }
        const nextExpected = join(expectedDirPath, segment);
        const segStat = await lstat(segment, { bigint: true });
        if (!segStat.isDirectory() || segStat.isSymbolicLink() || segStat.dev !== rootDev) {
          process.stdout.write("{}");
          return;
        }
        if (!sameCanonicalPath(nextExpected, await realpath(segment), process.platform === "win32")) {
          process.stdout.write("{}");
          return;
        }
        process.chdir(segment);
        const afterChdir = await lstat(".", { bigint: true });
        if (
          !afterChdir.isDirectory() ||
          afterChdir.isSymbolicLink() ||
          afterChdir.dev !== segStat.dev ||
          afterChdir.ino !== segStat.ino ||
          afterChdir.birthtimeNs !== segStat.birthtimeNs
        ) {
          process.stdout.write("{}");
          return;
        }
        if (!sameCanonicalPath(nextExpected, await realpath("."), process.platform === "win32")) {
          process.stdout.write("{}");
          return;
        }
        expectedDirPath = nextExpected;
        expectedDirStat = afterChdir;
      }
    } else {
      const dirFlags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
      // Step 1: Verify process CWD matches the Host's still-open root handle `(dev, ino)`.
      currentDir = await open(".", dirFlags);
      const cwdStat = await currentDir.stat({ bigint: true });
      if (!cwdStat.isDirectory() || cwdStat.dev !== rootDev || cwdStat.ino !== rootIno) {
        process.stdout.write("{}");
        return;
      }
      expectedDirStat = cwdStat;

      // Step 2: Step down each directory component with single-component `open(O_DIRECTORY | O_NOFOLLOW)`
      // + `chdir(segment)` + `lstat(".")` verification while holding `nextDir` open.
      for (const segment of relSegments) {
        if (!isSafeSegmentForMode(segment, false)) {
          process.stdout.write("{}");
          return;
        }
        const nextDir = await open(segment, dirFlags);
        try {
          const nextStat = await nextDir.stat({ bigint: true });
          if (!nextStat.isDirectory() || nextStat.dev !== rootDev) {
            await nextDir.close().catch(() => {});
            process.stdout.write("{}");
            return;
          }
          process.chdir(segment);
          const afterChdir = await lstat(".", { bigint: true });
          if (!afterChdir.isDirectory() || afterChdir.dev !== nextStat.dev || afterChdir.ino !== nextStat.ino) {
            await nextDir.close().catch(() => {});
            process.stdout.write("{}");
            return;
          }
          const prevDir = currentDir;
          currentDir = nextDir;
          expectedDirStat = afterChdir;
          await prevDir.close().catch(() => {});
        } catch {
          await nextDir.close().catch(() => {});
          process.stdout.write("{}");
          return;
        }
      }
    }

    // Step 3: Read each requested asset directly by single-component filename in pinned CWD.
    const output = Object.create(null);
    let slideBytes = 0;
    let count = 0;
    for (const item of items) {
      if (Date.now() >= deadlineAt || count >= maxAssets) break;
      const name = item?.name;
      const digest = item?.digest;
      const exts = item?.exts;
      if (
        typeof name !== "string" || !SAFE_ASSET_NAME.test(name) ||
        name === "." || name === ".." || name === "__proto__" || name === "constructor" || name === "prototype" ||
        typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
        !Array.isArray(exts)
      ) {
        continue;
      }
      const remaining = Math.max(0, maxSlideBytes - slideBytes);
      for (const ext of exts) {
        if (typeof ext !== "string" || !/^\.[a-z0-9]{1,8}$/.test(ext)) continue;
        const bytes = await readRegularFileInPinnedCwd(`${digest}${ext}`, rootDev, remaining, deadlineAt, {
          win32Mode,
          expectedDirPath,
          expectedDirStat,
        });
        if (!bytes) continue;
        if (createHash("sha256").update(bytes).digest("hex") !== digest) continue;
        output[name] = { data: bytes.toString("base64"), byteLength: bytes.length };
        slideBytes += bytes.length;
        count += 1;
        break;
      }
    }
    process.stdout.write(JSON.stringify(output));
  } catch {
    process.stdout.write("{}");
  } finally {
    await currentDir?.close().catch(() => {});
  }
}

if (
  process.argv[2] === WORKER_FLAG &&
  typeof process.argv[1] === "string" &&
  sameCanonicalPath(resolve(process.argv[1]), WORKER_PATH, process.platform === "win32")
) {
  await runWorker();
}
