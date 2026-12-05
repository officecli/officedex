#!/usr/bin/env node
// Asserts that a packaged build actually contains the runtime payloads it needs.
//
// This exists because their absence used to be indistinguishable from success.
// `verify-bundled-fonts` walks whatever font files it finds, so a package with
// no writer-fonts directory at all passed the licence gate -- green not because
// the bundle was clean but because there was nothing in it. On Windows that was
// the normal outcome: nothing copied the staged resources next to the
// executable, so DOCX editing shipped broken and no gate said so.
//
// Presence is checked here and licensing in verify-bundled-fonts.mjs; keeping
// them apart means neither can mask the other.
//
// For payloads that are executables, presence turned out to be its own version
// of the same lie: a mop-runtime directory holding a Node that aborts in dyld
// satisfied "the directory is there" for four days of builds. Those payloads
// are checked by running them -- see relocatable-runtime.mjs.

import { execFile } from "node:child_process";
import { access, lstat, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { assertPortableExecutable } from "./pe-executable.mjs";
import { canExecuteRuntime, verifyRelocatableRuntime } from "./relocatable-runtime.mjs";

/**
 * What a shippable package must contain, expressed against the resource root.
 *
 * `optional` payloads are declared rather than omitted: a build that cannot
 * carry one is a known gap we want printed on every run, not a silent absence.
 */
export const REQUIRED_RESOURCES = Object.freeze([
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
  Object.freeze({
    kind: "directory",
    at: "writer-fonts",
    label: "Writer default-font closure",
    contains: ["prebuilt", "files"],
    why: "internal/writerfonts serves it; without it every font request 404s and DOCX layout has no metrics",
  }),
  Object.freeze({
    // Checked as a runtime, not as a directory: a directory holding a Node
    // that cannot start passed this gate for four days, and the failure
    // surfaced instead at the MOP worker, minutes into a user's generation.
    kind: "runtime",
    at: "mop-runtime",
    label: "MOP Node runtime",
    why: "the MOP worker needs its own Node; the host's is not used",
  }),
  Object.freeze({
    kind: "directory",
    at: "presentation",
    label: "MOP presentation runtime",
    contains: ["package.json"],
    why: "the worker boots a Vite SSR server rooted here",
  }),
  Object.freeze({
    kind: "binary",
    at: [path.join("presentation", "tools", "bin"), "mop-convert"],
    label: "mop-convert",
    why: "every PPTX import and export shells out to it; without it the editor can only report itself unavailable",
  }),
  Object.freeze({
    kind: "binary",
    at: ["officecli", "officecli"],
    label: "officecli",
    why: "the agent bridge shells out to it",
  }),
  Object.freeze({
    kind: "binary",
    at: ["word2mow", "convert"],
    label: "word2mow converter",
    optional: true,
    why: "DOCX <-> MOW conversion; without it the DOCX editor can only report itself unavailable",
  }),
]);

export const V2_KIT_BINARIES = Object.freeze(["offline-kit-runtime", "compose-worker"]);
const V2_BUNDLE_ID = "com.wails.OfficeDex";
const RELEASE_TEAM_ID = "Z35T9799TW"; // Same Developer ID team used by the 1.x release signer.
const V2_REQUIRED_RESOURCES = [
  ...REQUIRED_RESOURCES.filter(({ at }) => typeof at === "string" && at.startsWith("skills/")),
  { kind: "directory", at: "skills/aippt-jssdk-video", label: "Video PPT Skill", contains: ["SKILL.md"] },
  ...V2_KIT_BINARIES.map(binary => ({ kind: "binary", at: ["offline-kit", binary], label: binary })),
  { kind: "file", at: "offline-kit/modoc.js", label: "Offline Kit modoc.js" },
  { kind: "directory", at: "offline-editor", label: "Offline editor", contains: ["bundle/offline-editor.js", "resources/catalog.json"] },
  REQUIRED_RESOURCES.find(({ label }) => label === "officecli"),
];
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

/** Resolve legacy layouts or an Electron resource tree. Explicit v2 also detects incomplete packages. */
export async function resolveResourceRoot(binDirectory, { layout = "auto" } = {}) {
  if (!["auto", "v1", "v2"].includes(layout)) throw new Error(`unknown package layout: ${layout}`);
  const app = path.basename(binDirectory) === "OfficeDex.app" ? binDirectory : path.join(binDirectory, "OfficeDex.app");
  if (await exists(app)) {
    const root = path.join(app, "Contents", "Resources");
    const modern = layout === "v2" || (layout === "auto" && await hasV2Resources(root));
    return modern ? { kind: "macos-app", root, layout: "v2", app } : { kind: "macos-app", root };
  }
  const nested = path.join(binDirectory, "resources");
  if (layout !== "v1") {
    const [nestedV2, looseV2] = await Promise.all([hasV2Resources(nested), hasV2Resources(binDirectory)]);
    if (layout === "v2" || nestedV2 || looseV2) {
      const nestedPayload = nestedV2 && await hasAnyPath(nested, kitDirectories);
      const loosePayload = looseV2 && await hasAnyPath(binDirectory, kitDirectories);
      const root = nestedPayload || (!loosePayload && (nestedV2 || await exists(nested))) ? nested : binDirectory;
      return { kind: "windows-dir", root, layout: "v2", install: binDirectory };
    }
  }
  if (await hasAnyPath(binDirectory, ["officedex.exe", "officedex"])) {
    return { kind: "windows-dir", root: binDirectory };
  }
  return null;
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

/** Names accepted by --may-be-absent for a resource entry. */
export function resourceAbsenceKeys(entry) {
  if (typeof entry.at === "string") return [entry.at];
  const [directory, binary] = entry.at;
  const top = directory.split(/[\\/]/).find(Boolean);
  return [...new Set([binary, directory, top].filter(Boolean))];
}

/** The resource-root-relative path an entry occupies, binary or not. */
function entryKey(entry) {
  return typeof entry.at === "string" ? entry.at : path.join(...entry.at);
}

/**
 * A payload is tolerated when it is named in `mayBeAbsent`, or when the tree it
 * lives in is named there and that tree is itself absent. mop-convert sits
 * under `presentation/`, so a build that ships no presentation runtime ships no
 * converter either -- they are missing for the same reason. A presentation tree
 * that *is* there still owes its converter: the stale bundled copy that broke
 * PPTX generation was present and passed every marker check, and inheriting the
 * tolerance would have let it keep doing so.
 */
async function toleratedAbsence(root, tolerated, entry) {
  const key = entryKey(entry);
  for (const name of tolerated) {
    if (key === name) return true;
    if (key.startsWith(name + path.sep) && !(await exists(path.join(root, name)))) return true;
  }
  return false;
}

/**
 * `mayBeAbsent` names payloads this build is allowed to ship without, by their
 * `at`. A local build stages no Node runtime and the app falls back to the
 * developer's own -- but if one *is* there it still has to work, because the
 * app prefers the runtime next to its executable over anything on PATH. So the
 * question this gate asks is not "required or not" but "absent, or valid".
 */
/**
 * `probeRuntime` is whether the Node runtime is *executed*. It defaults to
 * "when this host can": a Windows package verified on a Mac cannot be, so its
 * runtime is checked as a file and listed under `unverified` -- printed on
 * every run, never folded into `present`. Passing false on a host that could
 * run it is refused by verifyRelocatableRuntime, so this cannot become a way
 * to green a native build.
 */
export async function verifyPackagedRuntime(
  binDirectory,
  {
    platform = process.platform,
    arch = process.arch,
    layout = "auto",
    mayBeAbsent = [],
    probeRuntime = canExecuteRuntime(platform),
    verifyRuntime = verifyRelocatableRuntime,
    runMacTool = nativeMacTool,
  } = {},
) {
  const target = await resolveResourceRoot(binDirectory, { layout });
  if (target === null) {
    throw new Error(`no packaged application found in ${binDirectory}`);
  }
  const v2 = target.layout === "v2";
  if (v2 && platform !== (target.kind === "macos-app" ? "darwin" : "win32")) {
    throw new Error(`package layout ${target.kind} does not match target platform ${platform}`);
  }
  const required = v2 ? [...V2_REQUIRED_RESOURCES, ...(platform === "win32" ? [WINDOWS_OFFICECLI_VERSION] : [])] : REQUIRED_RESOURCES;
  const tolerated = new Set(mayBeAbsent);

  const missing = [];
  const degraded = [];
  const present = [];
  const unverified = [];
  for (const entry of required) {
    const at = resourcePath(target.root, entry, platform);
    if (!v2 && (await toleratedAbsence(target.root, tolerated, entry)) && !(await exists(at))) {
      degraded.push(`${entry.label}: absent at ${at}\n      ${entry.why}`);
      continue;
    }
    const outcome = v2
      ? await inspectV2(target.root, at, entry, platform)
      : await inspect(at, entry, { platform, arch, probeRuntime, verifyRuntime });
    if (outcome === null) {
      present.push(entry.label);
      continue;
    }
    if (outcome.unverified) {
      unverified.push(`${entry.label}: ${outcome.unverified}`);
      continue;
    }
    (entry.optional ? degraded : missing).push(`${entry.label}: ${outcome.problem}\n      ${entry.why}`);
  }

  if (missing.length > 0) {
    throw new Error(
      `packaged application is incomplete (${target.kind}, ${target.root}):\n  ${missing.join("\n  ")}`,
    );
  }
  const overlong = await findOverlongPaths(target.root);
  if (overlong.length > 0) {
    throw new Error(
      `packaged application has ${overlong.length} file(s) deeper than ${MAX_RELATIVE_PATH} characters below ${target.root}; ` +
        `they can exceed Windows' MAX_PATH once installed:\n  ` +
        overlong.slice(0, 10).map((entry) => `${entry.length}  ${entry.path}`).join("\n  "),
    );
  }
  if (v2 && platform === "win32") await verifyWindowsV2(target.install, arch);
  if (v2 && platform === "darwin") await verifyMacV2(target, runMacTool);
  return { ...target, present, degraded, unverified };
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

async function inspect(at, entry, { platform, arch, probeRuntime, verifyRuntime }) {
  if (!(await exists(at))) return { problem: `missing at ${at}` };
  if (entry.kind === "binary") {
    const info = await stat(at);
    if (!info.isFile()) return { problem: `not a file: ${at}` };
    return null;
  }
  if (entry.kind === "runtime") {
    // Run it where it sits: this copy is at its destination, which is exactly
    // where the app will start it from -- unless this host cannot run it at
    // all, in which case the file checks run and the gap is reported.
    try {
      const result = await verifyRuntime(at, { platform, arch, probe: probeRuntime });
      if (result && result.probed === false) return { unverified: result.unverifiedReason };
      return null;
    } catch (error) {
      return { problem: error.message };
    }
  }
  const info = await stat(at);
  if (!info.isDirectory()) return { problem: `not a directory: ${at}` };
  const entries = new Set(await readdir(at));
  if (entries.size === 0) return { problem: `empty directory: ${at}` };
  for (const required of entry.contains ?? []) {
    if (!(await exists(path.join(at, required)))) return { problem: `missing ${required}/ inside ${at}` };
  }
  return null;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const mayBeAbsent = args
    .filter((arg) => arg.startsWith("--may-be-absent="))
    .flatMap((arg) => arg.slice("--may-be-absent=".length).split(",").filter(Boolean));
  const flagValue = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const platform = flagValue("--platform") || process.platform;
  const arch = flagValue("--arch") || process.arch;
  const layout = flagValue("--layout") ?? "auto";
  const binDirectory =
    args.find((arg) => !arg.startsWith("--")) ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "build", "bin");
  try {
    const { kind, root, present, degraded, unverified } = await verifyPackagedRuntime(binDirectory, {
      platform,
      arch,
      layout,
      mayBeAbsent,
    });
    console.log(`verify-packaged-runtime: ${present.length} runtime payload(s) present (${kind}, ${root})`);
    for (const entry of degraded) {
      console.log(`verify-packaged-runtime: shipping without ${entry.split("\n")[0]}`);
    }
    for (const entry of unverified) {
      console.log(`verify-packaged-runtime: NOT EXECUTED on this host -- ${entry}`);
    }
  } catch (error) {
    console.error(`verify-packaged-runtime: ${error.message}`);
    process.exit(1);
  }
}
