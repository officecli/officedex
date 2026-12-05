import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const main = "apps/desktop/main.mjs";
const host = "apps/host/main.mjs";
const shell = "apps/shell/dist";
const ripgrep = "vendor/ripgrep";
const fsWorker = "packages/harness-tools/src/authorized-fs.mjs";
const assetFiles = [
  "apps/desktop/preload.cjs", "apps/desktop/tabs.html", "apps/desktop/tabs.mjs",
  "apps/editor/index.html", "apps/editor/mount.mjs", "apps/editor/frame-clock.mjs",
  "apps/editor/sheet-workbook-executor.mjs", "apps/editor/print-pages.mjs", "apps/editor/print.css",
  "scripts/embedded-frame-clock.mjs", "internal/pptxeditor/assets/blank.pptx",
  "LICENSE", "THIRD_PARTY_NOTICES.md",
];

const require = createRequire(import.meta.url);
const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
function bundler() {
  try { return packaging("esbuild").build; }
  catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    return createRequire(require.resolve("vite"))("esbuild").build;
  }
}

// Electron requires the unpacked path for a subprocess that has no access to
// the archive. Match the packaged app directory without changing normal paths.
const unpackedFileURL = String.raw`
import { fileURLToPath as decodeFileURL } from "node:url";
function fileURLToPath(url) {
  return decodeFileURL(url).replace(/([\\/])app\.asar(?=[\\/](?:packages|vendor)[\\/])/, "$1app.asar.unpacked");
}
`;

function exists(path) {
  return lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

function moduleOutput(file) {
  return file.endsWith(".ts") ? file.replace(/\.ts$/, ".mjs") : file;
}

function importPath(from, to) {
  const path = relative(dirname(from), to).split(sep).join("/");
  return path.startsWith("../") ? path : `./${path}`;
}

function localModule(path) {
  const location = relative(root, path).split(sep).join("/");
  return /^(?:apps\/(?:desktop|host)\/|packages\/[a-z-]+\/src\/)/.test(location) &&
    /\.(?:mjs|ts)$/.test(location) && !/\.(?:d|test)\.ts$/.test(location);
}

async function copyAsset(source, destination) {
  const stat = await lstat(source);
  if (!stat.isFile()) throw new Error(`Expected a regular application input: ${source}`);
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

async function stageRipgrep(directory, platform, arch) {
  const toolsRequire = createRequire(join(root, "packages/harness-tools/package.json"));
  const rgRequire = createRequire(toolsRequire.resolve("@vscode/ripgrep"));
  const name = platform === "win32" ? "rg.exe" : "rg";
  const pkg = `@vscode/ripgrep-${platform}-${arch}`;
  let source;
  try { source = rgRequire.resolve(`${pkg}/bin/${name}`); }
  catch (cause) { throw new Error(`Install the locked optional dependency ${pkg} before staging this target.`, { cause }); }
  const target = join(directory, ripgrep, name);
  await copyAsset(source, target);
  if (platform !== "win32") await chmod(target, 0o755);
  await copyAsset(join(dirname(source), "../LICENSE"), join(directory, ripgrep, "LICENSE"));
  await writeFile(join(directory, ripgrep, "index.mjs"),
    `${unpackedFileURL}export const rgPath = fileURLToPath(new URL(${JSON.stringify(`./${name}`)}, import.meta.url));\n`);
}

async function stageModules(directory) {
  const build = bundler();
  const pending = new Set([join(root, main), join(root, host)]);
  const seen = new Set(pending);
  const targets = new Set();
  const dependencies = new Set();
  // Keep each first-party module at its original depth. The Host and sandbox
  // worker run directly from disk, and several modules locate assets by URL.
  while (pending.size) {
    const batch = [...pending];
    pending.clear();
    const entryPoints = batch.map(input => {
      const path = moduleOutput(relative(root, input));
      if (targets.has(path)) throw new Error(`Conflicting staged module path: ${path}`);
      targets.add(path);
      return { in: input, out: path.slice(0, -extname(path).length).split(sep).join("/") };
    });
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints,
      outdir: directory,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      metafile: true,
      legalComments: "eof",
      define: { "process.env.WS_NO_BUFFER_UTIL": '"1"', "process.env.WS_NO_UTF_8_VALIDATE": '"1"' },
      external: ["electron", "bufferutil", "utf-8-validate"],
      banner: { js: 'import { createRequire as __officedexCreateRequire } from "node:module";\nconst require = __officedexCreateRequire(import.meta.url);' },
      plugins: [{
        name: "officedex-app-layout",
        setup(context) {
          context.onResolve({ filter: /^electron-updater$/ }, () => ({ path: packaging.resolve("electron-updater") }));
          context.onResolve({ filter: /^node:url$/ }, args => {
            if (args.importer === join(root, fsWorker)) return { namespace: "unpacked-url", path: "node:url" };
          });
          context.onLoad({ filter: /.*/, namespace: "unpacked-url" }, () => ({
            contents: `${unpackedFileURL}export { fileURLToPath };`,
          }));
          context.onResolve({ filter: /^node:url$/, namespace: "unpacked-url" }, () => ({ path: "node:url", external: true }));
          context.onResolve({ filter: /^@vscode\/ripgrep$/ }, args => ({
            path: importPath(args.importer, join(root, ripgrep, "index.mjs")),
            external: true,
          }));
          context.onResolve({ filter: /^\.\.?\// }, async args => {
            if (!localModule(args.importer)) return;
            const input = resolve(args.resolveDir, args.path);
            if (!localModule(input) || await realpath(input) !== input) {
              return { errors: [{ text: `Missing or unsupported runtime module: ${args.path}` }] };
            }
            if (!seen.has(input)) {
              seen.add(input);
              pending.add(input);
            }
            return { path: importPath(moduleOutput(args.importer), moduleOutput(input)), external: true };
          });
        },
      }],
    });
    for (const input of Object.keys(metafile.inputs)) {
      if (input.split(/[\\/]/).includes("node_modules")) dependencies.add(resolve(root, input));
    }
  }
  return dependencies;
}

async function writeDependencyNotices(directory, inputs) {
  const licenses = new Map();
  const checked = new Map();
  for (const file of [...inputs].sort()) {
    let path = dirname(file);
    while (!checked.has(path) && basename(path) !== "node_modules") {
      const manifest = join(path, "package.json");
      if ((await exists(manifest))?.isFile()) {
        const { name, version, license } = JSON.parse(await readFile(manifest, "utf8"));
        if (name && version) {
          const display = `${name}@${version} (${license ?? "see license text"})`;
          const names = (await readdir(path)).filter(name => /^(?:licen[cs]e|copying|notice)(?:$|[.-])/i.test(name));
          const notices = [];
          for (const name of names.sort()) {
            const file = join(path, name);
            if ((await exists(file))?.isFile()) notices.push(`${name}\n${(await readFile(file, "utf8")).trim()}`);
          }
          if (!notices.length && name === "lazy-val" && version === "1.0.5" && license === "MIT") {
            notices.push(await readFile(new URL("./v2-packaging/lazy-val-LICENSE.txt", import.meta.url), "utf8"));
          }
          if (!notices.length) throw new Error(`Missing license notice for bundled dependency ${display}.`);
          licenses.set(display, notices.join("\n\n"));
          checked.set(path, true);
          break;
        }
      }
      const parent = dirname(path);
      if (path === parent) break;
      path = parent;
    }
  }
  const text = [...licenses].sort(([a], [b]) => a.localeCompare(b))
    .map(([dependency, notice]) => `${dependency}\n${notice}`).join("\n\n");
  await writeFile(join(directory, "BUNDLED_DEPENDENCY_LICENSES.txt"), `${text}\n`);
}

/**
 * Produce a standalone electron-builder app directory. The caller supplies
 * the product's extraResources separately.
 */
export async function stageApp(destination, { version, platform = process.platform, arch = process.arch } = {}) {
  if (typeof version !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) {
    throw new Error("A semantic version is required to stage the app.");
  }
  if (!["darwin", "win32", "linux"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error(`Unsupported app target: ${platform}-${arch}`);
  }
  if (typeof destination !== "string" || !destination.trim()) throw new Error("An app destination is required.");
  const requested = resolve(destination);
  const parent = await realpath(dirname(requested));
  const target = join(parent, basename(requested));
  const existing = await exists(target);
  if (existing && (!existing.isDirectory() || (await readdir(target)).length)) {
    throw new Error(`The app destination must be absent or empty: ${target}`);
  }
  for (const file of ["index.html", "officedex-logo.png"]) {
    if (!(await exists(join(root, shell, file)))?.isFile()) {
      throw new Error("Build the Shell first with pnpm --filter @officedex/shell build.");
    }
  }
  const staging = await mkdtemp(join(parent, ".officedex-app-"));
  try {
    const manifest = {
      name: "officedex", productName: "OfficeDex", version, type: "module", main,
      description: "The AI desktop workspace for documents, slides, and spreadsheets.",
      license: "GPL-3.0-only",
    };
    for (const file of assetFiles) await copyAsset(join(root, file), join(staging, file));
    await cp(join(root, shell), join(staging, shell), {
      recursive: true,
      async filter(source) {
        if (basename(source) === ".DS_Store" || basename(source).startsWith("._")) return false;
        const stat = await lstat(source);
        if (stat.isFile() || stat.isDirectory()) return true;
        throw new Error(`Unexpected entry in Shell dist: ${source}`);
      },
    });
    await stageRipgrep(staging, platform, arch);
    await writeDependencyNotices(staging, await stageModules(staging));
    await writeFile(join(staging, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    if (existing) await rmdir(target);
    await rename(staging, target);
    return target;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { version: { type: "string" }, platform: { type: "string" }, arch: { type: "string" } },
    });
    if (positionals.length !== 1) throw new Error("Usage: node scripts/pack-v2-app.mjs <destination> --version <version> [--platform <os>] [--arch <arch>]");
    console.log(await stageApp(positionals[0], values));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
