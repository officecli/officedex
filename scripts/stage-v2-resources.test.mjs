import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { kitVersion as version } from "./stage-v2-resources.mjs";
import { fakePortableExecutable } from "./pe-executable.mjs";
import { stageV2Resources } from "./stage-v2-resources.mjs";
import { verifyPresentationRuntime } from "./presentation-runtime.mjs";
import { writePresentationRuntime } from "./test-fixtures/presentation-runtime.mjs";
import { ResourceCache, packedResourcePath } from "../packages/kit-host/src/resources.mjs";
import { brotliCompressSync } from "node:zlib";

const script = fileURLToPath(new URL("./stage-v2-resources.mjs", import.meta.url));
const run = promisify(execFile);
const hash = (data, encoding) => createHash("sha256").update(data).digest(encoding);
const releaseLicenses = ["OfficeDex-GPL-3.0.txt", "OfficeDex-NOTICE.txt", "THIRD_PARTY_NOTICES.md",
  "OfficeCLI-MIT.txt", "STIXTwoMath-Regular.OFL.txt", "Adobe-Source.OFL.txt", "Go-Regular.BSD.txt"];
const catalogFiles = { "shared/core.wasm": "wasm", "shared/font.woff2": "font", "shared/font.LICENSE": "font license" };

function fakeMacBinary(arch) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  return bytes;
}

async function fixture(t, platform = "darwin", arch = "arm64") {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-stage-v2-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { platform, arch, ...Object.fromEntries(["out", "kit", "editor", "officecli",
    "presentation", "skills", "licenses"].map(name => [name, path.join(root, name)])) };
  const windows = platform === "win32";
  const executable = name => name + (windows ? ".exe" : "");
  const binary = windows ? fakePortableExecutable({ machine: arch === "arm64" ? 0xaa64 : 0x8664 }) : fakeMacBinary(arch);
  async function put(directory, name, data = "fixture") {
    const file = path.join(options[directory], name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
    return file;
  }
  await put("kit", "release.json", { version, compat: { protocolVersion: "5" } });
  await put("kit", "LICENSE.md", "Offline Kit license");
  await put("kit", "modoc.js");
  await put("kit", "guide/README.md");
  for (const name of ["offline-kit-runtime", "compose-worker"]) await put("kit", executable(name), binary);
  await put("officecli", executable("officecli"), binary);
  await put("officecli", "version.json", { version: "1.2.3", platform: "windows", arch: arch === "x64" ? "amd64" : arch });
  const bundle = "export default function editor() {}";
  await put("editor", "bundle/offline-editor.js", bundle);
  await put("editor", "officedex-editor.json", { page: version, bundleSha256: hash(bundle, "hex") });
  await put("editor", "esm/editor-source.js");
  const catalog = { format: 1, suites: { document: {}, presentation: {}, sheet: {} },
    files: Object.fromEntries(Object.entries(catalogFiles).map(([name, bytes]) => [name, `sha256-${hash(bytes, "base64")}`])) };
  for (const [name, bytes] of Object.entries(catalogFiles)) await put("editor", `resources/${name}`, bytes);
  await put("editor", "resources/unlisted.js");
  await put("editor", "resources/catalog.json", catalog);
  await put("presentation", "runtime.json", { name: "officedex-presentation-runtime", platform, arch });
  await writePresentationRuntime((name, data) => put("presentation", name, data));
  for (const name of ["bos/dist/mop-wasm/pkg/mop_wasm_bg.wasm",
    "packages/mop-wasm/mop_wasm_bg.wasm", "packages/mop-wasm/mop_wasm.js",
    "tools/fixtures/blank-presentation/content.json", "tools/execute-svg.mjs",
    "tools/svg-lint.mjs", "tools/lib/svg-slide-runtime.mjs", "tools/lib/jssdk-vibe-ops.mjs",
    "tools/lib/mop-resource-uris.mjs",
    "tools/lib/mop-picture-color-change.mjs", "tools/lib/mop-group-blip-fill.mjs",
    "tools/lib/mop-chart-picture-options.mjs", "tools/lib/smartart-import-fallback.mjs",
    "tools/batch-convert-pptx-to-mop.mjs",
    "dist-ssr/engine.js.map",
    "dist/assets/legacy.js", "tools/execute-jssdk.mjs", "tools/._junk"]) {
    await put("presentation", name);
  }
  await put("presentation", `tools/bin/${executable("mop-convert")}`, binary);
  await put("presentation", "node_modules/@esbuild/foreign/esbuild.exe", fakePortableExecutable({ machine: 0xaa64 }));
  await put("presentation", "node_modules/vite/node_modules/.bin/rolldown", "/local/build/path");
  for (const name of ["doc-to-deck/SKILL.md", "grill-me/SKILL.md", "research-report/SKILL.md", "sheet-data-analysis/SKILL.md",
    "aippt-jssdk-design/SKILL.md", "aippt-jssdk-design/policy.json", "aippt-jssdk-design/registry.json",
    "aippt-jssdk-design/snapshot.json", "aippt-jssdk-design/availability.json", "aippt-jssdk-video/SKILL.md",
    "aippt-jssdk-animation/SKILL.md", "aippt-jssdk-animation/registry.json", "aippt-jssdk-animation/snapshot.json",
    "aippt-jssdk-animation/scripts/validate-animation.mjs", "retired/SKILL.md"]) await put("skills", name);
  for (const name of releaseLicenses) await put("licenses", name);
  return { options, root, catalog, put };
}

async function assertCleanFailure(root) {
  const entries = await readdir(root);
  assert.ok(entries.every(name => name !== "out" && !name.startsWith(".officedex-v2-resources-")));
}

test("CLI stages exactly the macOS resource roots from explicit artifacts", async t => {
  const { options } = await fixture(t);
  const args = Object.entries(options).flatMap(([key, value]) => [`--${key}`, value]);
  const { stdout } = await run(process.execPath, [script, ...args]);
  const out = stdout.trim();
  assert.equal(path.basename(out), "out");
  assert.deepEqual((await readdir(out)).sort(), ["licenses", "officecli", "offline-editor", "offline-kit", "presentation", "skills"]);
  assert.deepEqual((await readdir(path.join(out, "offline-kit"))).sort(), ["compose-worker", "modoc.js", "offline-kit-runtime"]);
  assert.deepEqual(await readdir(path.join(out, "officecli")), ["officecli"]);
  assert.deepEqual((await readdir(path.join(out, "offline-editor"))).sort(), ["bundle", "resources"]);
  assert.deepEqual((await readdir(path.join(out, "offline-editor/resources"))).sort(), ["catalog.json", "shared"]);
  assert.deepEqual(await readFile(path.join(out, "offline-editor/resources/shared/font.woff2"), "utf8"), "font");
  assert.deepEqual((await readdir(path.join(out, "licenses"))).sort(), [...releaseLicenses, "OfflineKit-LICENSE.md"].sort());
  assert.deepEqual((await readdir(path.join(out, "skills"))).sort(),
    ["aippt-jssdk-animation", "aippt-jssdk-design", "aippt-jssdk-video",
      "doc-to-deck", "grill-me", "research-report", "sheet-data-analysis"]);
  const presentation = path.join(out, "presentation");
  await assert.rejects(access(path.join(presentation, "dist")), { code: "ENOENT" });
  await assert.rejects(access(path.join(presentation, "dist-ssr/engine.js.map")), { code: "ENOENT" });
  await assert.rejects(access(path.join(presentation, "node_modules")), { code: "ENOENT" });
  assert.deepEqual(await verifyPresentationRuntime(presentation, {
    platform: "darwin", arch: "arm64", hostPlatform: "darwin", hostArch: "arm64",
  }), { probed: true });
  assert.deepEqual((await readdir(path.join(presentation, "tools"))).sort(),
    ["batch-convert-pptx-to-mop.mjs", "bin", "execute-svg.mjs", "fixtures", "lib", "svg-lint.mjs"]);
  for (const name of ["dist-ssr/chunk-SHARED.js", "bos/dist/mop-wasm/pkg/mop_wasm_bg.wasm", "packages/mop-wasm/mop_wasm_bg.wasm"]) {
    assert.deepEqual(await readFile(path.join(presentation, name)), await readFile(path.join(options.presentation, name)));
  }
  const relative = "offline-kit/compose-worker";
  assert.deepEqual(await readFile(path.join(out, relative)), await readFile(path.join(options.kit, "compose-worker")));
  if (process.platform !== "win32") assert.equal((await stat(path.join(out, relative))).mode & 0o777, 0o755);
  await assert.rejects(run(process.execPath, [script, ...args]), /Output already exists/);
});

test("publishes only portable presentation metadata and leaves the input intact", async t => {
  const { options, put } = await fixture(t);
  const relative = "runtime.json";
  const portable = {
    name: "officedex-presentation-runtime", platform: options.platform, arch: options.arch,
    sourceRevision: "1".repeat(40),
  };
  await put("presentation", relative, {
    ...portable, source: options.presentation,
    converterProvenance: { source: path.join(options.presentation, "tools") },
  });
  const input = path.join(options.presentation, relative);
  const original = await readFile(input);
  const staged = await stageV2Resources(options);
  assert.deepEqual(JSON.parse(await readFile(path.join(staged, "presentation", relative), "utf8")), portable);
  assert.deepEqual(await readFile(input), original);
});

test("packed editor assets round-trip by their original URL and catalog digest", async t => {
  const { options, catalog, put } = await fixture(t);
  const bytes = Buffer.from("hello from the editor\n".repeat(5000));
  const opaque = randomBytes(65536);
  const digest = `sha256-${hash(bytes, "base64")}`;
  for (const name of ["suite/a.js", "suite/b.js"]) {
    await put("editor", `resources/${name}`, bytes);
    catalog.files[name] = digest;
  }
  for (const name of ["suite/already-packed-a.bin", "suite/already-packed-b.bin"]) {
    await put("editor", `resources/${name}`, opaque);
    catalog.files[name] = `sha256-${hash(opaque, "base64")}`;
  }
  await put("editor", "resources/catalog.json", catalog);
  await stageV2Resources(options);
  const resources = path.join(options.out, "offline-editor/resources");
  await assert.rejects(access(path.join(resources, "suite/a.js")), { code: "ENOENT" });
  await assert.rejects(access(path.join(resources, "suite/b.js")), { code: "ENOENT" });
  for (const name of ["suite/already-packed-a.bin", "suite/already-packed-b.bin"]) {
    assert.deepEqual(await readFile(path.join(resources, name)), opaque);
  }
  const packed = path.join(resources, packedResourcePath(digest));
  assert.ok((await stat(packed)).size < bytes.length / 2);
  const cache = await ResourceCache.open(resources, 0);
  for (const name of ["suite/a.js", "suite/b.js"]) assert.deepEqual(await cache.read(name), bytes);
  await writeFile(packed, brotliCompressSync(Buffer.from("wrong bytes")));
  await assert.rejects(cache.read("suite/a.js"), /hash mismatch/);
  await writeFile(packed, "invalid brotli stream");
  await assert.rejects(cache.read("suite/b.js"));
});

test("catalog entries cannot occupy the private packed-resource directory", async t => {
  const { options, catalog, put } = await fixture(t);
  catalog.files["OfficeDex-BR/name"] = `sha256-${hash("other", "base64")}`;
  await put("editor", "resources/catalog.json", catalog);
  await assert.rejects(stageV2Resources(options), /Invalid editor resource checksum/);
});

test("Windows stages target executables and ignores foreign compiler packages", async t => {
  const { options, put } = await fixture(t, "win32", "x64");
  const converter = "tools/bin/mop-convert.exe";
  await put("presentation", converter, fakePortableExecutable({ machine: 0xaa64 }));
  await assert.rejects(stageV2Resources(options), /PE32\+ x86-64/);
  await assertCleanFailure(path.dirname(options.out));
  await put("presentation", converter, fakePortableExecutable());
  const out = await stageV2Resources(options);
  assert.deepEqual((await readdir(path.join(out, "offline-kit"))).sort(), ["compose-worker.exe", "modoc.js", "offline-kit-runtime.exe"]);
  assert.deepEqual((await readdir(path.join(out, "officecli"))).sort(), ["officecli.exe", "version.json"]);
  assert.deepEqual(await readFile(path.join(out, "officecli/version.json")), await readFile(path.join(options.officecli, "version.json")));
  assert.deepEqual(await readdir(path.join(out, "presentation/tools/bin")), ["mop-convert.exe"]);
  await assert.rejects(access(path.join(out, "presentation/node_modules")), { code: "ENOENT" });
});

test("a changed file fails checksum validation and leaves the inputs and output intact", async t => {
  const { options, put, root } = await fixture(t);
  const changed = await put("editor", "resources/shared/core.wasm", "changed");
  await assert.rejects(stageV2Resources(options), /Editor resource hash mismatch: shared\/core.wasm/);
  assert.equal(await readFile(changed, "utf8"), "changed");
  await assertCleanFailure(root);
  await put("editor", "resources/shared/core.wasm", "wasm");
  await put("editor", "bundle/offline-editor.js", "other bundle");
  await assert.rejects(stageV2Resources(options), /bundle does not match its staged identity/);
  await assertCleanFailure(root);
});

test("rejects a raw presentation root, the wrong Kit architecture, and absent sidecars", async t => {
  const { options, put, root } = await fixture(t);
  await rm(path.join(options.presentation, "runtime.json"));
  await assert.rejects(stageV2Resources(options), /presentation.*runtime.json/);
  await put("presentation", "runtime.json", { name: "officedex-presentation-runtime", platform: "darwin", arch: "arm64" });
  await put("kit", "offline-kit-runtime", fakeMacBinary("x64"));
  await assert.rejects(stageV2Resources(options), /Expected a Mach-O binary for arm64/);
  await put("kit", "offline-kit-runtime", fakeMacBinary("arm64"));
  await rm(path.join(options.kit, "compose-worker"));
  await assert.rejects(stageV2Resources(options), /compose-worker/);
  await assertCleanFailure(root);
});

test("requires release metadata and excludes presentation development sources", async t => {
  const { options, put, root } = await fixture(t);
  await put("kit", "release.json", { version, compat: { protocolVersion: "4" } });
  await assert.rejects(stageV2Resources(options), /Expected Offline Kit .* with protocol 5/);
  await put("kit", "release.json", { version, compat: { protocolVersion: "5" } });
  const source = await put("presentation", "packages/presentation-engine/src/index.ts");
  await assert.rejects(stageV2Resources(options), /Unexpected development payload in presentation artifact/);
  assert.equal(await readFile(source, "utf8"), "fixture");
  await rm(path.dirname(source), { recursive: true });
  await rm(path.join(options.editor, "officedex-editor.json"));
  await assert.rejects(stageV2Resources(options), /officedex-editor.json/);
  await assertCleanFailure(root);
});

test("confines catalog paths and rejects overlong paths and linked artifacts", async t => {
  const { options, catalog, put, root } = await fixture(t);
  await put("editor", "resources/catalog.json", { ...catalog, files: { "../outside.js": `sha256-${hash("outside", "base64")}` } });
  await assert.rejects(stageV2Resources(options), /Invalid resource path/);
  await put("editor", "resources/catalog.json", catalog);
  const long = `tools/fixtures/blank-presentation/${"x".repeat(119)}.js`;
  await put("presentation", long);
  await assert.rejects(stageV2Resources(options), /Resource path exceeds 150 characters/);
  await rm(path.join(options.presentation, long));
  if (process.platform !== "win32") {
    await symlink(path.join(options.kit, "modoc.js"), path.join(options.presentation, "tools/fixtures/blank-presentation/linked.js"));
    await assert.rejects(stageV2Resources(options), /Unexpected link or special file/);
  }
  await assertCleanFailure(root);
});

test("requires the compiled SVG compiler entry", async t => {
  const { options, root } = await fixture(t);
  await rm(path.join(options.presentation, "dist-ssr/svg-slide.js"));
  await assert.rejects(stageV2Resources(options), /dist-ssr.*svg-slide\.js/);
  await assertCleanFailure(root);
});

test("extra entries cannot mask a missing or duplicate required SSR mapping", async t => {
  const { options, put, root } = await fixture(t);
  const manifest = "dist-ssr/manifest.json";
  const { entryPoints } = JSON.parse(await readFile(path.join(options.presentation, manifest)));
  const [first, second] = Object.keys(entryPoints);
  entryPoints.extra = entryPoints[first];
  delete entryPoints[first];
  await put("presentation", manifest, { entryPoints });
  await assert.rejects(stageV2Resources(options), /Missing compiled presentation runtime entry/);
  entryPoints[first] = entryPoints[second];
  await put("presentation", manifest, { entryPoints });
  await assert.rejects(stageV2Resources(options), /Duplicate compiled presentation runtime entries/);
  await assertCleanFailure(root);
});

test("rejects a missing SSR chunk even when targeting a different architecture", async t => {
  const { options, root } = await fixture(t, "win32", "x64");
  await rm(path.join(options.presentation, "dist-ssr/chunk-SHARED.js"));
  await assert.rejects(stageV2Resources(options), /Missing or external presentation import.*chunk-SHARED/);
  await assertCleanFailure(root);
});

test("staging needs no input node_modules", async t => {
  const { options } = await fixture(t);
  await rm(path.join(options.presentation, "node_modules"), { recursive: true });
  const out = await stageV2Resources(options);
  await assert.rejects(access(path.join(out, "presentation/node_modules")), { code: "ENOENT" });
});

test("rejects incomplete SmartArt resources", async t => {
  const { options, root } = await fixture(t);
  await rm(path.join(options.presentation, "packages/presentation-app/public/presentation-assets/diagram/qs/sample.json"));
  await assert.rejects(stageV2Resources(options), /Missing SmartArt definitions/);
  await assertCleanFailure(root);
});

test("the probe rejects Vite, escaped imports, unlisted broken chunks and SVG compiler failure", async t => {
  const { options, put, root } = await fixture(t);
  const probeTarget = { platform: "darwin", arch: "arm64", hostPlatform: "darwin", hostArch: "arm64" };
  const verify = () => verifyPresentationRuntime(options.presentation, probeTarget);
  await assert.rejects(verify, /must not contain node_modules/);
  await rm(path.join(options.presentation, "node_modules"), { recursive: true });
  await writeFile(path.join(root, "outside.mjs"), "export {};");
  const extra = "dist-ssr/extra.js";
  for (const [source, expected] of [
    ['const name = "vite"; await import(name);', /Forbidden presentation dependency: vite/],
    ['const name = "../../outside.mjs"; await import(name);', /outside its artifact/],
    ['throw new Error("broken chunk");', /broken chunk/],
  ]) {
    await put("presentation", extra, source);
    await assert.rejects(verify, expected);
  }
  await rm(path.join(options.presentation, extra));
  await put("presentation", "dist-ssr/svg-slide.js", "export const lintSvg = () => ({ ok: false });");
  await assert.rejects(verify, /SVG compilation failed/);
});
