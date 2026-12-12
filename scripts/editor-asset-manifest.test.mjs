import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assetFiles } from "./pack-v2-app.mjs";
import { editorAssets, verifyEditorAssets } from "./editor-asset-manifest.mjs";

test("the editor dependency graph is included in both packaging and Desktop dev routing", async () => {
  const actual = await editorAssets();
  for (const expected of [
    "apps/editor/index.html", "apps/editor/frame-clock.mjs", "apps/editor/mount.mjs",
    "apps/editor/sheet-live-stage.mjs", "apps/editor/word-live-stage.mjs",
    "apps/editor/print-pages.mjs", "apps/editor/print.css",
    "scripts/embedded-frame-clock.mjs", "packages/contracts/src/preview-image-validator.mjs",
  ]) assert.ok(actual.has(expected), `could not reach ${expected}`);
  await verifyEditorAssets({ assets: assetFiles, graph: actual });

  for (const file of actual.keys()) {
    await assert.rejects(verifyEditorAssets({ assets: assetFiles.filter(asset => asset !== file), graph: actual }), {
      message: `Missing editor asset in pack-v2-app.mjs: ${file}`,
    });
  }
});

test("a missing dev route fails even if its source is still packaged", async () => {
  const main = await readFile(new URL("../apps/desktop/main.mjs", import.meta.url), "utf8");
  const devSource = main.split("\n").filter(line => !line.includes('editor + "/word-live-stage.mjs"')).join("\n");
  assert.notEqual(main, devSource);
  await assert.rejects(editorAssets({ devSource }), /Missing editor dev route \/word-live-stage\.mjs/);
});
