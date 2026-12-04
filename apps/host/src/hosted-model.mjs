import { randomUUID } from "node:crypto";
import { constants, accessSync, statSync } from "node:fs";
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

async function platformData(fetch, baseUrl, endpoint, bearer, body, signal) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(20_000);
  let response;
  try {
    response = await fetch(`${baseUrl}${endpoint}`, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }) },
      body: body && JSON.stringify(body), redirect: "error", credentials: "omit",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) return (await response.json())?.data;
  } catch {
    if (signal?.aborted) throw new HostedError("aborted");
    throw new HostedError("credential_unavailable");
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 429) throw new HostedError("rate_limited", 429);
  throw new HostedError("credential_unavailable", response.status);
}

function hostedModel({ binary, configPath, licenseStatePath, baseUrl, cliEnv, fetch }) {
  const launch = officeCliRunner(binary, { ...cliEnv, OFFICE_CLI_CONFIG: configPath, OFFICE_CLI_LICENSE_BASE_URL: baseUrl });
  let initializingFingerprint;

  async function fingerprint(signal) {
    let state = await readJson(licenseStatePath);
    if (!state) {
      // The released CLI writes this JSON file even when auth status prints prose.
      initializingFingerprint ??= launch(["auth", "status"]).finally(() => { initializingFingerprint = undefined; });
      const status = await initializingFingerprint;
      signal?.throwIfAborted();
      if (status.code !== 0) throw new HostedError("credential_unavailable");
      state = await readJson(licenseStatePath);
    }
    if (typeof state?.fingerprint_hash !== "string" || !/^[a-f\d]{64}$/.test(state.fingerprint_hash)) {
      throw new HostedError("credential_unavailable");
    }
    return state.fingerprint_hash;
  }

  return async request => {
    let credentials;
    try {
      request.signal?.throwIfAborted();
      const config = await readJson(configPath);
      const license = config?.license;
      if ((config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) ||
          (license !== undefined && (!license || typeof license !== "object" || Array.isArray(license)))) {
        throw new HostedError("credential_unavailable");
      }
      const apiKey = token(license?.api_key);
      const session = apiKey ? undefined : token(license?.session_token);
      let userId;
      if (session) {
        const identity = await platformData(fetch, baseUrl, "/api/cli/session", session, undefined, request.signal);
        if (identity?.authenticated !== true || !Number.isSafeInteger(identity.user_id) || identity.user_id <= 0) {
          throw new HostedError("unauthorized");
        }
        userId = identity.user_id;
      }

      const fingerprintHash = await fingerprint(request.signal);
      const bearer = apiKey || session;
      const quota = await platformData(fetch, baseUrl, "/api/license/check", bearer, {
        fingerprint_hash: fingerprintHash, runtime_mode: "hosted", action: "status",
        request_nonce: randomUUID(), ...(apiKey && { api_key: apiKey }),
      }, request.signal);
      // The status endpoint may fall back to an anonymous scope if a session expires mid-check.
      if (userId !== undefined && quota?.commit_token?.user_id !== userId) {
        throw new HostedError("credential_unavailable");
      }
      if (quota?.allowed === false && quota.reason_code === "hosted_credit_exhausted") {
        throw new HostedError("insufficient_credits", 402);
      }
      if (quota?.allowed !== true || quota.access_mode !== "hosted") {
        throw new HostedError("credential_unavailable");
      }
      credentials = bearer ? { mode: apiKey ? "api_key" : "logged_in", token: bearer, fingerprintHash } :
        { mode: "anonymous", fingerprintHash };
    } catch (error) {
      if (request.signal?.aborted) throw new HostedError("aborted");
      if (error instanceof HostedError) throw error;
      throw new HostedError("credential_unavailable");
    }
    return new HostedAdapter({ fetch, baseUrl, credentials: () => credentials }).complete(request);
  };
}

export function createHostModel(env = process.env, fetch = globalThis.fetch) {
  let runtime;
  return async request => {
    if (!runtime) {
      const bundle = path.resolve(path.dirname(process.execPath), "../Resources");
      const packaged = process.platform === "darwin" &&
        path.basename(path.dirname(bundle)).toLowerCase() === "contents" &&
        path.basename(path.dirname(path.dirname(bundle))).toLowerCase() === "officedex.app";
      const isolatedHome = packaged ? undefined : env.OFFICEDEX_DEV_OFFICECLI_HOME;
      const devBinary = packaged ? undefined : env.OFFICEDEX_DEV_OFFICECLI_BINARY;
      if ((isolatedHome && !path.isAbsolute(isolatedHome)) ||
          (devBinary && (!path.isAbsolute(devBinary) || !isolatedHome))) {
        throw new Error("A development OfficeCLI binary requires absolute binary and isolated home paths.");
      }
      const candidates = packaged ? [path.join(bundle, "officecli", "officecli")] : devBinary ? [devBinary] : [
        fileURLToPath(new URL("../../../build/officecli/officecli", import.meta.url)),
      ];
      const binary = candidates.find(candidate => {
        if (!candidate) return false;
        try {
          accessSync(candidate, constants.X_OK);
          return statSync(candidate).isFile();
        }
        catch { return false; }
      });
      if (!binary) throw new Error("Hosted model unavailable. OfficeCLI is not installed with this build.");
      const home = isolatedHome || homedir();
      const configRoot = process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : path.join(home, ".config");
      const dev = isolatedHome && env.OFFICE_CLI_PROFILE?.trim().toLowerCase() === "dev";
      const configPath = dev ? path.join(home, ".config", "officecli-dev", "config.json") :
        path.join(configRoot, "officecli", "config.json");
      runtime = hostedModel({
        binary, configPath, licenseStatePath: path.join(configRoot, "officecli", "license-state.json"),
        baseUrl: dev ? "https://officecli.shimodev.com" : "https://platform.officecli.io", fetch,
        cliEnv: { OFFICECLI_SKIP_SKILL_PREFLIGHT: "1", OFFICECLI_SKIP_PUBLISH_SETUP: "1", OFFICECLI_SKIP_UPDATE_CHECK: "1",
          OFFICE_CLI_RUNTIME_MODE: "hosted",
          ...(isolatedHome && { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }) },
      });
    }
    return runtime(request);
  };
}
