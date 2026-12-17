import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { buildOfficeCliEnv } from "../src/officecli-env.mjs";

const options = {
  electronBinary: "/bundle/MacOS/OfficeDex", resourcesDir: "/bundle/Resources", cliHome: "/tmp/test-cli",
  provider: { mode: "hosted", sessionToken: "session-fixture" },
  parentEnv: { PATH: "/usr/bin", HOME: "/other-profile", HTTP_PROXY: "host", https_proxy: "host", aLL_pRoXy: "host",
    NO_PROXY: "*", no_proxy: "*", OFFICE_CLI_LLM_API_KEY: "unrelated", NODE_OPTIONS: "--inspect" },
};

test("hosted children inherit only their own profile, credentials, and skill runtime", () => {
  const env = buildOfficeCliEnv({ ...options, login: true });
  const child = JSON.parse(execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(process.env))"], { env }));
  assert.equal(child.HOME, options.cliHome);
  assert.equal(child.XDG_CONFIG_HOME, "/tmp/test-cli/.config");
  assert.equal(child.OFFICE_CLI_RUNTIME_MODE, "hosted");
  assert.equal(child.OFFICE_CLI_SESSION_TOKEN, "session-fixture");
  assert.equal(child.OFFICECLI_LOGIN_CLIENT, "officedex");
  assert.equal(child.OFFICECLI_NO_BROWSER, "1");
  assert.equal(child.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(child.OFFICECLI_MOP_SKILL_NODE, options.electronBinary);
  assert.equal(child.OFFICECLI_MOP_PRESENTATION_ROOT, "/bundle/Resources/presentation");
  assert.equal(child.OFFICECLI_JSSDK_DESIGN_SKILL_DIR, "/bundle/Resources/skills/aippt-jssdk-design");
  assert.equal(child.OFFICECLI_PPTX_EXPAND_TOTAL_SECONDS, "600");
  assert.deepEqual(Object.keys(child).filter(key => /proxy|LLM_API_KEY|NODE_OPTIONS/i.test(key)), []);
});

test("BYOK fields and all six proxy variables use explicit project settings", () => {
  const proxyUrl = "socks5://localhost:8900";
  const provider = { mode: "byok", protocol: "chat", provider: "openai", baseUrl: "https://example.test/v1/",
    model: "fixture-model", apiKey: "fixture-only" };
  const env = buildOfficeCliEnv({ ...options, provider, proxyUrl });
  assert.equal(env.OFFICE_CLI_RUNTIME_MODE, "custom");
  assert.equal(env.OFFICE_CLI_LLM_PROVIDER, "openai");
  assert.equal(env.OFFICE_CLI_LLM_BASE_URL, "https://example.test/v1");
  assert.equal(env.OFFICE_CLI_LLM_API_KEY, provider.apiKey);
  assert.equal(env.OFFICE_CLI_LLM_MODEL, provider.model);
  assert.equal(env.OFFICE_CLI_SESSION_TOKEN, undefined);
  assert.equal(env.NO_PROXY, undefined);
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    assert.equal(env[key], proxyUrl);
  }
  assert.throws(() => buildOfficeCliEnv({ ...options, proxyUrl: "file:///tmp/proxy" }), /proxy/);
  assert.throws(() => buildOfficeCliEnv({ ...options, provider: { ...provider, protocol: "anthropic" } }), /Select Hosted/);
  assert.throws(() => buildOfficeCliEnv({ ...options, provider: { ...provider, provider: "azure" } }), /Select Hosted/);
});

test("custom and DeepSeek OpenAI-compatible providers normalize OFFICE_CLI_LLM_PROVIDER to openai", () => {
  for (const [provider, protocol] of [["custom", "chat"], ["custom", "responses"], ["deepseek", "deepseek"]]) {
    const env = buildOfficeCliEnv({
      ...options,
      provider: { mode: "byok", provider, protocol, baseUrl: "https://example.test/v1", model: "fixture-model", apiKey: "fixture-only" },
    });
    assert.equal(env.OFFICE_CLI_RUNTIME_MODE, "custom");
    assert.equal(env.OFFICE_CLI_LLM_PROVIDER, "openai");
  }
});

test("saved socks5h proxy keeps its scheme and escaped credentials", () => {
  const proxyUrl = "socks5h://fixture%40user:fixture%3Apass@proxy.example.test:1080";
  const env = buildOfficeCliEnv({ ...options, proxyUrl });
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([key]) => /proxy/i.test(key))), {
    HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl,
    ALL_PROXY: proxyUrl, all_proxy: proxyUrl,
  });
});
