import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const presentationHost = "quality/deps-golden/lib/node-presentation-host.mjs";
const svgHost = "tools/lib/svg-slide-host.mjs";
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
  if (entryPoints["packages/svg-slide/src/index.ts"] !== "svg-slide") {
    throw new Error("Expected compiled presentation entry dist-ssr/svg-slide.js");
  }
  const entries = new Set(presentationSsrEntries.map(entry => entryPoints[entry]));
  if (entries.size !== presentationSsrEntries.length) throw new Error("Duplicate compiled presentation runtime entries");
  for (const name of Object.values(entryPoints)) {
    if (typeof name !== "string" || !/^[\w-]+$/.test(name)) {
      throw new Error(`Invalid compiled presentation runtime entry in ${manifestPath}`);
    }
    await artifactPath(root, `dist-ssr/${name}.js`);
  }
  // Cross-target builds cannot run the host probe. Check the flat SSR import graph there too.
  const { default: ts } = await import("typescript");
  const files = (await readdir(path.join(root, "dist-ssr"))).filter(name => name.endsWith(".js"));
  const available = new Set(files);
  for (const file of files) {
    if (!/^[\w-]+\.js$/.test(file)) throw new Error(`Invalid presentation bundle filename: ${file}`);
    const source = await readFile(await artifactPath(root, `dist-ssr/${file}`), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!isBuiltin(fileName) && !(fileName.startsWith("./") && available.has(fileName.slice(2)))) {
        throw new Error(`Missing or external presentation import in ${file}: ${fileName}`);
      }
    }
  }
  await artifactPath(root, presentationHost);
  await artifactPath(root, svgHost);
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
  return { entries, files, diagrams, metadata };
}

const probe = `
  import { registerHooks } from "node:module";
  import { isAbsolute, relative, resolve, sep } from "node:path";
  import { fileURLToPath, pathToFileURL } from "node:url";
  const [root, host, svgHost, ...files] = process.argv.slice(1);
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "vite" || specifier.startsWith("vite/") || specifier.split("/").includes("node_modules")) {
        throw new Error("Forbidden presentation dependency: " + specifier);
      }
      const result = next(specifier, context);
      if (result.url.startsWith("node:")) return result;
      const local = result.url.startsWith("file:") && relative(root, fileURLToPath(result.url));
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep) ||
          local.split(sep).includes("node_modules")) {
        throw new Error("Presentation dependency resolved outside its artifact: " + result.url);
      }
      return result;
    }
  });
  const load = file => import(pathToFileURL(resolve(root, file)).href);
  for (const file of files) await load("dist-ssr/" + file);
  await load(host);
  await load("tools/lib/mop-converter-client.mjs");
  const { createSvgSlideHost } = await load(svgHost);
  const slide = await createSvgSlideHost(root);
  try {
    if (slide.mode !== "bundle") throw new Error("Expected bundled SVG slide host");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">' +
      '<rect x="40" y="40" width="100" height="80" fill="#123456"/></svg>';
    const result = await slide.compiler.lintSvg(svg, {});
    if (!result.ok || !result.ir?.nodes?.length) {
      throw new Error("SVG compilation failed: " + JSON.stringify(result.diagnostics));
    }
  } finally {
    await slide.close();
  }
`;

export async function verifyPresentationRuntime(root, {
  platform, arch, hostPlatform = process.platform, hostArch = process.arch,
}) {
  const paths = await readdir(root, { recursive: true, withFileTypes: true });
  if (paths.some(file => file.name.toLowerCase() === "node_modules")) {
    throw new Error(`Packaged presentation runtime must not contain node_modules: ${root}`);
  }
  const { files } = await presentationBundle(root, { platform, arch });
  if (platform !== hostPlatform || arch !== hostArch) return { probed: false };
  const cache = await mkdtemp(path.join(tmpdir(), "officedex-ppt-probe-"));
  try {
    const env = { ...process.env, SVG_SLIDE_RUNTIME: "bundle", SVG_SLIDE_MEASURE: "estimate" };
    delete env.MOP_SSR_BUNDLE_DIR;
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    await exec(process.execPath, [
      "--input-type=module", "--eval", probe, await realpath(root), presentationHost, svgHost, ...files,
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
