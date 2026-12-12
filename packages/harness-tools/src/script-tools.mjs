import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runSandbox } from "../../sandbox/src/run.mjs";

const name = "script_run";
const runtimes = Object.freeze(["shell", "node", "python"]);
const maxScriptBytes = 8192;
const limits = Object.freeze({ timeoutMs: 60_000, maxOutputBytes: 32_768 });
const changed = "The reviewed script invocation changed. Request a new review.";

export const scriptToolDefinitions = [{
  name,
  description: "Run a local data-processing script in the current project's sandbox. Use project-relative paths.",
  parameters: {
    type: "object",
    properties: {
      runtime: { type: "string", enum: runtimes, description: "Choose POSIX shell, Node 24 JavaScript/TypeScript (built-in fetch/fs, supports top-level await, import, and require), or isolated Python 3 (standard library only, no third-party packages like requests; use urllib.request for HTTP)." },
      script: { type: "string", minLength: 1, maxLength: maxScriptBytes, description: "Inline source, at most 8192 UTF-8 bytes." },
    },
    required: ["runtime", "script"],
    additionalProperties: false,
  },
}];

const sha256 = text => createHash("sha256").update(text).digest("hex");
const entryId = entry => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;

function pathWithin(root, path) {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

function absolutePath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096) {
    throw new Error("Invalid trusted script path.");
  }
  return resolve(path);
}

function pathList(values, max) {
  if (values === undefined) return Object.freeze([]);
  if (!Array.isArray(values) || values.length > max) throw new Error("Invalid trusted script path list.");
  return Object.freeze([...new Set(Array.from(values, absolutePath))].sort());
}

async function optionalStat(path) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function runtimeFingerprint({ runtime, command }) {
  const [directory, executable] = await Promise.all([lstat(runtime, { bigint: true }), lstat(command, { bigint: true })]);
  if (!directory.isDirectory() || !executable.isFile()) throw new Error("Invalid script runtime.");
  return [entryId(directory), entryId(executable), String(executable.mtimeNs), String(executable.ctimeNs), String(executable.size)];
}

async function trustedRuntime(kind) {
  if (process.platform !== "darwin") throw new Error("Project script sandbox is unavailable on this platform.");
  /** @type {{ runtime: string, command: string, args: string[], electronNode: boolean }[]} */
  const candidates = [];
  if (kind === "shell") {
    candidates.push({ runtime: "/bin", command: "/bin/sh", args: ["-s"], electronNode: false });
  } else if (kind === "node" && process.versions.node.split(".")[0] === "24") {
    const command = await realpath(process.execPath);
    const electronNode = Boolean(process.versions.electron);
    const bin = dirname(command);
    const contents = dirname(bin);
    if (!electronNode || (basename(bin) === "MacOS" && basename(contents) === "Contents" && dirname(contents).endsWith(".app"))) {
      candidates.push({ runtime: electronNode ? contents : bin, command,
        args: ["--input-type=module-typescript", "-"], electronNode });
    }
  } else if (kind === "python") {
    for (const runtime of [
      "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework",
      "/Library/Frameworks/Python.framework",
    ]) {
      candidates.push({ runtime, command: join(runtime, "Versions/Current/bin/python3"),
        args: ["-IB", "-"], electronNode: false });
    }
  }
  for (const candidate of candidates) {
    try {
      const [runtime, command] = await Promise.all([realpath(candidate.runtime), realpath(candidate.command)]);
      if (!pathWithin(runtime, command) || runtime === command) continue;
      await access(command, constants.X_OK);
      const options = { ...candidate, runtime, command, args: Object.freeze(candidate.args) };
      return { options, fingerprint: await runtimeFingerprint(options) };
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
  throw new Error(`The trusted ${kind} runtime is unavailable.`);
}

async function canonicalPolicyPaths(paths) {
  const canonical = await Promise.all(paths.map(path => realpath(path).catch(error => {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    return path;
  })));
  return [...new Set([...paths, ...canonical])].sort();
}

async function scopedFiles(paths, allowCreate) {
  return Promise.all(paths.map(async path => {
    const entry = await optionalStat(path);
    const parent = await realpath(dirname(path));
    const canonical = entry ? await realpath(path) : join(parent, basename(path));
    if (path !== canonical || (entry ? !entry.isFile() || entry.nlink !== 1n : !allowCreate)) {
      throw new Error("Script approval requires a canonical, regular file path.");
    }
    const parentIdentity = entryId(await lstat(parent, { bigint: true }));
    return { path, directory: false, identity: entry && entryId(entry), parentIdentity };
  }));
}

async function reviewInvocation(options) {
  const { grant, exception, stdin, ...processOptions } = options;
  const [excludedPaths, protectedPaths, readPaths, writePaths] = await Promise.all([
    canonicalPolicyPaths(grant.excludedPaths), canonicalPolicyPaths(grant.protectedPaths),
    scopedFiles(exception.readPaths, false), scopedFiles(exception.writePaths, true),
  ]);
  if ([...readPaths, ...writePaths].some(({ path }) => excludedPaths.some(root => pathWithin(root, path))) ||
      writePaths.some(({ path }) => protectedPaths.some(root => pathWithin(root, path)))) {
    throw new Error("Script approval cannot override project file protections.");
  }
  return { kind: "sandbox_escalation", ...processOptions, workspace: grant.root, stdinDigest: sha256(stdin),
    grant: { ...grant, excludedPaths, protectedPaths }, exception: { readPaths, writePaths, network: exception.network } };
}

function invocationKey(action) {
  const { grant, exception } = action;
  const files = entries => entries.map(({ path, directory, identity, parentIdentity }) =>
    [path, directory, identity, parentIdentity]);
  return JSON.stringify([
    action.kind, action.mode, action.workspace, action.runtime, action.command, action.args, action.electronNode,
    action.timeoutMs, action.maxOutputBytes, action.stdinDigest,
    grant.root, grant.rootIdentity, grant.excludedPaths, grant.protectedPaths,
    files(exception.readPaths), files(exception.writePaths), exception.network,
  ]);
}

function reviewValue(value, quote = false) {
  const display = quote ? JSON.stringify(value) : value;
  return display.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => {
    return `\\u{${character.codePointAt(0).toString(16)}}`;
  });
}

const nodePrelude =
  'globalThis.require ??= process.getBuiltinModule("node:module").createRequire(' +
  'process.getBuiltinModule("node:url").pathToFileURL(process.getBuiltinModule("node:path").join(process.cwd(), "_"))); ' +
  'globalThis.__dirname ??= process.cwd(); ' +
  'globalThis.__filename ??= process.getBuiltinModule("node:path").join(process.cwd(), "[stdin]");';

function prepareScript(runtime, script, file) {
  if (runtime === "node") {
    const body = script.replace(/^\uFEFF?(?:#![^\r\n]*(?:\r?\n|$))?/, "");
    const input = file === undefined ? "" : ` globalThis.OFFICEDEX_INPUT_FILE = ${JSON.stringify(file)};`;
    return `${nodePrelude}${input}\n${body}`;
  }
  if (file === undefined) return script;
  switch (runtime) {
    case "shell":
      return `readonly OFFICEDEX_INPUT_FILE='${file.replaceAll("'", "'\\''")}'\n${script}`;
    case "python":
      return `exec(compile(${JSON.stringify(script)}, "<officedex-script>", "exec"), ` +
        `{"__name__": "__main__", "OFFICEDEX_INPUT_FILE": ${JSON.stringify(file)}})\n`;
    default:
      throw new Error("Unknown script runtime.");
  }
}

/**
 * The Host supplies the project grant and any optional one-invocation exception.
 * An attached input file comes from the Host and must be one of the scoped paths.
 * It owns the durable approval gate and calls execute with the matching decision.
 */
export function createScriptTools({ grant, exception, inputFile, fullAccess = false, run = runSandbox }) {
  if (!grant || typeof grant.rootIdentity !== "string" || !grant.rootIdentity) {
    throw new Error("A project grant is required for script execution.");
  }
  const project = Object.freeze({
    root: absolutePath(grant.root), rootIdentity: grant.rootIdentity,
    excludedPaths: pathList(grant.excludedPaths, 1024), protectedPaths: pathList(grant.protectedPaths, 1024),
  });
  let scoped;
  if (exception !== undefined) {
    if (!exception || typeof exception !== "object" || Array.isArray(exception) ||
        Object.keys(exception).some(key => !["readPaths", "writePaths", "network"].includes(key))) {
      throw new Error("Invalid trusted script exception.");
    }
    const requestedNetwork = Object.hasOwn(exception, "network") ? exception.network : undefined;
    if (requestedNetwork !== undefined && typeof requestedNetwork !== "boolean") {
      throw new Error("Invalid trusted script exception.");
    }
    const network = requestedNetwork === true;
    const readPaths = pathList(exception.readPaths, 16);
    const writePaths = pathList(exception.writePaths, 16);
    if (!network && !readPaths.length && !writePaths.length) throw new Error("The script exception is empty.");
    scoped = Object.freeze({ readPaths, writePaths, network });
  }
  if (inputFile !== undefined &&
      (inputFile !== absolutePath(inputFile) ||
        !(scoped?.readPaths.includes(inputFile) || scoped?.writePaths.includes(inputFile)))) {
    throw new Error("The attached input file must match a scoped file path.");
  }
  const prepared = new WeakMap();

  return {
    async prepare(call, { signal } = {}) {
      signal?.throwIfAborted();
      const args = call?.args;
      if (call?.name !== name || typeof call.callId !== "string" || !call.callId || !args ||
          typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 2 ||
          !Object.hasOwn(args, "runtime") || !Object.hasOwn(args, "script") || !runtimes.includes(args.runtime) ||
          typeof args.script !== "string" || !args.script.isWellFormed() || args.script.includes("\0") ||
          args.script.length > maxScriptBytes || Buffer.byteLength(args.script) > maxScriptBytes || !args.script.trim()) {
        throw new Error("Invalid arguments for script_run.");
      }
      const { callId } = call;
      const { runtime, script } = args;
      const selected = await trustedRuntime(runtime);
      const stdin = prepareScript(runtime, script, inputFile);
      const options = Object.freeze({ ...selected.options, ...limits, stdin, ...(fullAccess === true
        ? { workspace: project.root, mode: "danger-full-access" }
        : { grant: project, mode: "workspace-write", ...(scoped && { exception: scoped }) }) });
      const invocation = !fullAccess && scoped && await reviewInvocation(options);
      const key = invocation && invocationKey(invocation);
      let escalation;
      if (key) {
        const hasFiles = scoped.readPaths.length > 0 || scoped.writePaths.length > 0;
        const scope = scoped.network
          ? `make outbound network connections${hasFiles ? " and access the listed files" : ""}`
          : "access the listed files";
        const details = [
          { label: "Project folder", value: reviewValue(project.root) },
          { label: "Project access", value: "Read and write files in the project and this run's temporary folder. Project exclusions and write protections still apply." },
          { label: "Runtime", value: runtime },
          { label: "Runtime files", value: `Read-only access to ${reviewValue(selected.options.runtime, true)}, plus sandbox-permitted system files and helpers.` },
          ...(scoped.network ? [{
            label: "Outbound network", value: "Any reachable destination for this run. The script can send data it can read.",
          }] : []),
          ...scoped.readPaths.map(path => ({ label: "Allow reading", value: reviewValue(path) })),
          ...scoped.writePaths.map(path => ({ label: "Allow writing", value: reviewValue(path) })),
          ...(inputFile === undefined ? [] : [{ label: "Input file binding", value: `OFFICEDEX_INPUT_FILE points to ${reviewValue(inputFile, true)}.` }]),
          { label: "Script source", value: reviewValue(script, true) },
        ];
        if (Buffer.byteLength(JSON.stringify(details)) > 63_000) throw new Error("The script invocation is too large to review.");
        escalation = Object.freeze({
          identity: sha256(JSON.stringify([callId, key, selected.fingerprint])),
          text: `Run this script with project write access and allow it to ${scope} once?`,
          approvalScope: Object.freeze({
            network: Boolean(scoped.network),
            readPaths: Object.freeze([...scoped.readPaths]),
            writePaths: Object.freeze([...scoped.writePaths]),
            runtime,
          }),
          details: Object.freeze(details.map(detail => Object.freeze(detail))),
        });
      }
      signal?.throwIfAborted();
      const action = Object.freeze(escalation ? { escalation } : {});
      prepared.set(action, { options, key, fingerprint: JSON.stringify(selected.fingerprint) });
      return action;
    },
    async execute(action, { signal, approved, validateGrant } = {}) {
      const entry = prepared.get(action);
      if (!entry) throw new Error("This prepared script invocation is unavailable or was already used.");
      const { options, key, fingerprint } = entry;
      if ((key || fullAccess === true) && approved !== true) throw new Error("Explicit approval is required for this script invocation.");
      prepared.delete(action);
      signal?.throwIfAborted();
      async function revalidate() {
        signal?.throwIfAborted();
        if (JSON.stringify(await runtimeFingerprint(options)) !== fingerprint) throw new Error(changed);
        await validateGrant?.();
        signal?.throwIfAborted();
      }
      await revalidate();
      let approvalConsumed = false;
      let requiresApproval = false;
      const result = await run({
        ...options, signal,
        ...(fullAccess === true ? {
          async approveOnce(actual) {
            if (approvalConsumed || actual.mode !== "danger-full-access" || actual.grant.rootIdentity !== project.rootIdentity) return false;
            approvalConsumed = true;
            await revalidate();
            return true;
          },
        } : key ? {
          async approveOnce(actual) {
            if (approvalConsumed) return false;
            approvalConsumed = true;
            if (invocationKey(actual) !== key) throw new Error(changed);
            await revalidate();
            return true;
          },
        } : { onEscalation() { requiresApproval = true; } }),
      });
      signal?.throwIfAborted();
      const { code, signal: exitSignal, interrupted, stdout, stderr } = result;
      return { failed: code !== 0 || Boolean(interrupted), text: JSON.stringify({
        code, signal: exitSignal, interrupted, stdout, stderr, ...(requiresApproval && { requiresApproval }),
      }) };
    },
  };
}
