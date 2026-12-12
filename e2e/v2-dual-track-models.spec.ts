import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication } from "playwright";
import { digest, fingerprint, startProviders } from "./fixtures/v2-dual-track-provider.mjs";

const entry = fileURLToPath(new URL("../apps/desktop/main.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/v2-dual-track-provider.mjs", import.meta.url));
const deck = fileURLToPath(new URL("./fixtures/qa26/original.pptx", import.meta.url));
const shellOrigin = "https://workspace.officedex.local";
const generationPrompt = "Create a new PowerPoint presentation about quarterly results without images.";

async function plaintextFiles(directory: string, secrets: Buffer[]): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...await plaintextFiles(file, secrets));
    else if (entry.isFile()) {
      const contents = await readFile(file);
      if (secrets.some(secret => contents.includes(secret))) paths.push(file);
    }
  }
  return paths;
}

async function dismissNotice(page: Page) {
  const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
  if (await notice.isVisible()) await notice.click();
}

async function openChat(page: Page, id: string) {
  await expect(page.locator("#dx-sidebar")).toBeVisible();
  await dismissNotice(page);
  await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click({ timeout: 12_000 });
  await expect(page.locator(".dx-chat-composer-wrap textarea")).toBeVisible();
}

function assistantReply(page: Page, text: string) {
  return page.locator(".dx-message:not(.dx-user)").filter({ hasText: text });
}

test("Electron keeps one conversation across Hosted and native BYOK model routes", async () => {
  const { OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST } = process.env;
  for (const [name, value] of Object.entries({ OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST })) {
    expect(path.isAbsolute(value ?? ""), `Set ${name} to an absolute local artifact path`).toBe(true);
  }
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-dual-track-")));
  const userData = path.join(root, "data");
  const cliHome = path.join(root, "cli");
  const cliConfig = path.join(cliHome, process.platform === "darwin" ? "Library/Application Support" : ".config", "officecli");
  const officeCliFixture = path.join(root, "officecli-fixture.mjs");
  const invocationLog = path.join(cliHome, "officecli-invocations.jsonl");
  const keys = { openai: randomUUID(), anthropic: randomUUID(), deepseek: randomUUID(), hosted: randomUUID() };
  let app: ElectronApplication | undefined;
  let providerServer: Awaited<ReturnType<typeof startProviders>> | undefined;
  try {
    const providers = providerServer = await startProviders();
    await Promise.all([
      mkdir(userData),
      mkdir(cliConfig, { recursive: true, mode: 0o700 }),
      copyFile(fixture, officeCliFixture),
    ]);
    await Promise.all([
      chmod(officeCliFixture, 0o700),
      copyFile(deck, path.join(cliHome, "fixture.pptx")),
      writeFile(path.join(cliConfig, "license-state.json"), JSON.stringify({ fingerprint_hash: fingerprint }), { mode: 0o600 }),
    ]);

    async function launch() {
      app = await _electron.launch({
        executablePath: OFFICEDEX_ELECTRON_BINARY,
        args: [entry, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
        env: {
          PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`, LANG: "en_US.UTF-8",
          OFFICEDEX_KIT_BINARY: OFFICEDEX_KIT_BINARY!, OFFICEDEX_EDITOR_DIST: OFFICEDEX_EDITOR_DIST!,
          OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICEDEX_DEV_OFFICECLI_HOME: cliHome,
          OFFICEDEX_DEV_OFFICECLI_BINARY: officeCliFixture, OFFICEDEX_DEV_HOST_ENTRY: fixture,
          OFFICEDEX_DUAL_TRACK_FIXTURE_ORIGIN: providers.origin,
        },
      });
      await app.context().route("**/*", route => {
        const url = new URL(route.request().url());
        return url.origin === shellOrigin || url.origin === "https://offline.shimo-office.local" ||
          (url.protocol === "http:" && url.hostname === "127.0.0.1") ? route.continue() : route.abort();
      });
      const page = await app.firstWindow();
      await page.waitForURL(`${shellOrigin}/`);
      const { origin, token } = await page.evaluate(() => window.documents.connection());
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      async function host(method: string, resource: string, body?: object) {
        const response = await fetch(origin + resource, {
          method, redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
          body: body && JSON.stringify(body),
        });
        expect(response.ok, `${method} ${resource} returned HTTP ${response.status}`).toBe(true);
        return response.status === 204 ? undefined : response.json();
      }
      return { page, origin, host };
    }

    let desktop = await launch();
    let id: string;
    const turnURL = () => `${desktop.origin}/v1/sessions/${id}/turns`;
    const modelPicker = () => desktop.page.locator(
      `${id ? ".dx-chat-composer-wrap" : ".dx-home-composer"} [data-act="model-picker"]`,
    );
    async function journal() {
      const journalPath = path.join(userData, "v2", "sessions", id, "session.v1.jsonl");
      return (await readFile(journalPath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    }
    async function send(prompt: string, reply: string, outcome = "completed") {
      const previous = (await journal()).filter(event => event.type === "turn.end").length;
      const { page } = desktop;
      const composer = page.locator(".dx-chat-composer-wrap");
      await composer.locator("textarea").fill(prompt);
      const [posted] = await Promise.all([
        page.waitForResponse(response => response.url() === turnURL() && response.request().method() === "POST",
          { timeout: 12_000 }),
        composer.getByTitle("Send message", { exact: true }).click({ timeout: 12_000 }),
      ]);
      expect(posted.status()).toBe(202);
      const ended = async () => (await journal()).filter(event => event.type === "turn.end").slice(previous);
      await expect.poll(async () => (await ended()).length, { timeout: 15_000 }).toBe(1);
      const [result] = await ended();
      expect(result.payload.outcome, result.payload.error).toBe(outcome);
      const visibleReply = outcome === "completed" ? assistantReply(page, reply) : page.getByText(reply);
      await expect(visibleReply.first()).toBeVisible({ timeout: 12_000 });
    }
    async function configure(type: "openai" | "anthropic" | "deepseek", protocol: string, name: string, apiKey?: string) {
      const profile = { type, protocol, name, model: `${type}-fixture`, baseUrl: `${providers.origin}/${type}/v1`, apiKey };
      const result = await desktop.host("PUT", "/v1/models", profile);
      expect(result).toMatchObject({ id: "custom", name });
      expect(Object.hasOwn(result, "apiKey")).toBe(false);
      await desktop.page.reload();
      if (id) await openChat(desktop.page, id);
      else await dismissNotice(desktop.page);
      await expect(modelPicker()).toHaveText(name);
    }
    async function selectHosted() {
      await dismissNotice(desktop.page);
      await modelPicker().click();
      await desktop.page.getByRole("menuitemradio", { name: "OfficeDex · OfficeDex", exact: true }).click();
      await expect(modelPicker()).toHaveText("Auto · OfficeDex");
    }
    const requests = (route: string) => providers.requests.filter(item => item.path === route);
    const hostedChat = "/hosted/api/llm/v1/responses";
    const limitCheck = "/hosted/api/license/check";

    await test.step("The Home composer starts a BYOK chat without an active document", async () => {
      await configure("openai", "chat", "Local OpenAI Chat", keys.openai);
      const { origin, page } = desktop;
      const home = page.locator(".dx-home-composer");
      await expect(home).toBeVisible();
      await expect(page.locator("iframe")).toHaveCount(0);
      expect(await desktop.host("GET", "/v1/sessions")).toEqual([]);
      await home.locator("textarea").fill("OpenAI Chat route fixture one.");
      const [response] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "POST" &&
          response.url().startsWith(`${origin}/v1/sessions/`) && response.url().endsWith("/turns"), { timeout: 12_000 }),
        home.getByTitle("Send message", { exact: true }).click({ timeout: 12_000 }),
      ]);
      expect(response.status()).toBe(202);
      id = new URL(response.url()).pathname.split("/")[3];
      expect(id).toBeTruthy();
      expect(response.request().postDataJSON()).not.toHaveProperty("generation");
      await expect(assistantReply(page, "OpenAI Chat reply.")).toBeVisible({ timeout: 12_000 });
      await expect.poll(async () => (await journal()).findLast(event => event.type === "turn.end")?.payload.outcome)
        .toBe("completed");
      // The first turn can also request a short, nonstreaming title.
      const chat = requests("/openai/v1/chat/completions").find(item => item.body?.stream === true);
      expect(chat).toMatchObject({ bearer: digest(keys.openai), body: { model: "openai-fixture", stream: true,
        messages: expect.arrayContaining([{ role: "user", content: "OpenAI Chat route fixture one." }]) } });
    });

    await test.step("Switch to Hosted anonymous within the same conversation", async () => {
      await selectHosted();
      await send("Hosted route fixture two.", "Hosted anonymous reply.");
      expect(requests(hostedChat)).toHaveLength(1);
      expect(requests(hostedChat)[0]).toMatchObject({ bearer: undefined, fingerprint, body: { model: "hosted/text", stream: true } });
      expect(requests(hostedChat)[0].body.input).toEqual(expect.arrayContaining([{ role: "assistant", content: "OpenAI Chat reply." }]));
      expect(requests(limitCheck)[0]).toMatchObject({ bearer: undefined, body: { fingerprint_hash: fingerprint } });
      expect(requests("/hosted/api/cli/session")).toHaveLength(0);
    });

    await test.step("OpenAI Responses keeps the Hosted and Chat turns in context", async () => {
      await configure("openai", "responses", "Local OpenAI Responses");
      await expect(assistantReply(desktop.page, "Hosted anonymous reply.")).toBeVisible({ timeout: 12_000 });
      await send("OpenAI Responses route fixture three.", "OpenAI Responses reply.");
      const [responses] = requests("/openai/v1/responses");
      expect(responses).toMatchObject({ bearer: digest(keys.openai), body: { model: "openai-fixture", stream: true } });
      expect(JSON.stringify(responses.body.input)).toContain("OpenAI Chat reply.");
      expect(JSON.stringify(responses.body.input)).toContain("Hosted anonymous reply.");
    });

    await test.step("Desktop restart restores the BYOK credential and sends it to OfficeCLI generation", async () => {
      await app!.close();
      app = undefined;
      desktop = await launch();
      await openChat(desktop.page, id);
      await expect(modelPicker()).toHaveText("Local OpenAI Responses");
      await expect(assistantReply(desktop.page, "OpenAI Responses reply.")).toBeVisible({ timeout: 12_000 });
      await send(generationPrompt, "Created dual-track-result.pptx.");
      const log = (await readFile(invocationLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(log).toEqual([{
        mode: "custom", provider: "openai", url: `${providers.origin}/openai/v1`, model: "openai-fixture",
        credential: digest(keys.openai), hostedCredential: false,
      }]);
      expect(await desktop.host("GET", "/v1/files")).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "dual-track-result.pptx", artifactTaskId: expect.any(String) }),
      ]));
    });

    await test.step("Anthropic and DeepSeek native chat with visible Anthropic generation guidance", async () => {
      await configure("anthropic", "anthropic", "Local Anthropic", keys.anthropic);
      await send("Anthropic route fixture four.", "Anthropic native reply.");
      expect(requests("/anthropic/v1/messages")[0]).toMatchObject({
        apiKey: digest(keys.anthropic), bearer: undefined, anthropicVersion: "2023-06-01",
        body: { model: "anthropic-fixture", stream: true },
      });
      await send(generationPrompt, "OfficeCLI generation requires Hosted or an OpenAI-compatible provider.", "failed");
      expect((await readFile(invocationLog, "utf8")).trim().split("\n")).toHaveLength(1);
      await configure("deepseek", "deepseek", "Local DeepSeek", keys.deepseek);
      await send("DeepSeek route fixture five.", "DeepSeek native reply.");
      expect(requests("/deepseek/v1/chat/completions")[0]).toMatchObject({
        bearer: digest(keys.deepseek), body: { model: "deepseek-fixture", stream: true },
      });
    });

    await test.step("Switch to Hosted in the composer and show exhausted credits for the synthetic account", async () => {
      await writeFile(path.join(cliConfig, "config.json"), JSON.stringify({ license: { session_token: keys.hosted } }), { mode: 0o600 });
      await selectHosted();
      await send("Hosted account route fixture six.", "Hosted account reply.");
      expect(requests("/hosted/api/cli/session")[0].bearer).toBe(digest(keys.hosted));
      expect(requests(hostedChat).at(-1)).toMatchObject({ bearer: digest(keys.hosted), fingerprint });
      providers.exhaustHosted();
      await send("Hosted exhaustion fixture seven.", "Hosted credits are exhausted.", "failed");
      expect(requests(hostedChat)).toHaveLength(2);
      expect(requests(limitCheck)).toHaveLength(3);
      expect(await desktop.host("GET", "/v1/sessions")).toMatchObject([{ id }]);
    });

    await app!.close();
    app = undefined;
    expect((await readFile(path.join(userData, "v2", "provider-credentials.v1"))).length).toBeGreaterThan(0);
    expect(await plaintextFiles(userData, Object.values(keys).map(key => Buffer.from(key)))).toEqual([]);
  } finally {
    try { await app?.close(); }
    finally {
      try { await providerServer?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});
