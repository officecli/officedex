#!/usr/bin/env node
// Runtime verification, isolated launch, and scrubbed reports for Electron packages.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackagedRuntime } from "./verify-packaged-runtime.mjs";
import { verifyRelocatableRuntime } from "./relocatable-runtime.mjs";
import { kitVersion } from "./stage-v2-resources.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/**
 * Extra redaction patterns, one regex source per line or comma-separated, from
 * OFFICEDEX_SCRUB_PATTERNS. The built-in list below names only what the
 * public tree already names (.npmrc.example carries the registry domain);
 * anything more specific to the company's network -- machine name prefixes,
 * further domains -- is supplied by the environment (a repository variable in
 * CI, a shell variable on a developer machine) so it never has to appear in
 * this file.
 */
export function extraScrubPatterns(env = process.env) {
  return String(env.OFFICEDEX_SCRUB_PATTERNS || "")
    .split(/[\n,]/)
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .map((pattern) => new RegExp(pattern, "gi"));
}

/**
 * Redacts what must not reach a public log or artifact: company host names,
 * tokens and credential-bearing URLs, ticket ids, and the user part of home
 * and runner work directories (the path shape stays readable).
 */
export function scrubSensitive(text, { extra = extraScrubPatterns() } = {}) {
  let out = String(text);
  for (const pattern of extra) out = out.replace(pattern, "[redacted]");
  return out
    // Internal infrastructure: any host under the company domains.
    .replace(/\b[a-z0-9.-]*\.shimo\.(?:im|run)\b/gi, "[internal-host]")
    // Credentials in URLs (x-access-token:ghp_...@github.com) and bare tokens.
    .replace(/\/\/[^\s/@]+:[^\s/@]+@/g, "//[redacted]@")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted-token]")
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted-token]")
    // Private tracker ids (the project key is spelled out in release notes
    // upstream, never in this tree).
    .replace(/\b[A-Z]{6,12}-\d{2,6}\b/g, "[ticket]")
    // Private network addresses.
    .replace(/\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g, "[internal-ip]")
    // Developer and runner home directories: keep the shape, drop the name.
    .replace(/\/Users\/[^/\s]+\//g, "/Users/[user]/")
    .replace(/\/home\/[^/\s]+\//g, "/home/[user]/")
    .replace(/([A-Za-z]:\\Users\\)[^\\\s]+\\/g, "$1[user]\\");
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {
    command,
    package: null,
    seconds: 20,
    arch: process.arch,
    out: path.join(ROOT, "smoke-report"),
  };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    const value = () => {
      index += 1;
      if (!rest[index] || rest[index].startsWith("--")) throw new Error(`${flag} needs a value`);
      return rest[index];
    };
    switch (flag) {
      case "--package": options.package = path.resolve(value()); break;
      case "--seconds": options.seconds = Number(value()); break;
      case "--arch": options.arch = value(); break;
      case "--out": options.out = path.resolve(value()); break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  if (!["verify-runtime", "launch", "report"].includes(command) || !options.package) {
    throw new Error("usage: windows-smoke.mjs verify-runtime|launch|report --package <dir> [--arch x64|arm64]");
  }
  if (!["x64", "arm64"].includes(options.arch)) throw new Error("--arch must be x64 or arm64");
  if (!Number.isInteger(options.seconds) || options.seconds < 1 || options.seconds > 120) {
    throw new Error("--seconds must be an integer from 1 to 120");
  }
  return options;
}

function executable(packageDir) {
  const exe = path.join(packageDir, "officedex.exe");
  if (!existsSync(exe)) throw new Error(`no officedex.exe in ${packageDir}; build with scripts/build-v2-desktop.mjs first`);
  return exe;
}

async function launch(options) {
  if (process.platform !== "win32") throw new Error("launch requires a Windows host");
  const exe = executable(options.package);
  const userData = await mkdtemp(path.join(os.tmpdir(), "officedex-smoke-"));
  try {
    const env = { ...process.env, OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICECLI_HOME: path.join(userData, "officecli") };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(exe, [], { cwd: options.package, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = chunk => { output = (output + chunk).slice(-64 * 1024); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const exited = new Promise(resolve => {
      child.once("error", error => resolve({ error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const outcome = await withTimeout(exited, options.seconds * 1000, null);
    if (outcome) {
      process.stdout.write(scrubSensitive(output));
      if (outcome.error) throw outcome.error;
      throw new Error(`officedex.exe exited on its own after less than ${options.seconds}s (code ${outcome.code}, signal ${outcome.signal})`);
    }
    await stopLaunch(child, exited);
    if (output.trim()) process.stdout.write(scrubSensitive(output));
    console.log(`[windows-smoke] OfficeDex stayed running for ${options.seconds}s`);
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function stopLaunch(child, exited, kill = spawnSync) {
  if (child.exitCode === null && child.signalCode === null) {
    kill("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10000 });
  }
  // The app can exit between the timeout and taskkill. The process exit is authoritative.
  const outcome = await withTimeout(exited, 5000, null);
  if (!outcome || outcome.error) throw new Error(`Could not stop the launched process tree (PID ${child.pid})`);
}

async function withTimeout(promise, milliseconds, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(resolve, milliseconds, fallback);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The JSON manifests worth keeping from a run, with their private fields dropped. */
export function scrubManifest(name, manifest) {
  const copy = { ...manifest };
  if (name === "presentation") {
    // The staging path and the private repository's revision are not for a
    // public artifact; what the tree *is* (platform, converter, natives) is.
    delete copy.source;
    delete copy.sourceRevision;
    delete copy.sourceDirty;
    delete copy.sourceRepository;
  }
  return JSON.parse(scrubSensitive(JSON.stringify(copy, null, 2)));
}

async function report(options) {
  const { root } = await verifyPackagedRuntime(options.package, { platform: "win32", arch: options.arch });
  await mkdir(options.out, { recursive: true });
  for (const [name, file] of [
    ["officecli", "officecli/version.json"],
    ["presentation", "presentation/runtime.json"],
  ]) {
    const manifest = scrubManifest(name, JSON.parse(await readFile(path.join(root, file), "utf8")));
    const target = path.join(options.out, `${name}.runtime.json`);
    await writeFile(target, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    console.log(`[windows-smoke] report: ${path.relative(ROOT, target)}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.command === "verify-runtime") {
      if (process.platform !== "win32") throw new Error("verify-runtime requires a Windows host");
      const { present, root } = await verifyPackagedRuntime(options.package, { platform: "win32", arch: options.arch });
      const runtime = await verifyRelocatableRuntime(root, {
        arch: options.arch, expectedKitVersion: kitVersion, expectedKitEdition: "commercial",
      });
      if (!runtime.probed) throw new Error(runtime.reason);
      console.log(`[windows-smoke] verified resource files and PE architecture (${present.length} payloads)`);
      console.log(`[windows-smoke] bundled engines ${JSON.stringify(runtime.versions)}`);
    } else if (options.command === "launch") await launch(options);
    else await report(options);
  } catch (error) {
    console.error(`[windows-smoke] ${scrubSensitive(error.message)}`);
    process.exit(1);
  }
}
