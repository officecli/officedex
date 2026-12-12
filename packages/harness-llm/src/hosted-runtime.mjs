import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createHostedAccount } from "./hosted-account.ts";
import { HostedAdapter } from "./hosted.ts";

export function officeCliRunner(binary, env) {
  if (!isAbsolute(binary)) throw new Error("Expected an absolute OfficeCLI executable path");
  const inherited = Object.fromEntries(["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
    "TMPDIR", "TMP", "TEMP", "LANG", "SSL_CERT_FILE", "SSL_CERT_DIR"].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  return (args, options = {}) => new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error("OfficeCLI cancelled"));
    const child = spawn(binary, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...inherited, ...env, ...options.env } });
    let stdout = "", stderr = "", bytes = 0, failure, killTimer;
    const stop = reason => {
      if (failure) return;
      failure = reason;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    };
    const cancel = () => stop(new Error("OfficeCLI cancelled"));
    const timer = setTimeout(() => stop(new Error("OfficeCLI timed out")), args[0] === "login" ? 15 * 60_000 : 45_000);
    options.signal?.addEventListener("abort", cancel, { once: true });
    for (const [pipe, isOutput] of [[child.stdout, true], [child.stderr, false]]) {
      pipe.setEncoding("utf8");
      pipe.on("data", text => {
        bytes += Buffer.byteLength(text);
        if (bytes > 1024 * 1024) return stop(new Error("OfficeCLI output limit reached"));
        if (isOutput) {
          stdout += text;
          try { options.onStdout?.(text); } catch { stop(new Error("OfficeCLI output handler failed")); }
        } else stderr += text;
      });
    }
    child.once("error", () => { failure ??= new Error("OfficeCLI could not start"); });
    child.once("close", code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", cancel);
      if (failure) reject(failure);
      else resolve({ code, stdout, stderr });
    });
  });
}

export function createHostedRuntime({ binary, configPath, licenseStatePath, env, fetch = globalThis.fetch }) {
  if (![configPath, licenseStatePath].every(isAbsolute)) throw new Error("Expected OfficeCLI account paths");
  const launch = officeCliRunner(binary, { ...env, OFFICE_CLI_CONFIG: configPath });
  async function profile() {
    let config = {};
    try { config = JSON.parse(await readFile(configPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const defaultUrl = env?.OFFICE_CLI_PROFILE?.trim().toLowerCase() === "dev"
      ? env.OFFICECLI_DEV_PLATFORM_BASE_URL || "https://officecli.shimodev.com"
      : "https://platform.officecli.io";
    const baseUrl = (env?.OFFICE_CLI_LICENSE_BASE_URL || config.license?.base_url || defaultUrl).replace(/\/$/, "");
    if (!["https://platform.officecli.io", "https://officecli.shimodev.com"].includes(baseUrl)) {
      throw new Error("Unsupported OfficeCLI Hosted platform");
    }
    return { config, baseUrl };
  }
  const account = createHostedAccount(async (args, options) => {
    const { baseUrl } = await profile();
    options?.onPlatformOrigin?.(baseUrl);
    return launch(args, { ...options, env: { ...options?.env, OFFICE_CLI_LICENSE_BASE_URL: baseUrl } });
  });
  return {
    account,
    async complete(request) {
      const { baseUrl } = await profile();
      const provider = new HostedAdapter({ fetch, baseUrl, async credentials() {
        await account.cachedStatus();
        const current = await profile();
        if (current.baseUrl !== baseUrl) throw new Error("Hosted platform changed during the request");
        const { fingerprint_hash: fingerprintHash } = JSON.parse(await readFile(licenseStatePath, "utf8"));
        const license = current.config.license;
        const apiKey = env?.OFFICE_CLI_LICENSE_API_KEY || license?.api_key;
        const session = env?.OFFICE_CLI_SESSION_TOKEN || license?.session_token;
        if (apiKey) return { mode: "api_key", token: apiKey, fingerprintHash };
        if (session) return { mode: "logged_in", token: session, fingerprintHash };
        return { mode: "anonymous", fingerprintHash };
      } });
      try { return await provider.complete(request); }
      finally { account.invalidate(); }
    },
  };
}
