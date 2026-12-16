#!/usr/bin/env node
// Verify the loose resources and executable identity of a packaged Electron app.

import { execFile } from "node:child_process";
import { access, lstat, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { assertPortableExecutable } from "./pe-executable.mjs";
import { verifyPresentationRuntime } from "./presentation-runtime.mjs";

/**
 * What a shippable package must contain, expressed against the resource root.
 */
export const REQUIRED_RESOURCES = Object.freeze([
  ...["grill-me", "sheet-data-analysis", "research-report", "doc-to-deck"].map(name => ({
    kind: "directory", at: `skills/${name}`, label: `Built-in skill ${name}`, contains: ["SKILL.md"],
  })),
  Object.freeze({
    kind: "directory", at: "skills/aippt-jssdk-animation", label: "Native animation PPT Skill",
    contains: ["SKILL.md", "registry.json", "snapshot.json", "scripts/validate-animation.mjs"],
    why: "Animation tasks require the matching Skill and native playback validator",
  }),
  Object.freeze({
    kind: "directory",
    at: "skills/aippt-jssdk-design",
    label: "Verified JSSDK progressive Skill",
    contains: ["SKILL.md", "policy.json", "registry.json", "snapshot.json", "availability.json"],
    why: "PPT generation requires the portable progressive Skill with source programs and verification evidence",
  }),
  { kind: "directory", at: "skills/aippt-jssdk-video", label: "Video PPT Skill", contains: ["SKILL.md"] },
  { kind: "directory", at: "presentation", label: "PPT generation runtime",
    contains: ["package.json", "runtime.json", "dist-ssr/manifest.json", "dist-ssr/svg-slide.js",
      "tools/execute-svg.mjs", "tools/svg-lint.mjs", "tools/lib/mop-converter-client.mjs",
      "tools/lib/mop-resource-uris.mjs", "tools/fixtures/blank-presentation/content.json",
      "packages/mop-wasm/mop_wasm.js", "packages/mop-wasm/mop_wasm_bg.wasm", "bos/dist/mop-wasm/pkg/mop_wasm_bg.wasm"] },
  { kind: "binary", at: ["presentation/tools/bin", "mop-convert"], label: "mop-convert" },
  { kind: "binary", at: ["officecli", "officecli"], label: "officecli" },
  { kind: "file", at: "offline-kit/modoc.js", label: "Offline Kit modoc.js" },
  { kind: "directory", at: "offline-editor", label: "Offline editor", contains: ["bundle/offline-editor.js", "resources/catalog.json"] },
]);

export const V2_KIT_BINARIES = Object.freeze(["offline-kit-runtime", "compose-worker"]);
const V2_BUNDLE_ID = "com.wails.OfficeDex";
const RELEASE_TEAM_ID = "Z35T9799TW"; // Same Developer ID team used by the 1.x release signer.
const WINDOWS_OFFICECLI_VERSION = { kind: "file", at: "officecli/version.json", label: "OfficeCLI version metadata" };

/**
 * The longest path, relative to the resource root, a package may carry.
 *
 * Windows caps paths at 260 characters unless a machine opts in to long paths.
 * The NSIS installer writes under `C:\Program Files\OfficeDex\OfficeDex\` (37)
 * or `C:\Users\<name>\AppData\Local\Programs\OfficeDex\` (about 50 with a
 * short user name, more with a long one); 150 leaves room for both. The
 * staged presentation tree used to nest node_modules 197 characters deep,
 * which makensis could not even open under the CI workspace. The same budget
 * applies on macOS, where it is far from binding, so a regression shows up on
 * every platform's build rather than only on the one that cannot install.
 */
export const MAX_RELATIVE_PATH = 150;

async function* walkFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else yield { full, entry };
  }
}

/** Files below `root` whose relative path exceeds the budget, longest first. */
export async function findOverlongPaths(root, budget = MAX_RELATIVE_PATH) {
  const found = [];
  for await (const { full } of walkFiles(root)) {
    const relative = path.relative(root, full);
    if (relative.length > budget) found.push({ path: relative, length: relative.length });
  }
  return found.sort((a, b) => b.length - a.length);
}

async function hasAnyPath(root, names) {
  const found = await Promise.all(names.map(name => lstat(path.join(root, name)).then(
    () => true,
    error => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  )));
  return found.some(Boolean);
}

const kitDirectories = ["offline-kit", "offline-editor"];

export function hasV2Resources(root) {
  return hasAnyPath(root, ["app.asar", "app.asar.unpacked", ...kitDirectories]);
}

/** Resolve an Electron resource tree, including incomplete packages. */
export async function resolveResourceRoot(binDirectory, { layout = "auto" } = {}) {
  if (!["auto", "v2"].includes(layout)) throw new Error(`unknown package layout: ${layout}`);
  const app = path.basename(binDirectory) === "OfficeDex.app" ? binDirectory : path.join(binDirectory, "OfficeDex.app");
  if (await exists(app)) {
    const root = path.join(app, "Contents", "Resources");
    return { kind: "macos-app", root, layout: "v2", app };
  }
  const nested = path.join(binDirectory, "resources");
  const [nestedV2, looseV2, hasExecutable] = await Promise.all([
    hasV2Resources(nested), hasV2Resources(binDirectory), exists(path.join(binDirectory, "officedex.exe")),
  ]);
  if (!nestedV2 && !looseV2 && !hasExecutable) return null;
  const nestedPayload = nestedV2 && await hasAnyPath(nested, kitDirectories);
  const loosePayload = looseV2 && await hasAnyPath(binDirectory, kitDirectories);
  const root = nestedPayload || (!loosePayload && (nestedV2 || await exists(nested))) ? nested : binDirectory;
  return { kind: "windows-dir", root, layout: "v2", install: binDirectory };
}

async function exists(candidate) {
  try {
    await access(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function resourcePath(root, entry, platform) {
  if (entry.kind !== "binary") return path.join(root, entry.at);
  const [directory, binary] = entry.at;
  return path.join(root, directory, platform === "win32" ? `${binary}.exe` : binary);
}

export async function verifyPackagedRuntime(
  binDirectory,
  {
    platform = process.platform,
    arch = process.arch,
    layout = "auto",
    runMacTool = nativeMacTool,
  } = {},
) {
  const target = await resolveResourceRoot(binDirectory, { layout });
  if (target === null) {
    throw new Error(`no packaged application found in ${binDirectory}`);
  }
  if (platform !== (target.kind === "macos-app" ? "darwin" : "win32")) {
    throw new Error(`package layout ${target.kind} does not match target platform ${platform}`);
  }
  const required = [
    ...REQUIRED_RESOURCES,
    ...V2_KIT_BINARIES.map(binary => ({ kind: "binary", at: ["offline-kit", binary], label: binary })),
    ...(platform === "win32" ? [WINDOWS_OFFICECLI_VERSION] : []),
  ];

  const missing = [];
  const present = [];
  for (const entry of required) {
    const at = resourcePath(target.root, entry, platform);
    const outcome = await inspectV2(target.root, at, entry, platform);
    if (outcome === null) {
      present.push(entry.label);
      continue;
    }
    missing.push(`${entry.label}: ${outcome.problem}${entry.why ? `\n      ${entry.why}` : ""}`);
  }

  if (missing.length > 0) {
    throw new Error(
      `packaged application is incomplete (${target.kind}, ${target.root}):\n  ${missing.join("\n  ")}`,
    );
  }
  let archiveRoot = target.root;
  if (platform === "win32" && target.root === target.install) {
    const nested = path.join(target.install, "resources");
    if (await hasAnyPath(nested, ["app.asar"])) archiveRoot = nested;
  }
  await checkPayload(archiveRoot, path.join(archiveRoot, "app.asar"));
  const overlong = await findOverlongPaths(target.root);
  if (overlong.length > 0) {
    throw new Error(
      `packaged application has ${overlong.length} file(s) deeper than ${MAX_RELATIVE_PATH} characters below ${target.root}; ` +
        `they can exceed Windows' MAX_PATH once installed:\n  ` +
        overlong.slice(0, 10).map((entry) => `${entry.length}  ${entry.path}`).join("\n  "),
    );
  }
  if (platform === "win32") await verifyWindowsV2(target.install, arch);
  else await verifyMacV2(target, runMacTool);
  const presentation = await verifyPresentationRuntime(path.join(target.root, "presentation"), { platform, arch });
  return { ...target, present, presentation };
}

async function checkPayload(root, at, { directory = false, executable = false } = {}) {
  // Check each component so a linked parent cannot make an external file pass as packaged.
  let current = root;
  const components = path.relative(root, at).split(path.sep).filter(Boolean);
  for (let i = 0; i <= components.length; i++) {
    if (i > 0) current = path.join(current, components[i - 1]);
    const info = await lstat(current);
    const wantsDirectory = directory || i < components.length;
    if (wantsDirectory ? !info.isDirectory() : !info.isFile() || info.size === 0) {
      throw new Error(`expected a ${wantsDirectory ? "directory" : "nonempty file"} at ${current}`);
    }
  }
  if (executable) await access(at, constants.X_OK);
}

async function inspectV2(root, at, entry, platform) {
  try {
    await checkPayload(root, at, { directory: entry.kind === "directory", executable: platform === "darwin" && entry.kind === "binary" });
    for (const file of entry.contains ?? []) await checkPayload(root, path.join(at, file));
    return null;
  } catch (error) {
    return { problem: error.code === "ENOENT" ? `missing at ${error.path}` : error.message };
  }
}

async function verifyWindowsV2(install, arch) {
  const exe = path.join(install, "officedex.exe");
  if (!(await readdir(install)).includes("officedex.exe")) throw new Error(`expected Windows executable ${exe}`);
  await checkPayload(install, exe);
  for await (const { full, entry } of walkFiles(install)) {
    if (entry.name.startsWith("._")) throw new Error(`Windows package carries AppleDouble metadata at ${full}`);
    if (!entry.isFile()) throw new Error(`unexpected Windows package entry at ${full}`);
    if (/\.(exe|dll|node)$/i.test(entry.name)) await assertPortableExecutable(full, arch);
  }
}

const exec = promisify(execFile);
async function nativeMacTool(tool, args) {
  if (process.platform !== "darwin") throw new Error("v2 macOS signing verification requires a macOS host");
  const { stdout, stderr } = await exec(`/usr/bin/${tool}`, args, { timeout: 60_000 });
  return tool === "codesign" ? `${stdout}\n${stderr}` : stdout;
}

async function verifyMacV2({ app, root }, run) {
  const plist = path.join(app, "Contents", "Info.plist");
  await checkPayload(app, plist);
  const plistValue = async key => (await run("plutil", ["-extract", key, "raw", "-expect", "string", "-o", "-", plist])).trim();
  if (await plistValue("CFBundleIdentifier") !== V2_BUNDLE_ID) {
    throw new Error(`expected CFBundleIdentifier ${V2_BUNDLE_ID} in ${plist}`);
  }
  const executable = await plistValue("CFBundleExecutable");
  if (!["OfficeDex", "officedex"].includes(executable)) throw new Error(`unexpected CFBundleExecutable ${executable} in ${plist}`);
  await checkPayload(app, path.join(app, "Contents", "MacOS", executable), { executable: true });

  await run("codesign", ["--verify", "--deep", "--strict", app]);
  const inner = [
    ...V2_KIT_BINARIES.map(binary => path.join(root, "offline-kit", binary)),
    path.join(root, "officecli", "officecli"),
    path.join(root, "presentation", "tools", "bin", "mop-convert"),
  ];
  for (const target of [app, ...inner]) {
    if (target !== app) await run("codesign", ["--verify", "--strict", target]);
    const metadata = await run("codesign", ["-dv", "--verbose=4", target]);
    const team = /^TeamIdentifier=(.+)$/m.exec(metadata)?.[1]?.trim();
    if (team !== RELEASE_TEAM_ID) throw new Error(`expected TeamIdentifier ${RELEASE_TEAM_ID} for ${target}; found ${team ?? "none"}`);
    const flags = /\bflags=0x([a-f0-9]+)/i.exec(metadata)?.[1];
    if (!(Number.parseInt(flags, 16) & 0x10000)) throw new Error(`expected hardened runtime signature for ${target}`);
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const flagValue = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const platform = flagValue("--platform") || process.platform;
  const arch = flagValue("--arch") || process.arch;
  const layout = flagValue("--layout") ?? "auto";
  const binDirectory =
    args.find((arg) => !arg.startsWith("--"));
  try {
    if (!binDirectory || args.some(arg => arg.startsWith("--") && !/^--(?:platform|arch|layout)=/.test(arg))) {
      throw new Error("Usage: node scripts/verify-packaged-runtime.mjs <app-or-install-dir> [--platform=darwin|win32] [--arch=x64|arm64]");
    }
    const { kind, root, present, presentation } = await verifyPackagedRuntime(binDirectory, {
      platform,
      arch,
      layout,
    });
    console.log(`verify-packaged-runtime: ${present.length} runtime payload(s) present (${kind}, ${root})`);
    console.log(presentation.probed
      ? "verify-packaged-runtime: PPT runtime load passed"
      : `verify-packaged-runtime: PPT file checks passed. Run on ${platform}-${arch} to verify loading.`);
  } catch (error) {
    console.error(`verify-packaged-runtime: ${error.message}`);
    process.exit(1);
  }
}
