import { isAbsolute, join } from "node:path";

const inherited = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
  "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const openAiCompatibleProviders = new Set(["openai", "custom", "deepseek"]);

function absolute(value, label) {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw new Error(`Expected an absolute ${label} path`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function checkedUrl(value, protocols, label) {
  let url;
  try { url = new URL(text(value, label)); } catch { throw new Error(`Invalid ${label}`); }
  if (!url.hostname || !protocols.includes(url.protocol) || url.hash || url.search) throw new Error(`Invalid ${label}`);
  return url;
}

function modelEnv(provider) {
  if (provider?.mode === "hosted") {
    return {
      OFFICE_CLI_RUNTIME_MODE: "hosted",
      ...(provider.sessionToken && { OFFICE_CLI_SESSION_TOKEN: text(provider.sessionToken, "session token") }),
      ...(provider.licenseApiKey && { OFFICE_CLI_LICENSE_API_KEY: text(provider.licenseApiKey, "license key") }),
    };
  }
  if (provider?.mode !== "byok") throw new Error("Select a generation provider");
  if (provider.protocol === "anthropic") {
    throw new Error("Select Hosted or an OpenAI-compatible provider for OfficeCLI generation. Your Anthropic model remains available for chat and editing.");
  }
  if (!["chat", "responses", "deepseek"].includes(provider.protocol)) throw new Error("Unsupported OfficeCLI provider protocol");
  const providerName = text(provider.provider, "provider name").trim().toLowerCase();
  if (!openAiCompatibleProviders.has(providerName)) {
    throw new Error("Select Hosted or an OpenAI-compatible provider for OfficeCLI generation.");
  }
  const base = checkedUrl(provider.baseUrl, ["http:", "https:"], "provider endpoint");
  if (base.username || base.password) throw new Error("Invalid provider endpoint");
  return {
    OFFICE_CLI_RUNTIME_MODE: "custom",
    // OfficeCLI's external LLM factory only accepts "openai" for OpenAI-compatible endpoints.
    OFFICE_CLI_LLM_PROVIDER: "openai",
    OFFICE_CLI_LLM_BASE_URL: base.href.replace(/\/$/, ""),
    OFFICE_CLI_LLM_API_KEY: text(provider.apiKey, "provider key"),
    OFFICE_CLI_LLM_MODEL: text(provider.model, "model name"),
  };
}

export function buildOfficeCliEnv({ provider, electronBinary, resourcesDir, cliHome, proxyUrl, parentEnv = process.env, login }) {
  const env = Object.fromEntries(inherited.filter(name => typeof parentEnv[name] === "string").map(name => [name, parentEnv[name]]));
  if (cliHome !== undefined) {
    env.HOME = absolute(cliHome, "OfficeCLI home");
    env.XDG_CONFIG_HOME = join(cliHome, ".config");
  }
  if (proxyUrl) {
    const proxy = checkedUrl(proxyUrl, ["http:", "https:", "socks5:", "socks5h:"], "proxy URL");
    if (!["", "/"].includes(proxy.pathname)) throw new Error("Invalid proxy URL");
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[name] = env[name.toLowerCase()] = proxyUrl;
    }
  }
  const skills = join(absolute(resourcesDir, "resource directory"), "skills");
  return Object.assign(env, modelEnv(provider), {
    OFFICECLI_SKIP_SKILL_PREFLIGHT: "1", OFFICECLI_SKIP_PUBLISH_SETUP: "1", OFFICECLI_SKIP_UPDATE_CHECK: "1",
    ELECTRON_RUN_AS_NODE: "1", OFFICECLI_MOP_SKILL_NODE: absolute(electronBinary, "Electron"),
    OFFICECLI_MOP_PRESENTATION_ROOT: join(resourcesDir, "presentation"),
    OFFICECLI_MOP_SKILL_DIR: skills, OFFICECLI_JSSDK_DESIGN_SKILL_DIR: join(skills, "aippt-jssdk-design"),
    OFFICECLI_PPTX_EXPAND_ATTEMPT_SECONDS: "120", OFFICECLI_PPTX_EXPAND_REPAIR_SECONDS: "120",
    OFFICECLI_PPTX_EXPAND_TOTAL_SECONDS: "600",
    ...(login && { OFFICECLI_NO_BROWSER: "1", OFFICECLI_LOGIN_CLIENT: "officedex" }),
  });
}
