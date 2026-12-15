import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const releaseRoot = "https://github.com/officecli/officecli-dist/releases/download";
const releaseFeed = "https://api.github.com/repos/officecli/officecli-dist/releases/latest";
const versionPattern = "\\d+\\.\\d+\\.\\d+";
const maxArtifact = 160 * 1024 * 1024;
const execute = promisify(execFile);
const requiredMethods = ["session/open", "task/invoke", "task/respond", "task/cancel", "pptx/analyze-template"];
const nameFor = platform => platform === "win32" ? "officecli.exe" : "officecli";

function readVersion(text) {
  const match = new RegExp(`^officecli version v?(${versionPattern}(?:-[\\w.-]+)?|dev) \\(([a-f\\d]{7,64}|unknown), ([^\\r\\n]+)\\)$`, "i")
    .exec(text.trim());
  if (!match) throw new Error("OfficeCLI returned an unrecognized version");
  return { version: match[1], commit: match[2], buildDate: match[3] };
}

function newer(candidate, current) {
  if (current === "dev") return candidate !== "dev";
  if (candidate === "dev") return false;
  const before = current.split("-", 1)[0].split(".").map(Number);
  for (const [index, part] of candidate.split(".").map(Number).entries()) {
    if (part !== before[index]) return part > before[index];
  }
  return current.includes("-");
}

async function binaryDigest(binary) {
  const info = await lstat(binary);
  if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxArtifact) {
    throw new Error("Invalid OfficeCLI executable");
  }
  return createHash("sha256").update(await readFile(binary)).digest("hex");
}

function runUpgrade(binary, options) {
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const child = spawn(binary, ["upgrade", "--apply"], {
      cwd: options.cwd, env: options.env, stdio: "ignore", detached: true, shell: false,
    });
    let killTimer;
    const kill = signal => {
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== "ESRCH") child.kill(signal); }
    };
    const abort = () => {
      if (!child.pid || killTimer) return;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 1000).unref();
    };
    const abortOnSpawn = () => { if (options.signal.aborted) abort(); };
    options.signal.addEventListener("abort", abort, { once: true });
    child.once("spawn", abortOnSpawn);
    abortOnSpawn();
    child.once("error", reject);
    child.once("close", code => {
      options.signal.removeEventListener("abort", abort);
      child.off("spawn", abortOnSpawn);
      clearTimeout(killTimer);
      if (options.signal.aborted) {
        if (child.pid) kill("SIGKILL");
        reject(options.signal.reason);
      }
      else if (code !== 0) reject(new Error(`OfficeCLI self-update failed (${code ?? "interrupted"})`));
      else resolve();
    });
  });
}

async function run(binary, args, { env, cwd, input, signal }) {
  const operation = execute(binary, args, {
    cwd, env, signal, windowsHide: true, timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
  });
  operation.child.stdin.on("error", () => {});
  operation.child.stdin.end(input);
  try { return (await operation).stdout; }
  catch {
    signal?.throwIfAborted();
    throw new Error(`OfficeCLI ${args[0]} failed`);
  }
}

async function capabilities(binary, options) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
  let output = Buffer.from(await run(binary, ["agent-bridge"], {
    ...options, input: `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  }));
  while (output.length) {
    const separator = output.indexOf("\r\n\r\n");
    if (separator < 0) break;
    const size = Number(/(?:^|\r\n)Content-Length:\s*(\d+)(?:\r\n|$)/i.exec(output.subarray(0, separator).toString())?.[1]);
    const end = separator + 4 + size;
    if (!size || end > output.length) break;
    const frame = JSON.parse(output.subarray(separator + 4, end).toString());
    if (frame?.id === 1 && frame.jsonrpc === "2.0") return frame.result;
    output = output.subarray(end);
  }
}

function requireCompatibility(result, identity) {
  const caps = result?.capabilities;
  if (result?.server_name !== "officecli-agent-bridge" || result.server_version !== identity.version ||
      !/^\d{4}-\d{2}-\d{2}$/.test(result.protocol_version ?? "") || result.protocol_version < "2026-09-04" ||
      !Array.isArray(caps?.methods) || !requiredMethods.every(method => caps.methods.includes(method)) ||
      caps.pptx_svg_design?.v1 !== true || caps.pptx_svg_design.backend !== "svg-design" ||
      caps.pptx_svg_design.contract !== "svg-design/v1" ||
      caps.pptx_presentation_runtime?.ssr_bundle_v1 !== true || caps.pptx_presentation_runtime?.vite_free !== true) {
    throw new Error("OfficeCLI update does not support this desktop build's bridge and SVG contract with a Vite-free presentation runtime");
  }
}

async function releaseBody(fetch, url, limit, signal) {
  let target = new URL(url);
  for (let i = 0; i < 4; i++) {
    const response = await fetch(target, { redirect: "manual", credentials: "omit", signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) break;
      target = new URL(location, target);
      if (target.username || target.password ||
        !["https://github.com", "https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(target.origin)) {
        throw new Error("Unexpected OfficeCLI release redirect");
      }
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new Error(`OfficeCLI release download failed (${response.status})`);
    }
    const buffers = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > limit) throw new Error("OfficeCLI release exceeds download limit");
      buffers.push(chunk);
    }
    return Buffer.concat(buffers, length);
  }
  throw new Error("OfficeCLI release redirect did not resolve");
}

async function downloadRelease({ directory, version, platform, arch, fetch, signal, binary, extract }) {
  const target = platform === "win32" ? "windows" : platform;
  const asset = `officecli_${version}_${target}_${arch === "x64" ? "amd64" : arch}.tar.gz`;
  const base = `${releaseRoot}/v${version}`;
  const checksums = await releaseBody(fetch, `${base}/checksums.txt`, 64 * 1024, signal);
  const entries = checksums.toString().split(/\r?\n/).map(line => /^([a-f\d]{64})\s+\*?(\S+)$/i.exec(line.trim()))
    .filter(match => match?.[2] === asset);
  if (entries.length !== 1) throw new Error("OfficeCLI release checksum missing or ambiguous");
  const archive = await releaseBody(fetch, `${base}/${asset}`, maxArtifact, signal);
  if (createHash("sha256").update(archive).digest("hex") !== entries[0][1].toLowerCase()) {
    throw new Error("OfficeCLI release checksum mismatch");
  }
  const filename = path.join(directory, asset);
  await writeFile(filename, archive, { flag: "wx", mode: 0o600 });
  const bytes = await extract(filename, signal);
  if (platform === "win32") {
    const pe = bytes.length >= 64 && bytes.readUInt16LE(0) === 0x5a4d ? bytes.readUInt32LE(60) : -1;
    if (pe < 64 || pe + 26 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550 ||
        bytes.readUInt16LE(pe + 4) !== (arch === "x64" ? 0x8664 : 0xaa64) || bytes.readUInt16LE(pe + 24) !== 0x20b) {
      throw new Error("OfficeCLI release has the wrong Windows executable architecture");
    }
  }
  await writeFile(binary, bytes, { flag: "wx", mode: 0o700 });
}

function localEnvironment(directory, platform) {
  const system = process.env.SystemRoot || "C:\\Windows";
  return {
    PATH: platform === "darwin" ? "/usr/bin:/bin:/usr/sbin:/sbin" : path.join(system, "System32"),
    ...(platform === "win32" && { SystemRoot: system, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory }),
    HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory, XDG_CONFIG_HOME: directory,
    OFFICE_CLI_CONFIG: path.join(directory, "config.json"),
    OFFICECLI_INSTALL_METHOD: "script", OFFICECLI_SKIP_UPDATE_CHECK: "1",
    OFFICECLI_SKIP_SKILL_PREFLIGHT: "1", OFFICECLI_SKIP_PUBLISH_SETUP: "1",
  };
}

/** Create in the privileged main process. Apply only from a trusted user action. */
export function createOfficeCliUpdater({ userData, resourcesPath, platform = process.platform, arch = process.arch,
  fetch = globalThis.fetch, runCommand = run, upgrade = runUpgrade, extractWindows = async (archive, signal) => {
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    return (await execute(tar, ["-xOf", archive, "officecli.exe"], {
      signal, encoding: "buffer", maxBuffer: maxArtifact, timeout: 20_000, windowsHide: true,
    })).stdout;
  }, extractMac = async (archive, signal) => (await execute("/usr/bin/tar", ["-xOf", archive, "officecli"], {
    signal, encoding: "buffer", maxBuffer: maxArtifact, timeout: 20_000,
  })).stdout, probe = capabilities } = {}) {
  if (![userData, resourcesPath].every(value => typeof value === "string" && path.isAbsolute(value)) ||
      !["darwin", "win32"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error("OfficeCLI updates require packaged resources, user data, and a supported platform");
  }
  const root = path.join(userData, "v2", "officecli");
  const name = nameFor(platform);
  const bundled = path.join(resourcesPath, "officecli", name);
  const pointer = path.join(root, "current.json");
  let inFlight = false;

  async function prepareRoot() {
    const canonical = await realpath(userData);
    let current = canonical;
    for (const part of ["v2", "officecli"]) {
      current = path.join(current, part);
      await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
      if (!(await lstat(current)).isDirectory()) throw new Error("Invalid OfficeCLI runtime directory");
    }
  }

  async function selected() {
    try {
      const parent = await realpath(userData);
      if (await realpath(root) !== path.join(parent, "v2", "officecli")) throw new Error();
      const info = await lstat(pointer);
      if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error();
      const record = JSON.parse(await readFile(pointer, "utf8"));
      if (record.format !== 1 || record.platform !== platform || record.arch !== arch ||
          !/^[a-f\d]{64}$/.test(record.sha256) || record.bundledSha256 !== await binaryDigest(bundled)) throw new Error();
      const dir = path.join(root, record.sha256);
      const binary = path.join(dir, name);
      if (!(await lstat(dir)).isDirectory() || await binaryDigest(binary) !== record.sha256) throw new Error();
      return { source: "managed", binary, version: record.version, commit: record.commit, sha256: record.sha256 };
    } catch {
      return { source: "bundled", binary: bundled };
    }
  }

  async function scoped(signal, operation) {
    signal.throwIfAborted();
    await prepareRoot();
    const directory = await mkdtemp(path.join(root, ".upgrade-"));
    const options = { cwd: directory, env: localEnvironment(directory, platform), signal };
    try { return await operation(directory, options); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }

  async function checkCurrent(current, options) {
    const identity = readVersion(await runCommand(current.binary, ["--version"], options));
    if (identity.version.includes("-")) {
      // Released upgraders can misread dotted RC labels and date-only build stamps.
      const metadata = JSON.parse(await releaseBody(fetch, releaseFeed, 256 * 1024, options.signal));
      const release = new RegExp(`^v?(${versionPattern})$`).exec(metadata?.tag_name);
      if (!release) throw new Error("OfficeCLI did not return a recognized stable release");
      return { ...current, ...identity, available: newer(release[1], identity.version), latestVersion: release[1] };
    }
    const output = await runCommand(current.binary, ["upgrade"], options);
    if (/^officecli is already up to date \([^)\r\n]+\)\.$/m.test(output)) return { ...current, ...identity, available: false };
    const release = new RegExp(`^Update available for officecli: current [^\\r\\n]+, latest stable v?(${versionPattern})\\.$`, "m").exec(output);
    if (!release) throw new Error("OfficeCLI did not return a recognized update status");
    return { ...current, ...identity, available: newer(release[1], identity.version), latestVersion: release[1] };
  }

  return {
    hostEnv: { OFFICEDEX_PACKAGED_OFFICECLI_USER_DATA: userData },
    async status() {
      const current = await selected();
      return scoped(AbortSignal.timeout(45_000), async (_dir, options) => ({
        ...current,
        ...readVersion(await runCommand(current.binary, ["--version"], options)),
        sha256: current.sha256 ?? await binaryDigest(current.binary),
      }));
    },
    async check({ signal } = {}) {
      const timeout = AbortSignal.timeout(45_000);
      return scoped(signal ? AbortSignal.any([timeout, signal]) : timeout, async (_dir, options) =>
        checkCurrent(await selected(), options));
    },
    async apply({ signal, expectedVersion } = {}) {
      if (inFlight) throw new Error("An OfficeCLI update is already running");
      inFlight = true;
      const timeout = AbortSignal.timeout(180_000);
      const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
      try {
        return await scoped(abort, async (directory, options) => {
          const bundledSha256 = await binaryDigest(bundled);
          const current = await checkCurrent(await selected(), options);
          if (current.available && expectedVersion !== undefined && current.latestVersion !== expectedVersion) {
            throw new Error("OfficeCLI release changed after checking for updates");
          }
          if (!current.available) return { ...current, updated: false };
          const installation = path.join(directory, "bin");
          await mkdir(installation, { mode: 0o700 });
          const candidate = path.join(installation, name);
          if (platform === "win32" || current.version.includes("-")) {
            await downloadRelease({ directory, version: current.latestVersion, platform, arch, fetch, signal: abort,
              binary: candidate, extract: platform === "win32" ? extractWindows : extractMac });
          } else {
            await copyFile(current.binary, candidate);
            await chmod(candidate, 0o700);
            await upgrade(candidate, options);
          }
          const sha256 = await binaryDigest(candidate);
          const identity = readVersion(await runCommand(candidate, ["--version"], options));
          if (identity.version !== current.latestVersion || !newer(identity.version, current.version) ||
              identity.commit === "unknown") throw new Error("OfficeCLI candidate identity does not match the update");
          requireCompatibility(await probe(candidate, options), identity);
          if (sha256 !== await binaryDigest(candidate)) throw new Error("OfficeCLI executable changed during validation");
          abort.throwIfAborted();
          const destination = path.join(root, sha256);
          try { await rename(installation, destination); }
          catch (error) {
            if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code) ||
                !(await lstat(destination)).isDirectory() || await binaryDigest(path.join(destination, name)) !== sha256) throw error;
          }
          const record = { format: 1, platform, arch, bundledSha256, sha256, ...identity };
          const next = path.join(directory, `${randomUUID()}.json`);
          await writeFile(next, JSON.stringify(record), { flag: "wx", mode: 0o600 });
          abort.throwIfAborted();
          await rename(next, pointer);
          return { source: "managed", binary: path.join(destination, name), sha256, ...identity, updated: true };
        });
      } finally { inFlight = false; }
    },
  };
}

export function attachOfficeCliUpdateChannel(child, updater, previous = Promise.resolve()) {
  let snapshot;
  let active;
  let closed = false;
  let mutationEpoch = 0;

  function project(info, phase) {
    return { supported: true, phase, version: info.version, commit: info.commit, source: info.source,
      ...(info.available && { latestVersion: info.latestVersion }) };
  }

  async function request(action, version, refresh = false) {
    if (action === "status") {
      if (refresh === true && !active) {
        const epochBefore = mutationEpoch;
        const info = await updater.status();
        // If `check` or `apply` started or completed while `updater.status()` was in flight,
        // never let the stale refresh overwrite the newer update snapshot (R74 P2-1).
        if (mutationEpoch !== epochBefore || active) {
          return snapshot;
        }
        const keepChecked =
          snapshot &&
          snapshot.source === info.source &&
          snapshot.version === info.version &&
          snapshot.commit === info.commit;
        const fresh = keepChecked
          ? {
              ...snapshot,
              ...project(info, snapshot.phase),
              ...(snapshot.latestVersion && { latestVersion: snapshot.latestVersion }),
            }
          : project(info, "idle");
        snapshot = fresh;
        return fresh;
      }
      if (!snapshot) {
        const epochBefore = mutationEpoch;
        const initial = project(await updater.status(), "idle");
        if (mutationEpoch === epochBefore && !active) {
          snapshot ??= initial;
        }
      }
      return snapshot;
    }
    if (action === "cancel") {
      active?.controller.abort();
      return active ? await active.done : snapshot ?? project(await updater.status(), "idle");
    }
    if (closed || active) throw new Error("OfficeCLI update unavailable");
    if (action === "apply" && (snapshot?.phase !== "available" || version !== snapshot.latestVersion)) {
      throw new Error("Check for an OfficeCLI update first");
    }
    mutationEpoch += 1;
    const controller = new AbortController();
    const initial = snapshot;
    snapshot = { ...initial, supported: true, phase: action === "apply" ? "applying" : "checking" };
    const done = (async () => {
      try {
        const info = action === "apply"
          ? await updater.apply({ signal: controller.signal, expectedVersion: version })
          : await updater.check({ signal: controller.signal });
        snapshot = project(info, info.updated ? "updated" : info.available ? "available" : "current");
      } catch {
        snapshot = { ...initial, supported: true, phase: controller.signal.aborted ? "cancelled" : "failed" };
      } finally {
        mutationEpoch += 1;
        active = undefined;
      }
      return snapshot;
    })();
    active = { controller, done };
    return await done;
  }

  async function receive(message) {
    if (message?.type !== "host:officecli-update" || typeof message.id !== "string" ||
        !["status", "check", "apply", "cancel"].includes(message.action)) return;
    let response;
    try {
      await previous;
      if (closed || !child.connected) return;
      response = { ok: true, value: await request(message.action, message.version, message.refresh === true) };
    }
    catch { response = { ok: false }; }
    if (child.connected) child.send({ type: "desktop:officecli-update", id: message.id, ...response }, () => {});
  }

  async function close() {
    closed = true;
    child.off("message", receive).off("disconnect", close);
    active?.controller.abort();
    await Promise.all([previous, active?.done]);
  }

  child.on("message", receive).once("disconnect", close);
  return close;
}
