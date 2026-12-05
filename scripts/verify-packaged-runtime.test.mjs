import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, writeFile, rm, rename, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fakePortableExecutable } from "./pe-executable.mjs";

import {
  MAX_RELATIVE_PATH,
  REQUIRED_RESOURCES,
  findOverlongPaths,
  resolveResourceRoot,
  resourceAbsenceKeys,
  verifyPackagedRuntime,
} from "./verify-packaged-runtime.mjs";

/** Builds a package tree; `omit` drops payloads to reproduce a broken build. */
async function packageTree({ platform = "win32", omit = [] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pkg-"));
  const bin = path.join(root, "bin");
  await mkdir(bin, { recursive: true });
  const resources = platform === "darwin" ? path.join(bin, "OfficeDex.app", "Contents", "Resources") : bin;
  await mkdir(resources, { recursive: true });
  await writeFile(path.join(bin, platform === "win32" ? "officedex.exe" : "officedex"), "");
  if (platform === "darwin") {
    await mkdir(path.join(bin, "OfficeDex.app", "Contents", "MacOS"), { recursive: true });
  }

  const skip = new Set(omit);
  if (!skip.has("skills")) {
    const skill = path.join(resources, "skills/aippt-jssdk-design");
    await mkdir(skill, {recursive: true});
    for (const file of ["SKILL.md", "policy.json", "registry.json", "snapshot.json", "availability.json"]) await writeFile(path.join(skill, file), "{}");
  }
  if (!skip.has("animation-skill")) {
    const skill=path.join(resources,"skills/aippt-jssdk-animation");
    await mkdir(path.join(skill,"scripts"),{recursive:true});
    for(const file of ["SKILL.md","registry.json","snapshot.json","scripts/validate-animation.mjs"]) await writeFile(path.join(skill,file),"{}");
  }
  if (!skip.has("writer-fonts")) {
    await mkdir(path.join(resources, "writer-fonts", "prebuilt"), { recursive: true });
    await mkdir(path.join(resources, "writer-fonts", "files"), { recursive: true });
    await writeFile(path.join(resources, "writer-fonts", "files", "SourceHanSansCN-Regular.woff"), "");
    await writeFile(path.join(resources, "writer-fonts", "prebuilt", "a.json"), "{}");
  }
  if (!skip.has("mop-runtime")) {
    await mkdir(path.join(resources, "mop-runtime", "bin"), { recursive: true });
    await writeFile(path.join(resources, "mop-runtime", "bin", "node"), "");
  }
  if (!skip.has("presentation")) {
    await mkdir(path.join(resources, "presentation"), { recursive: true });
    await writeFile(path.join(resources, "presentation", "package.json"), "{}");
  }
  if (!skip.has("mop-convert")) {
    const bin_ = path.join(resources, "presentation", "tools", "bin");
    await mkdir(bin_, { recursive: true });
    await writeFile(path.join(bin_, platform === "win32" ? "mop-convert.exe" : "mop-convert"), "");
  }
  if (!skip.has("officecli")) {
    await mkdir(path.join(resources, "officecli"), { recursive: true });
    await writeFile(path.join(resources, "officecli", platform === "win32" ? "officecli.exe" : "officecli"), "");
  }
  if (!skip.has("word2mow")) {
    await mkdir(path.join(resources, "word2mow"), { recursive: true });
    await writeFile(path.join(resources, "word2mow", platform === "win32" ? "convert.exe" : "convert"), "");
  }
  return { root, bin };
}

/**
 * These tests are about which payloads a package carries. Whether a runtime
 * actually starts is relocatable-runtime.test.mjs's subject, so it is stubbed
 * here -- a fixture cannot ship a real 120MB Node, and a fixture that could
 * would be testing Node rather than this gate.
 */
const runtimeStarts = async () => ({ version: "v24.18.0" });

test("the Windows package that was shipping silently broken now fails", async () => {
  // Nothing copied the staged resources beside officedex.exe, so writer-fonts,
  // mop-runtime and presentation were all absent -- and the licence gate went
  // green because it found no fonts to object to.
  const { root, bin } = await packageTree({ omit: ["writer-fonts", "mop-runtime", "presentation", "word2mow"] });
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts }), (error) => {
    assert.match(error.message, /incomplete/);
    assert.match(error.message, /Writer default-font closure/);
    assert.match(error.message, /MOP Node runtime/);
    assert.match(error.message, /MOP presentation runtime/);
    return true;
  });
  await rm(root, { recursive: true, force: true });
});

test("a complete Windows package passes", async () => {
  const { root, bin } = await packageTree();
  const result = await verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts });
  assert.equal(result.kind, "windows-dir");
  assert.equal(result.degraded.length, 0);
  await rm(root, { recursive: true, force: true });
});

test("a Windows package without the converter ships, but says so", async () => {
  // No Windows build of word2mow exists yet. That is a declared gap: the
  // package is still usable, just without DOCX editing.
  const { root, bin } = await packageTree({ omit: ["word2mow"] });
  const result = await verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts });
  assert.equal(result.degraded.length, 1);
  assert.match(result.degraded[0], /word2mow converter/);
  await rm(root, { recursive: true, force: true });
});

test("a presentation runtime without mop-convert is rejected", async () => {
  // The runtime tree can be complete while the converter is absent -- the
  // staged bundle that shipped this way looked fine to every gate, and the
  // first sign of trouble was a dialog when a user opened a deck.
  const { root, bin } = await packageTree({ omit: ["mop-convert"] });
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts }), (error) => {
    assert.match(error.message, /mop-convert/);
    return true;
  });
  await rm(root, { recursive: true, force: true });
});

test("an empty resource directory is as broken as a missing one", async () => {
  const { root, bin } = await packageTree();
  await rm(path.join(bin, "writer-fonts", "files"), { recursive: true, force: true });
  await rm(path.join(bin, "writer-fonts", "prebuilt"), { recursive: true, force: true });
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts }), /empty directory|missing prebuilt/);
  await rm(root, { recursive: true, force: true });
});

test("a font closure without its metrics is rejected", async () => {
  const { root, bin } = await packageTree();
  await rm(path.join(bin, "writer-fonts", "prebuilt"), { recursive: true, force: true });
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32", verifyRuntime: runtimeStarts }), /missing prebuilt/);
  await rm(root, { recursive: true, force: true });
});

test("the macOS bundle layout is resolved and verified too", async () => {
  const { root, bin } = await packageTree({ platform: "darwin" });
  const target = await resolveResourceRoot(bin);
  assert.equal(target.kind, "macos-app");
  const result = await verifyPackagedRuntime(bin, { platform: "darwin", verifyRuntime: runtimeStarts });
  assert.equal(result.degraded.length, 0);
  await rm(root, { recursive: true, force: true });
});

test("a directory with no package at all is an error, not a pass", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pkg-empty-"));
  await assert.rejects(verifyPackagedRuntime(root), /no packaged application/);
  await rm(root, { recursive: true, force: true });
});


test("missing animation Skill fails packaged runtime validation", async()=>{
  const {root,bin}=await packageTree({omit:["animation-skill"]});
  try { await assert.rejects(verifyPackagedRuntime(bin,{platform:"win32"}), /Native animation PPT Skill/); }
  finally {await rm(root,{recursive:true,force:true});}
});

test("a runtime that is present but cannot start fails the package", async () => {
  // The shape of the four-day failure: the directory was there, so the gate
  // said the payload was present, and the abort surfaced instead inside a
  // user's generation.
  const { root, bin } = await packageTree({ platform: "darwin" });
  const runtimeAborts = async () => {
    throw new Error("Library not loaded: @rpath/libnode.147.dylib");
  };
  await assert.rejects(
    verifyPackagedRuntime(bin, { platform: "darwin", verifyRuntime: runtimeAborts }),
    (error) => {
      assert.match(error.message, /MOP Node runtime/);
      assert.match(error.message, /libnode/);
      return true;
    },
  );
  await rm(root, { recursive: true, force: true });
});

test("a local build may ship without the runtime, and says so", async () => {
  // A local build stages no Node; the app falls back to the developer's own.
  const { root, bin } = await packageTree({ platform: "darwin", omit: ["mop-runtime"] });
  const result = await verifyPackagedRuntime(bin, {
    platform: "darwin",
    mayBeAbsent: ["mop-runtime"],
    verifyRuntime: runtimeStarts,
  });
  assert.equal(result.degraded.length, 1);
  assert.match(result.degraded[0], /MOP Node runtime: absent/);
  await rm(root, { recursive: true, force: true });
});

test("a local build may ship without Writer fonts and the presentation tree", async () => {
  // Local latest stages Skills and OfficeCLI, uses the sibling presentation
  // checkout, and often has no writer checkout. Those payloads are allowed
  // absent; leftovers still have to be valid.
  const { root, bin } = await packageTree({
    platform: "darwin",
    omit: ["mop-runtime", "writer-fonts", "presentation", "mop-convert"],
  });
  const result = await verifyPackagedRuntime(bin, {
    platform: "darwin",
    mayBeAbsent: ["mop-runtime", "writer-fonts", "presentation"],
    verifyRuntime: runtimeStarts,
  });
  assert.equal(result.degraded.length, 4);
  assert.match(result.degraded.join("\n"), /Writer default-font closure: absent/);
  assert.match(result.degraded.join("\n"), /MOP presentation runtime: absent/);
  assert.match(result.degraded.join("\n"), /mop-convert: absent/);
  await rm(root, { recursive: true, force: true });
});

test("resourceAbsenceKeys covers binaries under a tolerated directory", () => {
  const fonts = REQUIRED_RESOURCES.find((entry) => entry.at === "writer-fonts");
  const convert = REQUIRED_RESOURCES.find((entry) => entry.label === "mop-convert");
  assert.deepEqual(resourceAbsenceKeys(fonts), ["writer-fonts"]);
  assert.deepEqual(resourceAbsenceKeys(convert).sort(), [
    "mop-convert",
    "presentation",
    path.join("presentation", "tools", "bin"),
  ].sort());
});

test("being allowed to be absent does not excuse being broken", async () => {
  // The tolerance is for builds that ship no runtime, not for builds that ship
  // a dead one: the app prefers the runtime beside its executable over PATH,
  // so a broken copy is worse than none at all.
  const { root, bin } = await packageTree({ platform: "darwin" });
  const runtimeAborts = async () => {
    throw new Error("Library not loaded: @rpath/libnode.147.dylib");
  };
  await assert.rejects(
    verifyPackagedRuntime(bin, {
      platform: "darwin",
      mayBeAbsent: ["mop-runtime"],
      verifyRuntime: runtimeAborts,
    }),
    /MOP Node runtime/,
  );
  await rm(root, { recursive: true, force: true });
});

test("a Windows package verified on a foreign host reports the runtime as not executed, never as present", async () => {
  // A Mac cannot run node.exe. The gate must neither fail (the package may be
  // fine) nor count the runtime among the proven payloads; it names the gap.
  const { bin } = await packageTree({ platform: "win32" });
  const verifyRuntime = async (_dir, options) => {
    assert.equal(options.probe, false, "the runtime must not be executed on a host that cannot run it");
    return { probed: false, unverifiedReason: "cross-build: a darwin host cannot execute a win32 Node" };
  };
  const result = await verifyPackagedRuntime(bin, { platform: "win32", arch: "x64", probeRuntime: false, verifyRuntime });
  assert.equal(result.kind, "windows-dir");
  assert.equal(result.present.includes("MOP Node runtime"), false);
  assert.deepEqual(result.unverified, ["MOP Node runtime: cross-build: a darwin host cannot execute a win32 Node"]);
  await rm(path.dirname(bin), { recursive: true, force: true });
});

test("the Windows binaries are looked up by their .exe names when the target is win32", async () => {
  const { bin } = await packageTree({ platform: "win32" });
  const verifyRuntime = async () => ({ probed: true, version: "v24.18.0" });
  const result = await verifyPackagedRuntime(bin, { platform: "win32", arch: "x64", probeRuntime: true, verifyRuntime });
  assert.ok(result.present.includes("mop-convert"));
  assert.ok(result.present.includes("officecli"));
  assert.ok(result.present.includes("word2mow converter"));
  await rm(path.dirname(bin), { recursive: true, force: true });
});

test("a payload file deeper than the MAX_PATH budget fails the gate and is named", async () => {
  const { bin } = await packageTree({ platform: "win32" });
  const deep = path.join(bin, "presentation", ...Array.from({ length: 10 }, (_, i) => `segment-${i}-abcdefghij`));
  await mkdir(deep, { recursive: true });
  await writeFile(path.join(deep, "leaf.js"), "");
  const found = await findOverlongPaths(bin);
  assert.equal(found.length, 1);
  assert.ok(found[0].length > MAX_RELATIVE_PATH);
  const verifyRuntime = async () => ({ probed: true, version: "v24.18.0" });
  await assert.rejects(
    verifyPackagedRuntime(bin, { platform: "win32", arch: "x64", probeRuntime: true, verifyRuntime }),
    (error) => {
      assert.match(error.message, new RegExp(`deeper than ${MAX_RELATIVE_PATH} characters`));
      assert.match(error.message, /leaf\.js/);
      return true;
    },
  );
  await rm(path.dirname(bin), { recursive: true, force: true });
});

async function put(root, name, bytes = "fixture\n", mode = 0o644) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes, { mode });
  return file;
}

async function v2Package(t, { platform = "win32", arch = "x64", loose = false } = {}) {
  const bin = await mkdtemp(path.join(os.tmpdir(), "pkg-v2-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const mac = platform === "darwin";
  const app = path.join(bin, "OfficeDex.app");
  const resources = mac ? path.join(app, "Contents", "Resources") : loose ? bin : path.join(bin, "resources");
  const asarRoot = mac ? resources : path.join(bin, "resources");
  const exe = mac ? "" : ".exe";
  const image = mac ? "mock Mach-O\n" : fakePortableExecutable({ machine: arch === "arm64" ? 0xaa64 : 0x8664 });
  await put(asarRoot, "app.asar");
  await put(mac ? app : bin, mac ? "Contents/MacOS/OfficeDex" : "officedex.exe", image, 0o755);
  if (mac) await put(app, "Contents/Info.plist");

  for (const binary of ["offline-kit/offline-kit-runtime", "offline-kit/compose-worker", "officecli/officecli"]) {
    await put(resources, `${binary}${exe}`, image, 0o755);
  }
  for (const file of [
    "offline-kit/modoc.js",
    "offline-editor/bundle/offline-editor.js",
    "offline-editor/resources/catalog.json",
    "skills/aippt-jssdk-video/SKILL.md",
    ...REQUIRED_RESOURCES.filter(entry => typeof entry.at === "string" && entry.at.startsWith("skills/"))
      .flatMap(entry => entry.contains.map(file => `${entry.at}/${file}`)),
  ]) await put(resources, file);
  if (!mac) await put(resources, "officecli/version.json", '{"version":"1.0.0"}');
  return { bin, app, resources, options: { platform, arch } };
}

test("v2 Windows verifies nested and loose extraResources for the target PE architecture", async t => {
  for (const [arch, loose] of [["x64", false], ["arm64", true]]) {
    const { bin, resources, options } = await v2Package(t, { arch, loose });
    const result = await verifyPackagedRuntime(bin, options);
    assert.equal(result.layout, "v2");
    assert.equal(result.root, resources);
    assert.deepEqual(result.degraded, []);
    for (const label of ["offline-kit-runtime", "compose-worker", "Offline editor", "officecli", "Video PPT Skill"]) {
      assert.ok(result.present.includes(label), label);
    }
  }
});

test("v2 requires loose runtime files in the selected resource root even with ASAR or legacy copies", async t => {
  const { bin, resources, options } = await v2Package(t);
  const editorBundle = "offline-editor/bundle/offline-editor.js";
  await rm(path.join(resources, editorBundle));
  await put(bin, editorBundle);
  await assert.rejects(verifyPackagedRuntime(bin, { ...options, mayBeAbsent: ["offline-editor"] }), /offline-editor\.js/);
  await put(resources, editorBundle);
  await rm(path.join(resources, "officecli", "version.json"));
  await assert.rejects(verifyPackagedRuntime(bin, options), /OfficeCLI version metadata/);
});

test("explicit v2 cannot fall back to an otherwise complete v1 tree", async t => {
  const { root, bin } = await packageTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(verifyPackagedRuntime(bin, { platform: "win32", layout: "v2" }), /Offline editor/);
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
