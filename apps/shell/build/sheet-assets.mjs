import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { isolateSheetSdkChunk } from "../../../scripts/sdk-sheet-chunks.mjs";

const require = createRequire(import.meta.url);
const sdkRoot = path.dirname(require.resolve("@shimo/sdk-sheet/package.json"));
const directories = { "sdk-sheet": "lib", "sdk-sheet-locales": "locales" };

async function catalog() {
  const files = new Map();
  async function add(directory, prefix) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = `${prefix}/${item.name}`;
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await add(file, name);
      if (item.isFile()) files.set(name, file);
    }
  }
  for (const [prefix, relative] of Object.entries(directories)) {
    await add(path.join(sdkRoot, relative), prefix);
  }
  return files;
}

async function contents(file) {
  if (file.endsWith(".chunk.js")) return isolateSheetSdkChunk(path.basename(file), await readFile(file, "utf8"));
  return readFile(file);
}

export function sheetAssets() {
  return {
    name: "officedex-sheet-assets",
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
      for (const [fileName, file] of await catalog()) {
        this.emitFile({ type: "asset", fileName, source: await contents(file) });
      }
    },
  };
}
