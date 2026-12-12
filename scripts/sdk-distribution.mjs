import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packages = ["sdk-sheet", "editor-sdk-core"];
const sdkPath = /(?:^|\/)(?:sdk-sheet(?:-locales)?|editor-sdk-core|simple-i18n)(?:\/|$)/i;
const sourceFile = /(?<!\.d)\.[cm]?tsx?$|\.map$/i;
const scriptFile = /\.(?:[cm]?js|css|html?)$/i;
// Match a data payload, not css-loader's string for constructing a map URL.
const inlineMap = /sourceMappingURL\s*=\s*data:[^,\s"'`]*,[^\s"'`\\*)]+/i;
const mapComment = /(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=\s*(?!data:)[^\s"'`*]+/i;

export function checkSdkPayload(file, bytes) {
  const namedSdk = sdkPath.test(file);
  const bundle = /(?:^|\/)(?:offline-editor|offline-kit|dist-ssr|apps\/shell\/dist)(?:\/|$)/.test(file);
  if (!namedSdk && !bundle) return;
  if (sourceFile.test(file)) throw new Error(`SDK distribution contains a source or map file: ${file}`);
  if (!scriptFile.test(file) && !/\.json$|\.d\.[cm]?ts$/i.test(file)) return;
  const text = bytes.toString("utf8");
  if (inlineMap.test(text) || mapComment.test(text)) throw new Error(`SDK distribution contains a source map reference: ${file}`);
  if (/"sourcesContent"\s*:\s*\[\s*"/.test(text) && /"sources"\s*:\s*\[[^\]]*\.[cm]?tsx?"/i.test(text)) {
    throw new Error(`SDK distribution contains embedded TypeScript sources: ${file}`);
  }
}

export function sheetRuntimeFile(file) {
  return /\.(?:[cm]?js|css|svg|png|json|wasm|woff2?)$/i.test(file);
}

export function distributionBytes(file, bytes) {
  if (scriptFile.test(file) || /\.d\.[cm]?ts$/i.test(file)) {
    // Remove standalone compiler-generated trailing directives only. Anything
    // embedded in executable code is left intact and checked below.
    const text = bytes.toString("utf8");
    const clean = text.replace(/(?:^|\n)[ \t]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*[\r\n]*$/, "\n");
    if (text !== clean) bytes = Buffer.from(clean);
  }
  checkSdkPayload(file, bytes);
  return bytes;
}

export async function prepareSdkDistribution(modules, destination) {
  await mkdir(destination);
  try {
    for (const name of packages) {
      const input = path.join(modules, "@shimo", name);
      const target = path.join(destination, "@shimo", name);
      const manifest = JSON.parse(await readFile(path.join(input, "package.json"), "utf8"));
      if (manifest.name !== `@shimo/${name}`) throw new Error(`Unexpected package identity for ${name}`);
      await mkdir(target, { recursive: true });
      const metadata = Object.fromEntries(["name", "version", "main", "module", "type", "types", "exports", "typesVersions",
        "sideEffects", "dependencies", "peerDependencies", "optionalDependencies", "license", "copyright"]
        .filter(key => key in manifest).map(key => [key, manifest[key]]));
      await writeFile(path.join(target, "package.json"), JSON.stringify({ ...metadata, private: true }, null, 2) + "\n");
      for (const entry of await readdir(input, { withFileTypes: true, recursive: true })) {
        if (entry.isDirectory()) continue;
        const source = path.join(entry.parentPath, entry.name);
        const relative = path.relative(input, source).split(path.sep).join("/");
        const legal = /^(?:licen[cs]e|copying|notice|third[-_ ]party[-_ ]notices?)(?:$|[.-])/i.test(entry.name);
        const runtime = name === "sdk-sheet"
          ? /^(?:lib|locales)\//.test(relative) && sheetRuntimeFile(relative)
          : /^(?:esm|cjs)\/.*\.(?:js|json)$/.test(relative);
        const declaration = name === "sdk-sheet" ? relative === "index.d.ts" : /^types\/.*\.d\.ts$/.test(relative);
        if (!legal && !runtime && !declaration) continue;
        if (!entry.isFile() || !(await lstat(source)).isFile()) throw new Error(`Unexpected SDK entry: ${relative}`);
        const output = path.join(target, relative);
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, distributionBytes(`${name}/${relative}`, await readFile(source)));
      }
    }
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , modules, destination] = process.argv;
  if (!modules || !destination) throw new Error("Usage: node scripts/sdk-distribution.mjs <node_modules> <new-output-dir>");
  await prepareSdkDistribution(path.resolve(modules), path.resolve(destination));
}
