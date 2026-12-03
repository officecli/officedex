import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { seatbeltArgs } from "./seatbelt.mjs";

const windowsHelper = fileURLToPath(new URL("../bin/officedex-sandbox.exe", import.meta.url));

export function invocation(platform, policy) {
  if (!["read-only", "workspace-write", "danger-full-access"].includes(policy.mode)) throw new Error("Unknown sandbox mode");
  if (platform === "darwin") return policy.mode === "danger-full-access"
    ? [policy.command, policy.args] : ["/usr/bin/sandbox-exec", seatbeltArgs(policy)];
  if (platform === "win32") return [windowsHelper,
    [policy.mode, policy.workspace, policy.scratch, policy.runtime, policy.command, ...policy.args]];
  throw new Error("Native sandbox runner unavailable on this platform");
}

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

// Called by the trusted host. The model supplies argv, never the grant roots.
export async function runSandbox({
  mode = "workspace-write", workspace, runtime, command, args = [], electronNode = false,
  onEscalation, approveOnce, signal, timeoutMs = 60_000,
}) {
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw new Error("Invalid argument list");
  args = Object.freeze([...args]);
  if (![workspace, runtime, command].every(path => typeof path === "string" && isAbsolute(path))) {
    throw new Error("Expected absolute paths");
  }
  [workspace, runtime, command] = await Promise.all([workspace, runtime, command].map(path => realpath(path)));
  const childPath = relative(runtime, command);
  if (childPath === ".." || childPath.startsWith(`..${sep}`) || isAbsolute(childPath)) {
    throw new Error("Executable outside the trusted runtime");
  }
  for (const root of [workspace, runtime]) {
    if (root === parse(root).root || !(await stat(root)).isDirectory()) throw new Error("Invalid grant root");
  }
  const runtimeInProject = relative(workspace, runtime);
  if (runtimeInProject !== ".." && !runtimeInProject.startsWith(`..${sep}`) && !isAbsolute(runtimeInProject)) {
    throw new Error("Runtime must be outside the workspace");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid sandbox timeout");
  }
  signal?.throwIfAborted();
  if (mode === "danger-full-access") {
    const granted = await approveOnce?.({ kind: "sandbox_escalation", workspace, command, args, mode, electronNode });
    if (granted !== true) throw new Error("Explicit approval required for this command");
    signal?.throwIfAborted();
  }
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "officedex-sandbox-"));
  let child;
  let timer;
  let interrupted;
  function stop(reason) {
    interrupted ??= reason;
    if (process.platform === "win32") child.stdin.end();
    else killGroup(child);
  }
  const abort = () => stop("cancelled");
  try {
    const [program, argv] = invocation(process.platform, { mode, workspace, scratch, runtime, command, args });
    const windows = process.platform === "win32";
    child = spawn(program, argv, {
      cwd: windows ? fileURLToPath(new URL("../bin/", import.meta.url)) : workspace, detached: !windows, windowsHide: true,
      stdio: [windows ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...(windows ? { SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch } : { PATH: "/usr/bin:/bin" }),
        HOME: scratch, TMPDIR: scratch,
        ...(electronNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    });
    timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const output = { stdout: "", stderr: "" };
    for (const name of Object.keys(output)) {
      child[name].setEncoding("utf8");
      child[name].on("data", chunk => { output[name] = (output[name] + chunk).slice(-65536); });
    }
    const [code, exitSignal] = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!windows) killGroup(child);
      });
      child.once("close", (...result) => resolve(result));
    });
    const result = { code, signal: exitSignal, interrupted, ...output };
    if (code && /EPERM|EACCES|operation not permitted|permission denied|access is denied/i.test(output.stderr)) {
      await onEscalation?.({ kind: "sandbox_escalation", mode, command });
    }
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await rm(scratch, { recursive: true, force: true });
  }
}
