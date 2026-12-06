import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const version = "0.3.0-rc.22";
export const targets = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"];

function urlFor(file, env) {
  const base = env.OFFLINE_KIT_DIST_URL || env.OFFLINE_KIT_RELEASE_URL;
  if (!base) throw new Error("Set OFFLINE_KIT_DIST_URL or OFFLINE_KIT_RELEASE_URL to download Offline Kit");
  const relative = env.OFFLINE_KIT_DIST_URL ? `releases/${version}/${file}` : `v${version}/${file}`;
  return new URL(relative, base.endsWith("/") ? base : `${base}/`);
}

function pinnedArtifact(published, target) {
  if (published?.format !== 1 || published.version !== version) throw new Error("Unexpected Offline Kit release identity");
  const file = `officesdk-core-runtime-${version}-${target}.tar.gz`;
  const entry = published.artifacts?.[target];
  if (entry?.file !== file || typeof entry.sha256 !== "string" || !/^[\da-f]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    throw new Error(`Missing or invalid publisher digest, size or filename for ${target}`);
  }
  return { file, size: entry.size, sha256: entry.sha256 };
}

export function pinnedManifest(published) {
  const artifacts = {};
  for (const target of targets) {
    if (target === "x86_64-pc-windows-msvc" && !Object.hasOwn(published?.artifacts ?? {}, target)) continue;
    artifacts[target] = pinnedArtifact(published, target);
  }
  return { format: 1, version, artifacts };
}

async function get(file, env) {
  const response = await fetch(urlFor(file, env), { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${file}: HTTP ${response.status}`);
  }
  return response;
}

async function cached(path, entry) {
  let size;
  try { size = (await stat(path)).size; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (size !== entry.size) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex") === entry.sha256;
}

export async function fetchKit(target, lock, env = process.env) {
  if (!targets.includes(target)) throw new Error(`Unsupported Offline Kit target: ${target}`);
  const entry = pinnedArtifact(lock, target);
  const directory = join(env.OFFLINE_KIT_CACHE_DIR || join(homedir(), ".cache", "offline-kit"), "releases", version);
  const archive = join(directory, entry.file);
  await mkdir(directory, { recursive: true });
  if (await cached(archive, entry)) return archive;
  const staging = await mkdtemp(join(directory, ".download-"));
  try {
    const temp = join(staging, "archive");
    const response = await get(entry.file, env);
    const hash = createHash("sha256");
    let count = 0;
    const verify = new Transform({
      transform(chunk, _, done) {
        count += chunk.length;
        if (count > entry.size) return done(new Error("Offline Kit archive exceeds pinned size"));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
    if (count !== entry.size || hash.digest("hex") !== entry.sha256) throw new Error("Offline Kit archive does not match the lock");
    await rename(temp, archive);
    return archive;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { target: { type: "string" }, "print-lock": { type: "boolean" } } });
  if (values["print-lock"]) {
    const response = await get("release.json", process.env);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("Offline Kit release manifest exceeds 1 MiB");
      chunks.push(chunk);
    }
    console.log(JSON.stringify(pinnedManifest(JSON.parse(Buffer.concat(chunks).toString("utf8"))), null, 2));
    return;
  }
  if (!targets.includes(values.target)) throw new Error(`Use --target with one of: ${targets.join(", ")}`);
  const lock = JSON.parse(await readFile(new URL("./offline-kit.lock.json", import.meta.url), "utf8"));
  console.log(await fetchKit(values.target, lock));
}
const invokedAsScript = import.meta.main ?? (process.argv[1] &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
if (invokedAsScript) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
