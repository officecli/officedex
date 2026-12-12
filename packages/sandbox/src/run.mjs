import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { seatbeltArgs } from "./seatbelt.mjs";

const windowsHelper = fileURLToPath(new URL("../bin/officedex-sandbox.exe", import.meta.url));
const modes = new Set(["read-only", "workspace-write", "danger-full-access"]);
const maxInputBytes = 1024 * 1024;
const maxArgBytes = 96 * 1024;
const maxTimeout = 300_000;
const permissionDenied = /\b(?:EACCES|EPERM)\b|operation not permitted|permission denied|access is denied/i;
const electronStartupDiagnostic =
  /^\[\d{4}\/\d{6}\.\d+:ERROR:electron\/shell\/common\/mac\/codesign_util\.cc:\d+\] task_name_for_pid: \(os\/kern\) failure \(5\)\n$/;

function within(root, candidate) {
  const path = relative(root, candidate);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function absolute(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096) {
    throw new Error("Expected bounded absolute paths");
  }
  return resolve(path);
}

function integer(value, max, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid sandbox ${label}`);
}

function identity(entry) {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

function optionalStat(path) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

function paths(values = [], max = 1024) {
  if (!Array.isArray(values) || values.length > max) throw new Error("Invalid sandbox path list");
  return [...new Set(values.map(absolute))].sort();
}

async function policyPaths(values) {
  const result = [];
  for (const path of values) {
    result.push(path);
    const canonical = await realpath(path).catch(error => {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    });
    if (canonical && canonical !== path) result.push(canonical);
  }
  return Object.freeze([...new Set(result)].sort());
}

async function exceptionPaths(values, allowNew) {
  return Object.freeze(await Promise.all(paths(values, 16).map(async path => {
    const entry = await optionalStat(path);
    if (!entry && !allowNew) throw new Error("The exception path is unavailable");
    if (entry && !(entry.isFile() || entry.isDirectory())) throw new Error("Expected a regular exception path");
    if (entry?.isFile() && entry.nlink !== 1n) throw new Error("Expected an unlinked exception file");
    const parent = await realpath(dirname(path));
    const canonical = entry ? await realpath(path) : join(parent, basename(path));
    if (canonical === parse(canonical).root) throw new Error("An exception cannot grant a volume root");
    return Object.freeze({ path: canonical, directory: entry?.isDirectory() ?? false,
      identity: entry && identity(entry), parentIdentity: identity(await lstat(parent, { bigint: true })) });
  })));
}

async function normalizeException(value) {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["readPaths", "writePaths", "network"].includes(key)) ||
      (value.network !== undefined && typeof value.network !== "boolean")) throw new Error("Invalid sandbox exception");
  const [readPaths, writePaths] = await Promise.all([
    exceptionPaths(value.readPaths, false), exceptionPaths(value.writePaths, true),
  ]);
  if (!readPaths.length && !writePaths.length && !value.network) throw new Error("Empty sandbox exception");
  return Object.freeze({ readPaths, writePaths, network: value.network === true });
}

export function invocation(platform, policy) {
  if (!modes.has(policy.mode)) throw new Error("Unknown sandbox mode");
  if (platform === "darwin") return ["/usr/bin/sandbox-exec", seatbeltArgs(policy)];
  if (platform === "win32") {
    if (policy.excludedPaths?.length || policy.protectedPaths?.length || policy.exception) {
      throw new Error("The Windows sandbox cannot enforce this project policy");
    }
    return [windowsHelper, [policy.mode, policy.workspace, policy.scratch, policy.runtime, policy.command, ...policy.args]];
  }
  throw new Error("Native sandbox runner unavailable on this platform");
}

export async function reapGroup(pid, signal = process.kill) {
  if (!pid) return;
  try { signal(-pid, "SIGKILL"); }
  catch (error) {
    if (error.code === "ESRCH") return;
    if (error.code !== "EPERM") throw error;
    // A short-lived group can enter exit while its final pipe data is delivered.
    // Confirm disappearance before accepting a rejected group signal.
    for (const ms of [0, 5, 20, 50]) {
      await delay(ms);
      try { signal(-pid, 0); }
      catch (probeError) {
        if (probeError.code === "ESRCH") return;
        if (probeError.code !== "EPERM") throw probeError;
      }
    }
    throw error;
  }
}

async function notify(callback, action, signal) {
  signal?.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    const decision = await Promise.race([Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return callback(action);
    }), stopped]);
    signal?.throwIfAborted();
    return decision;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function decodeOutput(chunks, budget) {
  const text = Buffer.concat(chunks).toString("utf8");
  const size = Buffer.byteLength(text);
  if (size <= budget) return { text, size, clipped: false };
  // Malformed or cut-off UTF-8 can expand when converted to replacement characters.
  const clipped = new StringDecoder("utf8").write(Buffer.from(text).subarray(0, budget));
  return { text: clipped, size: Buffer.byteLength(clipped), clipped: true };
}

async function execute({ program, args, cwd, scratch, electronNode, stdin, signal, timeoutMs, maxOutputBytes }) {
  signal?.throwIfAborted();
  const windows = process.platform === "win32";
  if (windows && stdin !== undefined) throw new Error("Script stdin is unavailable with the Windows helper");
  const startError = cause => new Error("The native sandbox could not start", { cause });
  let child;
  try {
    child = spawn(program, args, {
      cwd, detached: !windows, windowsHide: true,
      stdio: [windows || stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...(windows ? { SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch } : { PATH: "/usr/bin:/bin" }),
        HOME: scratch, TMPDIR: scratch, LANG: "en_US.UTF-8",
        ...(electronNode && { ELECTRON_RUN_AS_NODE: "1" }) },
    });
  } catch (error) {
    throw startError(error);
  }
  let interrupted;
  let cleanup;
  let rejectCompletion;
  function reap() {
    if (!cleanup && !windows) {
      cleanup = reapGroup(child.pid);
      cleanup.catch(rejectCompletion);
    }
    return cleanup;
  }
  function stop(reason) {
    if (interrupted) return;
    interrupted = reason;
    if (windows) child.stdin?.end();
    else reap();
  }
  const completion = new Promise((resolve, reject) => {
    rejectCompletion = reject;
    child.once("error", error => reject(startError(error)));
    child.once("exit", reap);
    child.once("close", (...status) => resolve(status));
  });
  const abort = () => stop("cancelled");
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  const result = { stdout: [], stderr: [] };
  let remaining = maxOutputBytes;
  function collect(name, chunk) {
    if (remaining) result[name].push(chunk.subarray(0, remaining));
    if (chunk.length > remaining) stop("output-limit");
    remaining = Math.max(0, remaining - chunk.length);
  }
  child.stdout?.on("data", chunk => collect("stdout", chunk));
  // Electron checks the parent's audit token during Node startup. Ignore only
  // its known first-line diagnostic so the script gets the full output budget.
  let startup = electronNode ? Buffer.alloc(0) : undefined;
  child.stderr?.on("data", chunk => {
    if (!startup) return collect("stderr", chunk);
    const end = chunk.indexOf(10) + 1;
    const size = end || chunk.length;
    if (startup.length + size > 160) {
      collect("stderr", startup);
      startup = undefined;
      return collect("stderr", chunk);
    }
    startup = Buffer.concat([startup, chunk.subarray(0, size)]);
    if (!end) return;
    if (!electronStartupDiagnostic.test(startup.toString("utf8"))) collect("stderr", startup);
    startup = undefined;
    if (end < chunk.length) collect("stderr", chunk.subarray(end));
  });
  child.stderr?.on("end", () => {
    if (startup?.length) collect("stderr", startup);
  });
  child.stdin?.on("error", () => {});
  if (stdin !== undefined) child.stdin?.end(stdin);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const [code, exitSignal] = await completion;
    const stdout = decodeOutput(result.stdout, maxOutputBytes);
    const stderr = decodeOutput(result.stderr, maxOutputBytes - stdout.size);
    if (!interrupted && (stdout.clipped || stderr.clipped)) interrupted = "output-limit";
    return { code, signal: exitSignal, interrupted, stdout: stdout.text, stderr: stderr.text };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await reap();
  }
}

/** The Host supplies executable, runtime, project grant, and any approval callback. */
export async function runSandbox({
  mode = "workspace-write", grant, workspace, runtime, command, args = [], electronNode = false, stdin,
  exception, onEscalation, approveOnce, signal, timeoutMs = 60_000, maxOutputBytes = 131_072,
}) {
  if (!modes.has(mode)) throw new Error("Unknown sandbox mode");
  if (!["darwin", "win32"].includes(process.platform)) throw new Error("Native sandbox runner unavailable on this platform");
  integer(timeoutMs, maxTimeout, "timeout");
  integer(maxOutputBytes, maxInputBytes, "output limit");
  if (!Array.isArray(args) || args.length > 128 || args.some(arg =>
    typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg) > maxArgBytes)) {
    throw new Error("Invalid argument list");
  }
  args = Object.freeze([...args]);
  if (typeof electronNode !== "boolean" ||
      (stdin !== undefined && (typeof stdin !== "string" || Buffer.byteLength(stdin) > maxInputBytes))) {
    throw new Error("Invalid sandbox input");
  }
  if (grant && (workspace !== undefined || typeof grant.rootIdentity !== "string")) {
    throw new Error("Expected a project grant with its directory identity");
  }
  const requestedRoot = absolute(grant?.root ?? workspace);
  const grantIdentity = grant?.rootIdentity;
  const exclusions = paths(grant?.excludedPaths);
  const protections = paths(grant?.protectedPaths);
  signal?.throwIfAborted();
  [workspace, runtime, command] = await Promise.all([requestedRoot, absolute(runtime), absolute(command)].map(path => realpath(path)));
  const [rootEntry, runtimeEntry, commandEntry, excludedPaths, protectedPaths, scoped] = await Promise.all([
    optionalStat(workspace), optionalStat(runtime), optionalStat(command), policyPaths(exclusions), policyPaths(protections),
    normalizeException(exception),
  ]);
  if (!rootEntry?.isDirectory() || !runtimeEntry?.isDirectory() ||
      workspace === parse(workspace).root || runtime === parse(runtime).root) throw new Error("Invalid grant root");
  if (grantIdentity !== undefined && (requestedRoot !== workspace || grantIdentity !== identity(rootEntry))) {
    throw new Error("The sandbox project directory changed");
  }
  if (!commandEntry?.isFile() || !within(runtime, command)) throw new Error("Executable outside the trusted runtime");
  if (within(workspace, runtime) || within(runtime, workspace)) throw new Error("Runtime must be outside the workspace");
  if (mode === "read-only" && scoped?.writePaths.length) throw new Error("Read-only execution cannot grant a write exception");
  if (grant && mode === "danger-full-access") throw new Error("Project grants require a scoped sandbox exception");
  if (excludedPaths.some(path => within(path, workspace)) || protectedPaths.some(path => within(path, workspace))) {
    throw new Error("The sandbox project is covered by a protected policy path");
  }
  if (process.platform === "win32" && (grant || scoped)) throw new Error("The Windows sandbox cannot enforce this project policy");

  const action = Object.freeze({ kind: "sandbox_escalation", mode, workspace, runtime, command, args, electronNode,
    timeoutMs, maxOutputBytes, stdinDigest: stdin === undefined ? undefined : createHash("sha256").update(stdin).digest("hex"),
    grant: Object.freeze({ root: workspace, rootIdentity: identity(rootEntry), excludedPaths, protectedPaths }),
    exception: scoped });
  if ((mode === "danger-full-access" || scoped) &&
      (typeof approveOnce !== "function" || await notify(approveOnce, action, signal) !== true)) {
    throw new Error("Explicit approval required for this command");
  }

  const scratch = await mkdtemp(join(await realpath(tmpdir()), "officedex-sandbox-"));
  let result;
  try {
    const [currentRoot, currentRuntime, currentCommand, currentExcluded, currentProtected] = await Promise.all([
      ...[workspace, runtime, command].map(path => optionalStat(path)),
      policyPaths(exclusions), policyPaths(protections),
    ]);
    if (!currentRoot?.isDirectory() || identity(currentRoot) !== identity(rootEntry) || await realpath(workspace) !== workspace) {
      throw new Error("The sandbox project directory changed");
    }
    if (!currentRuntime || identity(currentRuntime) !== identity(runtimeEntry) || !currentCommand?.isFile() ||
        identity(currentCommand) !== identity(commandEntry) || currentCommand.mtimeNs !== commandEntry.mtimeNs ||
        currentCommand.ctimeNs !== commandEntry.ctimeNs || currentCommand.size !== commandEntry.size) {
      throw new Error("The sandbox executable changed");
    }
    if (JSON.stringify([excludedPaths, protectedPaths]) !== JSON.stringify([currentExcluded, currentProtected])) {
      throw new Error("The sandbox project policy changed");
    }
    if (scoped) {
      const currentException = await normalizeException(exception);
      if (JSON.stringify(scoped) !== JSON.stringify(currentException)) throw new Error("The approved exception paths changed");
    }
    const cwdIdentity = `${rootEntry.dev}:${rootEntry.ino}:${rootEntry.birthtimeNs / 1_000_000_000n}`;
    const [program, argv] = invocation(process.platform, { mode, workspace, scratch, runtime, command, args, cwdIdentity,
      excludedPaths, protectedPaths, exception: scoped });
    if (argv.reduce((bytes, arg) => bytes + Buffer.byteLength(arg) + 1, 0) > maxArgBytes) {
      throw new Error("The sandbox policy and arguments exceed the size limit");
    }
    const cwd = process.platform === "win32" ? dirname(windowsHelper) : workspace;
    result = await execute({ program, args: argv, cwd, scratch, electronNode, stdin, signal, timeoutMs, maxOutputBytes });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (result.code === 125 && result.stderr.includes("The sandbox project directory changed.")) {
    throw new Error("The sandbox project directory changed");
  }
  if (result.code && !result.interrupted && !scoped && mode !== "danger-full-access" &&
      typeof onEscalation === "function" && permissionDenied.test(result.stderr)) {
    await notify(onEscalation, action, signal);
  }
  return result;
}
