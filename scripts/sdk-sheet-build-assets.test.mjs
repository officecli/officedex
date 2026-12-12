import assert from "node:assert/strict";
import { access, mkdtemp, rm, stat, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isolateSheetSdkChunk } from "./sdk-sheet-chunks.mjs";

const shellRoot = fileURLToPath(new URL("../apps/shell/", import.meta.url));
const require = createRequire(new URL("../apps/shell/package.json", import.meta.url));
const viteBin = path.join(path.dirname(require.resolve("vite/package.json")), "bin", "vite.js");

test("production build includes Sheet SDK chunks and Chinese locale resources", async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "officedex-sdk-sheet-build-"));
  t.after(async () => {
    await rm(outputDir, { recursive: true, force: true });
  });

  const result = spawnSync(
    process.execPath,
    [viteBin, "build", "--outDir", outputDir, "--emptyOutDir"],
    { cwd: shellRoot, encoding: "utf8", env: process.env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /\/sdk-sheet\/[^\n]+didn't resolve at build time/);

  const requiredAssets = [
    "sdk-sheet/p2.chunk.js",
    "sdk-sheet-locales/fe-common/zh-CN.js",
    "sdk-sheet-locales/lizard-service-sheet-sdk/zh-CN.js",
  ];
  for (const relativePath of requiredAssets) {
    const assetPath = path.join(outputDir, relativePath);
    await access(assetPath);
    assert.equal((await stat(assetPath)).isFile(), true, `${relativePath} must be a file`);
  }
  const sourceDir = path.join(path.dirname(require.resolve("@shimo/sdk-sheet/package.json")), "lib");
  const css = await readFile(path.join(sourceDir, "index.css"), "utf8");
  const images = new Set(Array.from(css.matchAll(/url\(["']?\/sdk-sheet\/([^)"']+\.(?:png|svg))["']?\)/g), (m) => m[1]));
  assert.ok(images.size > 0, "expected image references in the SDK stylesheet");
  for (const name of images) {
    assert.deepEqual(await readFile(path.join(outputDir, "sdk-sheet", name)), await readFile(path.join(sourceDir, name)), name);
  }
  for (const name of (await readdir(sourceDir)).filter((name) => name.endsWith(".chunk.js"))) {
    assert.equal(
      await readFile(path.join(outputDir, "sdk-sheet", name), "utf8"),
      isolateSheetSdkChunk(name, await readFile(path.join(sourceDir, name), "utf8")),
      `${name} must have the same isolated scope in desktop builds as in development`,
    );
  }
});
