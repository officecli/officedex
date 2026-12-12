import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Count regular-file payloads once per inode. Never traverse bundle symlinks.
export async function measureBundle(directory) {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw Error("Expected an unpacked application directory");
  const inodes = new Set();
  const groups = Object.create(null);
  const standaloneNode = [];
  let files = 0, symlinks = 0, bytes = 0, allocatedFileBytes = 0;
  async function walk(relative) {
    for (const name of (await readdir(path.join(root, relative))).sort()) {
      const entry = path.join(relative, name);
      const stat = await lstat(path.join(root, entry), { bigint: true });
      if (stat.isDirectory()) { await walk(entry); continue; }
      if (stat.isSymbolicLink()) { symlinks++; continue; }
      if (!stat.isFile()) throw Error(`Unexpected bundle entry: ${entry}`);
      files++;
      if (/^node(?:\.exe)?$/i.test(name)) standaloneNode.push(entry);
      const inode = `${stat.dev}:${stat.ino}`;
      if (inodes.has(inode)) continue;
      inodes.add(inode);
      const size = Number(stat.size);
      const parts = entry.split(path.sep);
      const depth = parts[0] === "Contents" ? (parts[1] === "Resources" ? 3 : 2) : 1;
      const group = parts.slice(0, depth).join("/");
      groups[group] = (groups[group] ?? 0) + size;
      bytes += size;
      allocatedFileBytes += Number(stat.blocks) * 512;
    }
  }
  await walk("");
  if (!files) throw Error("Application directory contains no regular files");
  return { bytes, allocatedFileBytes, files, symlinks, standaloneNode, groups };
}

async function archive(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) throw Error(`Invalid archive: ${file}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { name: path.basename(file), bytes: stat.size, sha256: hash.digest("hex") };
}

export async function measureDistribution(options) {
  const [previous, current, previousZip, currentZip] = await Promise.all([
    measureBundle(options["previous-app"]), measureBundle(options.app),
    archive(options["previous-zip"]), archive(options.zip),
  ]);
  const installedGrowth = current.bytes / previous.bytes - 1;
  const zipGrowth = currentZip.bytes / previousZip.bytes - 1;
  const referenceBytes = 673_000_000;
  return {
    previous: { bundle: previous, zip: previousZip },
    current: { bundle: current, zip: currentZip, ...(options.dmg && { dmg: await archive(options.dmg) }) },
    installedGrowth, zipGrowth, referenceBytes,
    belowReference: current.bytes < referenceBytes,
    needsGrowthReview: Math.max(installedGrowth, zipGrowth) > 0.15,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const names = ["previous-app", "app", "previous-zip", "zip", "dmg"];
  const { values } = parseArgs({ options: Object.fromEntries(names.map(name => [name, { type: "string" }])) });
  if (names.slice(0, 4).some(name => !values[name])) throw Error("Supply --previous-app --app --previous-zip --zip [--dmg]");
  const report = await measureDistribution(values);
  console.log(JSON.stringify(report, null, 2));
  if (!report.belowReference || report.needsGrowthReview) process.exitCode = 1;
}
