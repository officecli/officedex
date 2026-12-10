import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSdkPayload, distributionBytes, prepareSdkDistribution, sheetRuntimeFile } from "./sdk-distribution.mjs";

test("only compiler directives are stripped; reject embedded maps and implementation files", () => {
  const map = Buffer.from(JSON.stringify({ version: 3, sources: ["index.ts"], sourcesContent: ["const i: number = 1;"] }));
  const directive = `//# sourceMappingURL=data:application/json;base64,${map.toString("base64")}`;
  const name = "sdk-sheet/lib/index.js";
  const runtime = 'const prefix = "/*# sourceMappingURL=data:application/json;base64,";\n';
  assert.equal(distributionBytes(name, Buffer.from(runtime + directive)).toString(), runtime);
  for (const location of ["app.asar/apps/shell/dist/assets/index.js", "presentation/dist-ssr/core.js",
    "presentation/node_modules/@shimo/editor-sdk-core/esm/index.js", "offline-editor/resources/bundle.js"]) {
    assert.throws(() => checkSdkPayload(location, Buffer.from(directive)), /source map/);
    assert.throws(() => checkSdkPayload(location, map), /embedded TypeScript/);
  }
  for (const extension of ["tsx", "ts", "mts", "cts", "js.map"]) {
    assert.throws(() => checkSdkPayload(`sdk-sheet/lib/index.${extension}`, Buffer.alloc(0)), /source or map/);
    assert.equal(sheetRuntimeFile(`index.${extension}`), false);
  }
  assert.doesNotThrow(() => checkSdkPayload("sdk-sheet/index.d.ts", Buffer.from("export type ID = number;")));
});

test("prepare installed packages without changing their input JS, and refuse an existing destination", async t => {
  const root = await mkdtemp(join(tmpdir(), "sdk-dist-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = fileURLToPath(new URL("../node_modules/", import.meta.url));
  const target = join(root, "runtime");
  const entry = "@shimo/editor-sdk-core/esm/index.js";
  const input = await readFile(join(modules, entry));
  await prepareSdkDistribution(modules, target);
  const output = await readFile(join(target, entry));
  assert.deepEqual(output, distributionBytes(entry, input));
  assert.deepEqual(await readFile(join(modules, entry)), input);
  await assert.rejects(prepareSdkDistribution(modules, target), { code: "EEXIST" });
  assert.deepEqual(await readFile(join(target, entry)), output);
});
