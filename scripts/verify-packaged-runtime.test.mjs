import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, writeFile, rm, rename, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fakePortableExecutable } from "./pe-executable.mjs";
import { writePresentationRuntime } from "./test-fixtures/presentation-runtime.mjs";

import {
  MAX_RELATIVE_PATH,
  REQUIRED_RESOURCES,
  findOverlongPaths,
  verifyPackagedRuntime,
} from "./verify-packaged-runtime.mjs";

async function put(root, name, bytes = "fixture\n", mode = 0o644) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes, { mode });
  return file;
}

async function v2Package(t, { platform = "win32", arch = "x64", loose = false, flatArchive = false } = {}) {
  const bin = await mkdtemp(path.join(os.tmpdir(), "pkg-v2-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const mac = platform === "darwin";
  const app = path.join(bin, "OfficeDex.app");
  const resources = mac ? path.join(app, "Contents", "Resources") : loose ? bin : path.join(bin, "resources");
  const asarRoot = mac || flatArchive ? resources : path.join(bin, "resources");
  const exe = mac ? "" : ".exe";
  const image = mac ? "mock Mach-O\n" : fakePortableExecutable({ machine: arch === "arm64" ? 0xaa64 : 0x8664 });
  await put(asarRoot, "app.asar");
  await put(mac ? app : bin, mac ? "Contents/MacOS/OfficeDex" : "officedex.exe", image, 0o755);
  if (mac) await put(app, "Contents/Info.plist");

  for (const binary of [
    "offline-kit/offline-kit-runtime", "offline-kit/compose-worker", "officecli/officecli",
    "presentation/tools/bin/mop-convert",
  ]) {
    await put(resources, `${binary}${exe}`, image, 0o755);
  }
  for (const file of [
    "offline-kit/modoc.js",
    "offline-editor/bundle/offline-editor.js",
    "offline-editor/resources/catalog.json",
    ...REQUIRED_RESOURCES.filter(entry => entry.kind === "directory")
      .flatMap(entry => entry.contains.map(file => `${entry.at}/${file}`)),
  ]) await put(resources, file);
  await writePresentationRuntime((file, bytes) => put(resources, `presentation/${file}`, bytes));
  await put(resources, "presentation/runtime.json", JSON.stringify({
    name: "officedex-presentation-runtime", platform, arch,
  }));
  if (!mac) await put(resources, "officecli/version.json", '{"version":"1.0.0"}');
  return { bin, app, resources, options: { platform, arch } };
}

test("v2 Windows verifies nested and loose extraResources for the target PE architecture", async t => {
  for (const [arch, loose, flatArchive] of [["x64", false], ["arm64", true], ["x64", true, true]]) {
    const { bin, resources, options } = await v2Package(t, { arch, loose, flatArchive });
    const result = await verifyPackagedRuntime(bin, options);
    assert.equal(result.layout, "v2");
    assert.equal(result.root, resources);
    assert.equal(result.presentation.probed, process.platform === "win32" && process.arch === arch);
    for (const label of ["offline-kit-runtime", "compose-worker", "Offline editor", "officecli", "Video PPT Skill", "mop-convert"]) {
      assert.ok(result.present.includes(label), label);
    }
  }
});

test("v2 requires loose runtime files in the selected resource root even with ASAR or legacy copies", async t => {
  const { bin, resources, options } = await v2Package(t);
  const editorBundle = "offline-editor/bundle/offline-editor.js";
  await rm(path.join(resources, editorBundle));
  await put(bin, editorBundle);
  await assert.rejects(verifyPackagedRuntime(bin, options), /offline-editor\.js/);
  await put(resources, editorBundle);
  await rm(path.join(resources, "officecli", "version.json"));
  await assert.rejects(verifyPackagedRuntime(bin, options), /OfficeCLI version metadata/);
  await put(resources, "officecli/version.json", '{"version":"1.0.0"}');
  await rm(path.join(resources, "app.asar"));
  await assert.rejects(verifyPackagedRuntime(bin, options), /app\.asar/);
});

test("packaged runtime verification rejects even empty or nested node_modules", async t => {
  const { bin, resources, options } = await v2Package(t);
  for (const directory of ["presentation/node_modules", "presentation/tools/node_modules"]) {
    await mkdir(path.join(resources, directory));
    await assert.rejects(verifyPackagedRuntime(bin, options), /must not contain node_modules/);
    await rm(path.join(resources, directory), { recursive: true });
  }
});

test("packaged runtime verification requires the SVG tools, blank deck and both WASM copies", async t => {
  const { bin, resources, options } = await v2Package(t);
  for (const file of ["tools/svg-lint.mjs", "tools/fixtures/blank-presentation/content.json",
    "packages/mop-wasm/mop_wasm_bg.wasm", "bos/dist/mop-wasm/pkg/mop_wasm_bg.wasm"]) {
    const target = path.join(resources, "presentation", file);
    await rm(target);
    await assert.rejects(verifyPackagedRuntime(bin, options), error => error.message.includes(path.basename(file)));
    await writeFile(target, "fixture");
  }
});

test("rejects compiled presentation resources staged for a different target", async t => {
  const { bin, resources, options } = await v2Package(t);
  await put(resources, "presentation/runtime.json", '{"name":"officedex-presentation-runtime","platform":"darwin","arch":"arm64"}');
  await assert.rejects(verifyPackagedRuntime(bin, options), /Expected a compiled presentation release artifact for win32-x64/);
});

test("automatic verification cannot fall back to a legacy executable-only tree", async t => {
  const bin = await mkdtemp(path.join(os.tmpdir(), "pkg-legacy-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32" }), /no packaged application/);
  await put(bin, "officedex.exe", fakePortableExecutable());
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32" }), /Offline editor/);
});

test("requires each built-in workflow entrypoint", async t => {
  const { bin, resources, options } = await v2Package(t);
  for (const name of ["doc-to-deck", "grill-me", "research-report", "sheet-data-analysis"]) {
    const file = path.join(resources, "skills", name, "SKILL.md");
    await rm(file);
    await assert.rejects(verifyPackagedRuntime(bin, options), error => error.message.includes(name));
    await writeFile(file, "fixture");
  }
});

test("rejects missing generation payloads and empty Offline Kit payloads", async t => {
  const { bin, resources, options } = await v2Package(t);
  await writeFile(path.join(resources, "offline-kit", "modoc.js"), "");
  await rm(path.join(resources, "presentation", "tools", "bin", "mop-convert.exe"));
  await rm(path.join(resources, "skills", "aippt-jssdk-animation"), { recursive: true });
  await assert.rejects(verifyPackagedRuntime(bin, options), (error) => {
    assert.match(error.message, /nonempty file.*modoc\.js/);
    assert.match(error.message, /mop-convert\.exe/);
    assert.match(error.message, /Native animation PPT Skill/);
    return true;
  });
});

test("v2 Windows checks the nested path budget relative to resources", async t => {
  const { bin, resources, options } = await v2Package(t);
  const parent = path.join("offline-editor", "resources", "assets");
  const file = "a".repeat(MAX_RELATIVE_PATH - parent.length - 4) + ".js";
  assert.equal(path.join(parent, file).length, MAX_RELATIVE_PATH);
  await put(resources, path.join(parent, file));
  await verifyPackagedRuntime(bin, options);
  await put(resources, path.join(parent, `x${file}`));
  await assert.rejects(verifyPackagedRuntime(bin, options), /deeper than 150 characters[\s\S]*151 {2}offline-editor/);
});

test("v2 Windows rejects wrong executable identity, PE architecture, and AppleDouble files", async t => {
  const { bin, resources, options } = await v2Package(t);
  await rename(path.join(bin, "officedex.exe"), path.join(bin, "electron.exe"));
  await assert.rejects(verifyPackagedRuntime(bin, options), /expected Windows executable.*officedex\.exe/);
  await rename(path.join(bin, "electron.exe"), path.join(bin, "officedex.exe"));
  const addon = await put(resources, "app.asar.unpacked/native/addon.node", fakePortableExecutable({ machine: 0xaa64 }));
  await assert.rejects(verifyPackagedRuntime(bin, options), /addon\.node.*PE32\+ arm64/);
  await rm(addon);
  await put(resources, "offline-editor/resources/._catalog.json");
  await assert.rejects(verifyPackagedRuntime(bin, options), /AppleDouble.*\._catalog\.json/);
});

test("v2 rejects runtime folders linked outside the packaged tree", { skip: process.platform === "win32" }, async t => {
  const { bin, resources, options } = await v2Package(t);
  const editor = path.join(resources, "offline-editor");
  const outside = path.join(bin, "elsewhere");
  await rename(editor, outside);
  await symlink(outside, editor);
  await assert.rejects(verifyPackagedRuntime(bin, options), /expected a directory.*offline-editor/);
});

function macTools({ id = "com.wails.OfficeDex", executable = "OfficeDex", team = "Z35T9799TW", flags = "10000" } = {}) {
  const calls = [];
  const runMacTool = async (tool, args) => {
    calls.push([tool, args]);
    if (tool === "plutil") return args[1] === "CFBundleIdentifier" ? id : executable;
    if (args[0] === "-dv") return `CodeDirectory v=20500 flags=0x${flags}(runtime)\nTeamIdentifier=${team}\n`;
    return "";
  };
  return { runMacTool, calls };
}

test("v2 macOS checks the app identity and verifies each inner binary plus the outer signature", async t => {
  const { app, resources, options } = await v2Package(t, { platform: "darwin" });
  const { runMacTool, calls } = macTools();
  const result = await verifyPackagedRuntime(app, { ...options, runMacTool });
  assert.equal(result.root, resources);
  assert.equal(result.layout, "v2");
  assert.deepEqual(calls.filter(([tool, args]) => tool === "codesign" && args[0] === "--verify"), [
    ["codesign", ["--verify", "--deep", "--strict", app]],
    ["codesign", ["--verify", "--strict", path.join(resources, "offline-kit", "offline-kit-runtime")]],
    ["codesign", ["--verify", "--strict", path.join(resources, "offline-kit", "compose-worker")]],
    ["codesign", ["--verify", "--strict", path.join(resources, "officecli", "officecli")]],
    ["codesign", ["--verify", "--strict", path.join(resources, "presentation", "tools", "bin", "mop-convert")]],
  ]);
});

test("v2 macOS refuses identity drift, a broken signature, another team, and missing hardened runtime", async t => {
  const { bin, options } = await v2Package(t, { platform: "darwin" });
  for (const [metadata, failure] of [
    [{ id: "com.example.Other" }, /CFBundleIdentifier/],
    [{ executable: "Electron" }, /CFBundleExecutable/],
    [{ team: "OTHERTEAM0" }, /expected TeamIdentifier Z35T9799TW/],
    [{ flags: "0" }, /expected hardened runtime signature/],
  ]) {
    await assert.rejects(verifyPackagedRuntime(bin, { ...options, ...macTools(metadata) }), failure);
  }
  const { runMacTool } = macTools();
  await assert.rejects(verifyPackagedRuntime(bin, { ...options, runMacTool: async (tool, args) => {
    if (tool === "codesign" && args.includes("--deep")) throw new Error("invalid bundle signature");
    return runMacTool(tool, args);
  } }), /invalid bundle signature/);
});

test("native macOS verification rejects a bundle without a valid outer signature", { skip: process.platform !== "darwin" }, async t => {
  const { app, options } = await v2Package(t, { platform: "darwin" });
  await cp("/usr/bin/true", path.join(app, "Contents", "MacOS", "OfficeDex"));
  await put(app, "Contents/Info.plist", `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.wails.OfficeDex</string>
<key>CFBundleExecutable</key><string>OfficeDex</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  await assert.rejects(verifyPackagedRuntime(app, options), /codesign --verify --deep --strict/);
});
