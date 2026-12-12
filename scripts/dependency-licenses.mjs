import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { artifactDigest } from "./license-artifact-digest.mjs";
import { sha256, walkReleaseFiles } from "./release-font-inventory.mjs";

const licenseName = /^(?:licen[cs]e|copying|notice|third[-_ ]party[-_ ](?:licen[cs]es?|notices?))(?:$|[.-])/i;
const optionalStat = path => lstat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
});

async function noticeFiles(directory) {
  const notices = {};
  for (const name of (await readdir(directory)).filter(name => licenseName.test(name)).sort()) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid package notice: ${name}`);
    notices[name] = await readFile(path, "utf8");
  }
  return notices;
}

async function packageNotice(directory) {
  const { name, version, license } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  if (!name || !version) throw new Error("Bundled dependency lacks a package name or version");
  let notices = await noticeFiles(directory);
  if (!Object.keys(notices).length && /^@rolldown\/binding-(?:darwin|win32)-(?:arm64|x64)(?:-msvc)?$/.test(name) && license === "MIT") {
    // The platform package is the native output of the same Rolldown release.
    const upstream = join(directory, "../../rolldown");
    const parent = (await optionalStat(join(upstream, "package.json")))?.isFile() ?
      JSON.parse(await readFile(join(upstream, "package.json"), "utf8")) : {};
    if (parent.name === "rolldown" && parent.version === version && parent.license === license) notices = await noticeFiles(upstream);
  }
  return { name, version, license: typeof license === "string" ? license : null, notices };
}

export async function artifactTreeDigest(root, skip) {
  const files = [];
  await walkReleaseFiles(root, async (path, read) => {
    files.push([path, artifactDigest(await read(), path)]);
  }, skip);
  return sha256(JSON.stringify(files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function sortNotices(entries) {
  return [...entries].sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"));
}

export function renderNotices(entries) {
  return sortNotices(entries).map(({ name, version, license, notices, source }) =>
    `${name}@${version} (${license ?? "see license text"})\n${Object.entries(notices)
      .map(([file, text]) => `${file}\n${text.trim()}`).join("\n\n")}${source ? `\nCorresponding source: ${source}` : ""}`)
    .join("\n\n") + "\n";
}

export async function bundledModuleNotices(inputs) {
  const packages = new Map();
  const visited = new Set();
  for (const input of [...inputs].sort()) {
    let directory = dirname(resolve(input.split("?")[0]));
    while (!visited.has(directory)) {
      visited.add(directory);
      if ((await optionalStat(join(directory, "package.json")))?.isFile()) {
        const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        if (manifest.name && manifest.version) {
          if (!manifest.name.startsWith("@officedex/")) {
            const entry = await packageNotice(directory);
            if (!Object.keys(entry.notices).length || entry.license === "MPL-2.0") {
              entry.sha256 = await artifactTreeDigest(directory, path => path === "node_modules");
            }
            packages.set(`${entry.name}@${entry.version}`, entry);
          }
          break;
        }
      }
      if (directory === dirname(directory) || basename(directory) === "node_modules") {
        throw new Error(`No package manifest for bundled dependency module ${basename(input)}`);
      }
      directory = dirname(directory);
    }
  }
  return sortNotices(packages.values());
}

export async function looseDependencyNotices(directory, { includeLocations = false } = {}) {
  const result = [];
  async function visitModules(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if ((entry.name === ".bin" && entry.isDirectory()) || (entry.name === ".package-lock.json" && entry.isFile())) continue;
      if (!entry.isDirectory() || entry.name.startsWith(".")) throw new Error(`Invalid bundled package entry: ${entry.name}`);
      const child = join(path, entry.name);
      if (entry.name.startsWith("@")) await visitModules(child);
      else {
        const entry = await packageNotice(child);
        if (includeLocations) entry.directory = child;
        result.push(entry);
        const nested = join(child, "node_modules");
        if ((await optionalStat(nested))?.isDirectory()) await visitModules(nested);
      }
    }
  }
  await visitModules(directory);
  return sortNotices(result);
}
