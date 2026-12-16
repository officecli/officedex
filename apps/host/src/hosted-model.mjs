import { createHash, randomUUID } from "node:crypto";
import { constants, accessSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { officeCliRunner } from "../../../packages/harness-llm/src/hosted-runtime.mjs";
import { HostedAdapter, HostedError } from "../../../packages/harness-llm/src/hosted.ts";

async function readJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function token(value) {
  if (value == null || value === "") return;
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value.trim())) {
    throw new HostedError("credential_unavailable");
  }
  return value.trim();
}

export async function readHostOfficeCliProvider(configPath) {
  const config = await readJson(configPath);
  const license = config?.license;
  if ((config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) ||
      (license !== undefined && (!license || typeof license !== "object" || Array.isArray(license)))) {
    throw new HostedError("credential_unavailable");
  }
  const licenseApiKey = token(license?.api_key);
  return { mode: "hosted", licenseApiKey, sessionToken: licenseApiKey ? undefined : token(license?.session_token) };
}

function diagnosticCause(error) {
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
}

async function platformData(fetch, baseUrl, endpoint, bearer, body, signal, report) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(20_000);
  const options = {
    method: body ? "POST" : "GET",
    headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }),
      ...(bearer && { Authorization: `Bearer ${bearer}` }) },
    body: body && JSON.stringify(body), redirect: "error", credentials: "omit",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
  // Both callers only query status. Keep both attempts within the original deadline.
  for (let attempt = 0; ; attempt++) {
    let response;
    const started = performance.now();
    const logAttempt = (event, fields = {}) => report(event, {
      endpoint, attempt: attempt + 1, elapsedMs: Math.round(performance.now() - started), status: response?.status, ...fields,
    });
    try {
      response = await fetch(`${baseUrl}${endpoint}`, options);
      if (response.ok) {
        const data = (await response.json())?.data;
        if (attempt > 0) logAttempt("retry_response");
        return data;
      }
    } catch (error) {
      logAttempt("attempt_error", { cause: diagnosticCause(error), timedOut: timeout.aborted,
        invalidJson: error instanceof SyntaxError });
      if (signal?.aborted) throw new HostedError("aborted");
      if (timeout.aborted) throw new HostedError("upstream_timeout");
      if (error instanceof SyntaxError) throw new HostedError("invalid_response");
      if (attempt === 0) continue;
      throw new HostedError("network_error");
    }
    await response.body?.cancel().catch(() => {});
    const { status } = response;
    logAttempt("http_error");
    if (attempt === 0 && [502, 503, 504].includes(status)) continue;
    if (status === 401 || status === 403) throw new HostedError("unauthorized", status);
    if (status === 429) throw new HostedError("rate_limited", status);
    if (status === 504) throw new HostedError("upstream_timeout", status);
    if (status >= 500) throw new HostedError("upstream_unavailable", status);
    throw new HostedError("invalid_request", status);
  }
}

function hostedModel({ binary, configPath, licenseStatePath, baseUrl, cliEnv, fetch, log }) {
  const launch = officeCliRunner(binary, { ...cliEnv, OFFICE_CLI_CONFIG: configPath, OFFICE_CLI_LICENSE_BASE_URL: baseUrl });
  let initializingFingerprint;

  async function fingerprint(signal, report) {
    let state = await readJson(licenseStatePath);
    if (!state) {
      // The released CLI writes this JSON file even when auth status prints prose.
      initializingFingerprint ??= launch(["auth", "status"]).finally(() => { initializingFingerprint = undefined; });
      const status = await initializingFingerprint;
      signal?.throwIfAborted();
      if (status.code !== 0) {
        report("cli_status_failed", { exitCode: status.code });
        throw new HostedError("credential_unavailable");
      }
      state = await readJson(licenseStatePath);
    }
    if (typeof state?.fingerprint_hash !== "string" || !/^[a-f\d]{64}$/.test(state.fingerprint_hash)) {
      report(state ? "invalid_fingerprint" : "missing_license_state");
      throw new HostedError("credential_unavailable");
    }
    return state.fingerprint_hash;
  }

  async function adapter(request, signedInOnly = false) {
    let credentials;
    let stage = "config";
    let mode;
    const trace = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?::\d+)?$/i.test(request.requestId)
      ? request.requestId : randomUUID();
    const report = (event, fields = {}) => log({ event, trace, stage, mode, ...fields });
    try {
      request.signal?.throwIfAborted();
      const { licenseApiKey: apiKey, sessionToken: session } = await readHostOfficeCliProvider(configPath);
      mode = apiKey ? "api_key" : session ? "logged_in" : "anonymous";
      if (signedInOnly && mode === "anonymous") return;
      let userId;
      if (session) {
        stage = "session";
        const identity = await platformData(fetch, baseUrl, "/api/cli/session", session, undefined, request.signal, report);
        if (identity?.authenticated !== true || !Number.isSafeInteger(identity.user_id) || identity.user_id <= 0) {
          throw new HostedError("unauthorized");
        }
        userId = identity.user_id;
      }

      stage = "fingerprint";
      const fingerprintHash = await fingerprint(request.signal, report);
      const bearer = apiKey || session;
      stage = "quota";
      const quota = await platformData(fetch, baseUrl, "/api/license/check", bearer, {
        fingerprint_hash: fingerprintHash, runtime_mode: "hosted", action: "status",
        request_nonce: randomUUID(), ...(apiKey && { api_key: apiKey }),
      }, request.signal, report);
      // The status endpoint may fall back to an anonymous scope if a session expires mid-check.
      if (userId !== undefined && quota?.commit_token?.user_id !== userId) {
        report("quota_identity_mismatch");
        throw new HostedError("credential_unavailable");
      }
      if (quota?.allowed === false && quota.reason_code === "hosted_credit_exhausted") {
        throw new HostedError("insufficient_credits", 402);
      }
      if (quota?.allowed !== true || quota.access_mode !== "hosted") {
        const reason = quota?.reason_code;
        report("quota_rejected", { allowed: typeof quota?.allowed === "boolean" ? quota.allowed : undefined,
          reason: ["hosted_not_enabled", "invalid_api_key", "disabled_api_key", "expired_api_key",
            "invalid_runtime_mode", "paid_quota_exhausted"].includes(reason) ? reason : "unknown" });
        throw new HostedError("credential_unavailable");
      }
      credentials = bearer ? { mode: apiKey ? "api_key" : "logged_in", token: bearer, fingerprintHash } :
        { mode: "anonymous", fingerprintHash };
    } catch (error) {
      report("failed", { code: error instanceof HostedError ? error.code : "credential_unavailable",
        cause: error instanceof SyntaxError ? "INVALID_JSON" : diagnosticCause(error) });
      if (request.signal?.aborted) throw new HostedError("aborted");
      if (error instanceof HostedError) throw error;
      throw new HostedError("credential_unavailable");
    }
    return new HostedAdapter({ fetch, baseUrl, credentials: () => credentials });
  }
  return {
    async check(request) { await adapter(request); },
    async complete(request) { return (await adapter(request)).complete(request); },
    async search(request) { return (await adapter(request, true))?.search(request); },
  };
}

const engineHashes = new Map();

function engineDigest(binary) {
  const entry = lstatSync(binary, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size < 1n || entry.size > 160n * 1024n * 1024n) throw new Error();
  const identity = `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`;
  const cached = engineHashes.get(binary);
  if (cached?.identity === identity) return cached.sha256;
  const sha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
  if (engineHashes.size >= 8) engineHashes.delete(engineHashes.keys().next().value);
  engineHashes.set(binary, { identity, sha256 });
  return sha256;
}

function managedOfficeCli(userData, bundled, platform, arch) {
  if (!path.isAbsolute(userData ?? "")) return bundled;
  try {
    const root = path.join(realpathSync(userData), "v2", "officecli");
    if (realpathSync(root) !== root) return bundled;
    const pointer = path.join(root, "current.json");
    const info = lstatSync(pointer);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return bundled;
    const record = JSON.parse(readFileSync(pointer, "utf8"));
    if (record.format !== 1 || record.platform !== platform || record.arch !== arch ||
        !/^[a-f\d]{64}$/.test(record.sha256) || engineDigest(bundled) !== record.bundledSha256) return bundled;
    const directory = path.join(root, record.sha256);
    if (!lstatSync(directory).isDirectory()) return bundled;
    const binary = path.join(directory, path.basename(bundled));
    accessSync(binary, constants.X_OK);
    if (engineDigest(binary) === record.sha256) return binary;
  } catch { /* A damaged user-data runtime must not prevent launching the bundled engine. */ }
  return bundled;
}

export function resolveHostOfficeCli(env, { platform = process.platform, arch = process.arch, execPath = process.execPath } = {}) {
  const windows = platform === "win32";
  const bundle = path.resolve(path.dirname(execPath), windows ? "resources" : "../Resources");
  const packaged = (platform === "darwin" &&
    path.basename(path.dirname(bundle)).toLowerCase() === "contents" &&
    path.basename(path.dirname(path.dirname(bundle))).toLowerCase() === "officedex.app") ||
    (windows && path.basename(execPath).toLowerCase() === "officedex.exe");
  const isolatedHome = packaged ? undefined : env.OFFICEDEX_DEV_OFFICECLI_HOME;
  const devBinary = packaged ? undefined : env.OFFICEDEX_DEV_OFFICECLI_BINARY;
  if ((isolatedHome && !path.isAbsolute(isolatedHome)) ||
      (devBinary && (!path.isAbsolute(devBinary) || !isolatedHome))) {
    throw new Error("A development OfficeCLI binary requires absolute binary and isolated home paths.");
  }
  const name = windows ? "officecli.exe" : "officecli";
  const binary = packaged ? managedOfficeCli(env.OFFICEDEX_PACKAGED_OFFICECLI_USER_DATA,
    path.join(bundle, "officecli", name), platform, arch) : devBinary ||
    fileURLToPath(new URL(`../../../build/officecli/${name}`, import.meta.url));
  try {
    accessSync(binary, constants.X_OK);
    if (!statSync(binary).isFile()) throw new Error();
  } catch {
    throw new Error("OfficeCLI is not installed with this build.");
  }
  const home = isolatedHome || homedir();
  const configRoot = platform === "darwin"
    ? path.join(home, "Library", "Application Support")
    : windows && !isolatedHome ? env.APPDATA || path.join(home, "AppData", "Roaming") : path.join(home, ".config");
  const dev = isolatedHome && env.OFFICE_CLI_PROFILE?.trim().toLowerCase() === "dev";
  const configPath = dev ? path.join(home, ".config", "officecli-dev", "config.json") :
    path.join(configRoot, "officecli", "config.json");
  return {
    bundle, packaged, isolatedHome, binary, configPath,
    licenseStatePath: path.join(configRoot, "officecli", "license-state.json"),
    baseUrl: dev ? "https://officecli.shimodev.com" : "https://platform.officecli.io",
    cliEnv: { OFFICECLI_SKIP_SKILL_PREFLIGHT: "1", OFFICECLI_SKIP_PUBLISH_SETUP: "1", OFFICECLI_SKIP_UPDATE_CHECK: "1",
      OFFICE_CLI_RUNTIME_MODE: "hosted",
      ...(isolatedHome && { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }) },
  };
}

export function createHostedServices(env = process.env, fetch = globalThis.fetch,
  log = record => console.warn("[officedex:hosted]", JSON.stringify({ at: new Date().toISOString(), ...record }))) {
  let runtime;
  let identity;
  function current() {
    const location = resolveHostOfficeCli(env);
    const nextIdentity = JSON.stringify([location.binary, location.configPath, location.licenseStatePath, location.baseUrl]);
    if (nextIdentity !== identity) {
      runtime = hostedModel({ ...location, fetch, log });
      identity = nextIdentity;
    }
    return runtime;
  }
  return {
    check: request => current().check(request),
    complete: request => current().complete(request),
    search: request => current().search(request),
  };
}

export function createHostModel(...options) {
  return createHostedServices(...options).complete;
}
