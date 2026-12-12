import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { distributionBytes, prepareSdkDistribution } from "./sdk-distribution.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const input = resolve(process.argv[2] ?? join(root, "node_modules"));
const vendor = join(root, "vendor");
const versions = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8")).packages;

// css-loader stores a map in slot 4 of [id, css, media, map, ...].
// Remove only literal maps, not the loader's JS or the compiled stylesheet.
function stripStyleMaps(file, text) {
  if (!text.includes("sourcesContent")) return text;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (source.parseDiagnostics.length) throw Error(`Cannot parse ${file}`);
  const maps = [];
  function visit(node) {
    if (ts.isArrayLiteralExpression(node)) {
      const map = node.elements[3];
      if (map && ts.isObjectLiteralExpression(map)) {
        const keys = new Set(map.properties.map(p => p.name?.text));
        if (["sources", "sourcesContent", "mappings", "version"].every(key => keys.has(key))) {
          maps.push([map.getStart(source), map.end]);
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const [start, end] of maps.reverse()) text = text.slice(0, start) + "null" + text.slice(end);
  return text;
}

async function stageI18n(target) {
  const source = join(input, "@shimo/simple-i18n");
  const { name, version, main, license } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  if (name !== "@shimo/simple-i18n" || license !== "MIT" || main !== "dist/i18n/index.js") {
    throw Error("Unexpected i18n package");
  }
  await mkdir(target);
  await writeFile(join(target, "package.json"), JSON.stringify({ name, version, main, license, private: true }, null, 2) + "\n");
  await copyFile(join(source, "LICENSE"), join(target, "LICENSE"));
  // No CLI, build-time extraction tools or dependencies are used by getS18n.
  const modules = ["i18n/index", "i18n/icu", "i18n/plural", "i18n/translator", "util/repeat"];
  for (const file of ["types.d.ts", ...modules.flatMap(m => [`${m}.js`, `${m}.d.ts`])]) {
    const out = join(target, "dist", file);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, distributionBytes(`${name}/dist/${file}`, await readFile(join(source, "dist", file))));
  }
}

const work = await mkdtemp(join(tmpdir(), "officedex-vendor-"));
try {
  const modules = join(work, "node_modules");
  await prepareSdkDistribution(input, modules);
  await stageI18n(join(modules, "@shimo/simple-i18n"));
  const archives = [];
  for (const name of ["editor-sdk-core", "sdk-sheet", "simple-i18n"]) {
    const dir = join(modules, "@shimo", name);
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    if (manifest.version !== versions[`node_modules/@shimo/${name}`].version) throw Error(`Unexpected version: ${name}`);
    for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".js")) continue;
      const path = join(file.parentPath, file.name);
      const text = await readFile(path, "utf8");
      const clean = stripStyleMaps(file.name, text);
      if (clean !== text) await writeFile(path, clean);
    }
    const [report] = JSON.parse(execFileSync("npm", [
      "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", work,
    ], { cwd: dir, encoding: "utf8" }));
    archives.push([report.filename, `${name}.tgz`]);
    console.log(`${manifest.name}@${manifest.version}: ${report.entryCount} files`);
  }
  await mkdir(vendor, { recursive: true });
  for (const [archive, target] of archives) await copyFile(join(work, archive), join(vendor, target));
} finally {
  await rm(work, { recursive: true, force: true });
}
