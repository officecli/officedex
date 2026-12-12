#!/usr/bin/env node
import { execFile } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { assertMacBinary } from "./macho-executable.mjs";
import { assertPortableExecutable } from "./pe-executable.mjs";
import { parseEngineVersion } from "./verify-running-engine.mjs";

const execute = promisify(execFile);
const engines = [
  ["offline-kit-runtime", "offline-kit", "--version"],
  ["officecli", "officecli", "version"],
];
const filename = (name, platform) => platform === "win32" ? `${name}.exe` : name;

export function runtimeProbeEnv(home, platform = process.platform) {
  const env = { OFFICECLI_HOME: home, OFFICECLI_SKIP_UPDATE_CHECK: "1", PATH: "/usr/bin:/bin" };
  if (platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    Object.assign(env, { SystemRoot: systemRoot, PATH: path.win32.join(systemRoot, "System32"),
      USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home });
  }
  return env;
}

function runWithClosedInput(binary, args, options) {
  const result = execute(binary, args, options);
  result.child.stdin.end();
  return result;
}

async function probeEngineVersions(root, { platform, run, expectedKitEdition }) {
  const home = await mkdtemp(path.join(tmpdir(), "officedex-runtime-profile-"));
  try {
    const options = { cwd: root, env: runtimeProbeEnv(home, platform), timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true };
    const versions = {};
    for (const [name, directory, flag] of engines) {
      const binary = path.join(root, directory, filename(name, platform));
      const { stdout } = await run(binary, [flag], options);
      versions[name] = parseEngineVersion(name, stdout, expectedKitEdition);
    }
    // The worker consumes IPC from stdin. EOF exercises a clean startup and exit without a document.
    await run(path.join(root, "offline-kit", filename("compose-worker", platform)), [], options);
    return versions;
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function assertSystemLibraries(file, run) {
  const { stdout } = await run("/usr/bin/otool", ["-L", file], { timeout: 10000, maxBuffer: 64 * 1024 });
  const dependencies = stdout.split(/\r?\n/)
    .map(line => /^\s+(.+?)\s+\(compatibility version/.exec(line)?.[1]).filter(Boolean);
  const foreign = dependencies.find(name => !name.startsWith("/usr/lib/") && !name.startsWith("/System/Library/"));
  // The staged binary directories do not carry dylibs.
  if (foreign) throw new Error(`${file} links a library outside the package and system: ${foreign}`);
}

export async function verifyRelocatableRuntime(resourceDir, {
  platform = process.platform, arch = process.arch, hostPlatform = process.platform, hostArch = process.arch,
  run = runWithClosedInput, expectedKitVersion, expectedKitEdition,
} = {}) {
  if (!["darwin", "win32"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error(`Unsupported runtime target ${platform}-${arch}`);
  }
  const root = path.resolve(resourceDir);
  for (const dir of [root, path.join(root, "offline-kit"), path.join(root, "officecli")]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected a real runtime directory: ${dir}`);
  }
  const nativeInputs = [...engines.map(([name, dir]) => [dir, filename(name, platform)]),
    ["offline-kit", filename("compose-worker", platform)]];
  const inputs = [...nativeInputs, ["offline-kit", "modoc.js"]];
  for (const [dir, name] of inputs) {
    const file = path.join(root, dir, name);
    const info = await lstat(file);
    if (!info.isFile() || !info.size) throw new Error(`Expected a nonempty regular runtime file: ${file}`);
    if (name === "modoc.js") continue;
    if (platform === "win32") await assertPortableExecutable(file, arch);
    else {
      await assertMacBinary(file, arch);
      if (hostPlatform === "darwin") await assertSystemLibraries(file, run);
    }
  }
  if (hostPlatform !== platform || hostArch !== arch) {
    return { probed: false, reason: `File checks passed for ${platform}-${arch}. Run on a matching host to prove relocation.` };
  }
  const relocated = await mkdtemp(path.join(tmpdir(), "officedex relocated runtime "));
  try {
    for (const dir of ["offline-kit", "officecli"]) await mkdir(path.join(relocated, dir));
    for (const [dir, name] of inputs) {
      const destination = path.join(relocated, dir, name);
      await copyFile(path.join(root, dir, name), destination);
      if (platform === "darwin" && name !== "modoc.js") await chmod(destination, 0o755);
    }
    const versions = await probeEngineVersions(relocated, { platform, run, expectedKitEdition });
    if (expectedKitVersion && versions["offline-kit-runtime"] !== expectedKitVersion) {
      throw new Error(`Expected relocated Offline Kit ${expectedKitVersion}, got ${versions["offline-kit-runtime"]}`);
    }
    return { probed: true, versions };
  } finally {
    await rm(relocated, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true,
      options: { platform: { type: "string" }, arch: { type: "string" } } });
    if (positionals.length !== 1) {
      throw new Error("Usage: node scripts/relocatable-runtime.mjs <resource-dir> [--platform darwin|win32] [--arch x64|arm64]");
    }
    const result = await verifyRelocatableRuntime(positionals[0], values);
    console.log(JSON.stringify(result));
    if (!result.probed) process.exitCode = 1;
  } catch (error) {
    console.error(`relocatable-runtime: ${error.message}`);
    process.exitCode = 1;
  }
}
