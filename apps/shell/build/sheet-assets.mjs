import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { isolateSheetSdkChunk } from "../../../scripts/sdk-sheet-chunks.mjs";
import { distributionBytes, prepareSdkDistribution, sheetRuntimeFile } from "../../../scripts/sdk-distribution.mjs";

const require = createRequire(import.meta.url);
const sdkRoot = path.dirname(require.resolve("@shimo/sdk-sheet/package.json"));
const directories = { "sdk-sheet": "lib", "sdk-sheet-locales": "locales" };

async function catalog(root = sdkRoot) {
  const files = new Map();
  async function add(directory, prefix) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = `${prefix}/${item.name}`;
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await add(file, name);
      if (item.isFile() && sheetRuntimeFile(name)) files.set(name, file);
    }
  }
  for (const [prefix, relative] of Object.entries(directories)) {
    await add(path.join(root, relative), prefix);
  }
  return files;
}

async function contents(file) {
  const bytes = distributionBytes(`sdk-sheet/${path.relative(sdkRoot, file)}`, await readFile(file));
  return file.endsWith(".chunk.js") ? isolateSheetSdkChunk(path.basename(file), bytes.toString("utf8")) : bytes;
}

export function sheetAssets() {
  let buildFiles;
  let temporary;
  async function clean() {
    if (temporary) await rm(temporary, { recursive: true, force: true });
    temporary = undefined;
  }
  return {
    name: "officedex-sheet-assets",
    async config(_config, { command }) {
      if (command !== "build") return;
      temporary = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-sdk-")));
      const modules = path.join(temporary, "node_modules");
      try {
        await prepareSdkDistribution(path.resolve(sdkRoot, "../.."), modules);
        buildFiles = await catalog(path.join(modules, "@shimo/sdk-sheet"));
      } catch (error) {
        await clean();
        throw error;
      }
      // The SDK loads these URLs from the files emitted by generateBundle.
      const external = [...buildFiles.keys()]
        .filter((name) => name.startsWith("sdk-sheet/") && /\.(svg|png)$/.test(name))
        .map((name) => `/${name}`);
      return { build: { sourcemap: false, rollupOptions: { external } } };
    },
    enforce: "pre",
    async resolveId(source) {
      if (!temporary || !/^@shimo\/(?:sdk-sheet|editor-sdk-core)(?:\/|$)/.test(source)) return;
      const staged = createRequire(path.join(temporary, "entry.cjs")).resolve(source);
      if (!staged.startsWith(temporary + path.sep)) throw new Error(`Unexpected SDK module: ${source}`);
      return this.resolve(staged, undefined, { skipSelf: true });
    },
    async buildEnd(error) {
      if (error) await clean();
    },
    closeBundle: clean,
    async configureServer(server) {
      const files = await catalog();
      server.middlewares.use(async (req, res, next) => {
        const file = files.get(new URL(req.url, "http://localhost").pathname.slice(1));
        if (!file) return next();
        try {
          const type = { ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json",
            ".css": "text/css", ".png": "image/png", ".wasm": "application/wasm" }[path.extname(file)];
          res.setHeader("Content-Type", type ?? "application/octet-stream");
          res.end(await contents(file));
        } catch (error) { next(error); }
      });
    },
    async generateBundle() {
      for (const [fileName, file] of buildFiles ?? await catalog()) {
        this.emitFile({ type: "asset", fileName, source: await contents(file) });
      }
    },
  };
}
