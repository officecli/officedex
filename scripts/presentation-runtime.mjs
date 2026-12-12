import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const viteEntry = "node_modules/vite/dist/node/index.js";
export const presentationHost = "quality/deps-golden/lib/node-presentation-host.mjs";
const diagramRoots = ["packages", "apps"].map(base =>
  `${base}/presentation-app/public/presentation-assets/diagram`);
export const presentationSsrEntries = Object.freeze([
  "packages/presentation-engine/src/mop/runtime/engine.ts",
  "packages/presentation-engine/src/mop/runtime/editor-document.ts",
  "packages/presentation-office-js/src/mop-editor-host.ts",
  "packages/presentation-office-js/src/index.ts",
  "packages/svg-slide/src/index.ts",
  "packages/presentation-engine/src/capabilities/smartart/diagram-insert-template.ts",
  "packages/presentation-engine/src/facade/drawing-api.ts",
  "packages/deps/smartart/src/index.ts",
  "packages/presentation-engine/src/browser/adapters/diagram-adapter.ts",
  "packages/presentation-engine/src/host/runtime.ts",
  "packages/presentation-engine/src/model/index.ts",
]);

async function artifactPath(root, relative, directory = false) {
  const parts = relative.split("/");
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = path.join(at, part);
    const info = await lstat(at);
    const wantsDirectory = directory || index < parts.length - 1;
    if (wantsDirectory ? !info.isDirectory() : !info.isFile() || !info.size) {
      throw new Error(`Invalid presentation runtime artifact: ${at}`);
    }
  }
  return at;
}

function supports(values, target) {
  return !values || (!values.includes(`!${target}`) &&
    (!values.some(value => !value.startsWith("!")) || values.includes(target)));
}

export async function presentationVitePackages(root, { platform, arch }) {
  const packages = new Set();
  async function visit(name, optional = false) {
    if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/i.test(name)) {
      throw new Error(`Invalid presentation dependency name: ${name}`);
    }
    const relative = `node_modules/${name}`;
    if (packages.has(relative)) return;
    let manifest;
    try {
      const file = await artifactPath(root, `${relative}/package.json`);
      manifest = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        if (optional && error.path !== path.join(root, relative, "package.json")) return;
        throw new Error(`Missing presentation dependency manifest: ${path.join(root, relative, "package.json")}`);
      }
      throw error;
    }
    if (manifest.name !== name || typeof manifest.version !== "string" || !manifest.version) {
      throw new Error(`Invalid presentation dependency manifest: ${relative}/package.json`);
    }
    if (!supports(manifest.os, platform) || !supports(manifest.cpu, arch)) {
      if (optional) return;
      throw new Error(`Incompatible presentation dependency ${name} for ${platform}-${arch}`);
    }
    packages.add(relative);
    const optionalDependencies = manifest.optionalDependencies ?? {};
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (!Object.hasOwn(optionalDependencies, dependency)) await visit(dependency);
    }
    for (const dependency of Object.keys(optionalDependencies)) await visit(dependency, true);
    for (const dependency of Object.keys(manifest.peerDependencies ?? {})) {
      if (!manifest.peerDependenciesMeta?.[dependency]?.optional) await visit(dependency);
    }
  }
  await visit("vite");
  await artifactPath(root, viteEntry);
  await artifactPath(root, "node_modules/vite/LICENSE.md");
  return packages;
}

export async function presentationBundle(root, { platform, arch }) {
  const metadataPath = await artifactPath(root, "runtime.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  if (metadata?.name !== "officedex-presentation-runtime" || metadata.platform !== platform || metadata.arch !== arch) {
    throw new Error(`Expected a compiled presentation release artifact for ${platform}-${arch}: ${metadataPath}`);
  }
  const manifestPath = await artifactPath(root, "dist-ssr/manifest.json");
  const { entryPoints } = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const entry of presentationSsrEntries) {
    if (!entryPoints || !Object.hasOwn(entryPoints, entry)) {
      throw new Error(`Missing compiled presentation runtime entry: ${entry}`);
    }
  }
  for (const name of new Set(Object.values(entryPoints))) {
    if (typeof name !== "string" || !/^[\w-]+$/.test(name)) {
      throw new Error(`Invalid compiled presentation runtime entry in ${manifestPath}`);
    }
    await artifactPath(root, `dist-ssr/${name}.js`);
  }
  await artifactPath(root, presentationHost);
  let diagrams;
  for (const relative of diagramRoots) {
    try {
      await artifactPath(root, relative, true);
      diagrams = relative;
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!diagrams) throw new Error(`Missing compiled presentation SmartArt resources in ${root}`);
  for (const kind of ["lo", "qs", "cs"]) {
    const directory = await artifactPath(root, `${diagrams}/${kind}`, true);
    const definitions = (await readdir(directory)).filter(name => name.endsWith(".json"));
    if (!definitions.length) throw new Error(`Missing SmartArt definitions in ${directory}`);
    for (const name of definitions) await artifactPath(root, `${diagrams}/${kind}/${name}`);
  }
  return { entries: new Set(presentationSsrEntries.map(entry => entryPoints[entry])), diagrams, metadata };
}

const probe = `
  import { registerHooks } from "node:module";
  import { isAbsolute, relative, resolve, sep } from "node:path";
  import { fileURLToPath, pathToFileURL } from "node:url";
  const [root, cacheDir, viteEntry, host, ...entries] = process.argv.slice(1);
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (result.url.startsWith("node:")) return result;
      const local = result.url.startsWith("file:") && relative(root, fileURLToPath(result.url));
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
        throw new Error("Presentation dependency resolved outside its artifact: " + result.url);
      }
      return result;
    }
  });
  const load = file => import(pathToFileURL(resolve(root, file)).href);
  const { createServer } = await load(viteEntry);
  const server = await createServer({
    root, cacheDir, configFile: false, envFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    for (const name of entries) await load("dist-ssr/" + name + ".js");
    await load(host);
  } finally {
    await server.close();
  }
`;

export async function verifyPresentationRuntime(root, {
  platform, arch, hostPlatform = process.platform, hostArch = process.arch,
}) {
  const { entries } = await presentationBundle(root, { platform, arch });
  await presentationVitePackages(root, { platform, arch });
  if (platform !== hostPlatform || arch !== hostArch) return { probed: false };
  const cache = await mkdtemp(path.join(tmpdir(), "officedex-ppt-probe-"));
  try {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    await exec(process.execPath, [
      "--input-type=module", "--eval", probe, await realpath(root), cache, viteEntry, presentationHost, ...entries,
    ], { cwd: cache, env, timeout: 30_000, maxBuffer: 256 * 1024, windowsHide: true });
  } catch (error) {
    const diagnostics = [error.stderr?.trim(), error.stdout?.trim()].filter(Boolean).join("\n");
    const failure = error.killed ? `probe killed (${error.signal})` : `probe failed (${error.code ?? error.signal})`;
    throw new Error(`Cannot load packaged presentation runtime in ${root}: ${diagnostics || failure}`);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
  return { probed: true };
}
