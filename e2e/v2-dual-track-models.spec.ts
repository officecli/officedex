import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication } from "playwright";
import { digest, fingerprint, startProviders } from "./fixtures/v2-dual-track-provider.mjs";
import { chooseWorkspaceValue, previewWorkspaceTheme } from "./support/workspace-choice";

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

async function openChat(page: Page, id: string, withDeck: boolean) {
  await expect(page.locator("#dx-sidebar")).toBeVisible();
  await dismissNotice(page);
  await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click({ timeout: 12_000 });
  // Restoring the generated deck switches the chat to a split view and remounts its composer.
  if (withDeck) {
    const editor = page.frameLocator('iframe[title="dual-track-result.pptx"]');
    await expect(editor.locator("html")).toHaveAttribute("data-ready", "presentation", { timeout: 15_000 });
  }
  await expect(page.locator(".dx-chat-composer-wrap [data-draft]")).toBeVisible();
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
        args: [entry, ...(process.platform === "darwin" ? [] : ["--lang=en-US"]), "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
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
        return url.origin === shellOrigin || url.origin === "https://editor.officedex.local" ||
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
    let withDeck = false;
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
      await composer.locator("[data-draft]").fill(prompt);
      const sendButton = composer.locator('[data-act="send"]');
      await expect(sendButton).toBeEnabled({ timeout: 5000 });
      const [posted] = await Promise.all([
        page.waitForResponse(response => response.url() === turnURL() && response.request().method() === "POST",
          { timeout: 12_000 }),
        sendButton.click({ timeout: 5000 }),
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
      if (id) await openChat(desktop.page, id, withDeck);
      else await dismissNotice(desktop.page);
      if (id) {
        await modelPicker().click();
        await desktop.page.getByRole("menuitemradio", { name: new RegExp(profile.model) }).click({ timeout: 5000 });
      }
      await expect(modelPicker()).toHaveText(profile.model, { timeout: 5000 });
    }
    async function selectHosted() {
      await dismissNotice(desktop.page);
      await modelPicker().click();
      await desktop.page.getByRole("menuitemradio", { name: "OfficeDex", exact: true }).click({ timeout: 5000 });
      await expect(modelPicker()).toHaveText("OfficeDex", { timeout: 5000 });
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
      await home.locator("[data-draft]").fill("OpenAI Chat route fixture one.");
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
      await openChat(desktop.page, id, withDeck);
      await expect(modelPicker()).toHaveText("openai-fixture");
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
      withDeck = true;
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

    await test.step("Providers, discovery, search and default selection stay independent of the current chat", async () => {
      const { page } = desktop;
      await page.route("**/v1/auth/whoami", route => route.fulfill({ json: { mode: "account", userId: "fixture" } }));
      await modelPicker().click();
      await page.getByRole("menuitem", { name: "Manage providers" }).click({ timeout: 5000 });
      await page.locator('[data-act="add-model"]').click({ timeout: 5000 });
      const form = page.locator(".dx-provider-form");
      const protocol = form.getByRole("combobox", { name: "Protocol" });
      await expect(protocol).toHaveText("OpenAI Chat Completions", { timeout: 5000 });
      const rect = await protocol.boundingBox();
      const arrow = await form.locator(".dx-setting-select > .dx-icon").boundingBox();
      expect(arrow!.x + arrow!.width).toBeLessThanOrEqual(rect!.x + rect!.width - 6);
      await protocol.click();
      await expect(page.getByRole("listbox").getByRole("option")).toHaveText([
        "OpenAI Chat Completions", "OpenAI Responses", "Anthropic Messages",
      ], { timeout: 5000 });
      await page.locator("#dx-modal").screenshot({ path: test.info().outputPath("protocols.png"), scale: "css" });
      await page.getByRole("option", { name: "Anthropic Messages" }).click({ timeout: 5000 });
      await form.locator('[name="providerName"]').fill("Studio API", { timeout: 5000 });
      await form.locator('[name="endpoint"]').fill(`${providers.origin}/openai/v1`);
      await form.locator('[name="key"]').fill(keys.openai);
      await form.locator('[name="key"]').blur();
      await expect(form.getByText("0 selected")).toBeVisible({ timeout: 5000 });
      expect(requests("/openai/v1/models").at(-1)?.apiKey).toBe(digest(keys.openai));
      await chooseWorkspaceValue(protocol, "responses");
      await expect.poll(() => requests("/openai/v1/models").at(-1)?.bearer).toBe(digest(keys.openai));
      await form.getByRole("checkbox", { name: /Select all/ }).check({ timeout: 5000 });
      await expect(form.getByText("10 selected")).toBeVisible();
      await page.locator("#dx-modal").screenshot({ path: test.info().outputPath("add-provider.png") });
      await form.getByRole("button", { name: "Save" }).click();
      const row = page.locator(".dx-provider-row").filter({ hasText: "Studio API" });
      await expect(row.getByRole("status")).toHaveText("Connected", { timeout: 5000 });
      await test.step("A forced check bypasses cached success, reports 401 and recovers on retry", async () => {
        const count = requests("/openai/v1/models").length;
        const check = async () => {
          await row.locator('[data-act="provider-menu"]').click();
          await page.getByRole("menuitem", { name: "Test connection" }).click();
        };
        providers.rejectDiscoveryOnce("/openai/v1/models");
        await check();
        await expect(row.getByRole("status")).toHaveText("Failed", { timeout: 5000 });
        await expect(row.getByRole("status")).toHaveAttribute("data-tooltip", /HTTP 401/);
        await check();
        await expect(row.getByRole("status")).toHaveText("Connected", { timeout: 5000 });
        expect(requests("/openai/v1/models")).toHaveLength(count + 2);
      });
      await page.locator(".dx-settings-content").screenshot({ path: test.info().outputPath("provider-list.png"), scale: "css" });
      await page.locator('[data-act="default-model"]').click();
      await page.locator(".dx-model-options input").fill("model-7");
      await page.getByRole("menuitemradio", { name: /model-7/ }).click();
      await expect.poll(async () => (await desktop.host("GET", "/v1/settings")).llmProvider?.model).toBe("model-7");
      expect((await desktop.host("GET", `/v1/sessions/${id}/projection`)).modelId).toBe("official");
      await openChat(page, id, withDeck);
      await expect(modelPicker()).toHaveText("OfficeDex");
      await modelPicker().click();
      await page.locator(".dx-model-options input").fill("Studio");
      await page.locator(".dx-model-pop").screenshot({ path: test.info().outputPath("chat-models.png") });
      await page.getByRole("menuitemradio", { name: /model-6/ }).click();
      await send("Use Studio instead.", "OpenAI Responses reply.");
      expect(requests("/openai/v1/responses").at(-1)).toMatchObject({
        bearer: digest(keys.openai), apiKey: undefined, body: { model: "model-6", stream: true },
      });
      await modelPicker().click();
      await page.locator('[data-act="manage-providers"]').click({ timeout: 5000 });
      await row.locator('[data-act="provider-menu"]').click();
      await page.getByRole("menuitem", { name: "Edit provider" }).click();
      await expect(protocol).toHaveText("OpenAI Responses");
      await chooseWorkspaceValue(protocol, "chat");
      await form.getByRole("checkbox", { name: "model-6" }).uncheck();
      await form.locator('[data-act="manual-model"]').click();
      await form.getByRole("textbox", { name: "Model ID" }).fill("manual-model");
      await form.locator('[data-act="insert-model"]').click();
      await form.getByRole("button", { name: "Save" }).click();
      await expect(form).toHaveCount(0, { timeout: 5000 });
      await openChat(page, id, withDeck);
      await expect(modelPicker()).toHaveText("Model unavailable", { timeout: 5000 });
      await page.locator(".dx-chat-composer-wrap [data-draft]").fill("Not sent");
      await expect(page.locator('.dx-chat-composer-wrap [data-act="send"]')).toBeDisabled();
      await modelPicker().click();
      await page.locator(".dx-model-options input").fill("manual-model");
      await page.getByRole("menuitemradio", { name: /manual-model/ }).click();
      await expect(modelPicker()).toHaveText("manual-model", { timeout: 5000 });
      await send("Verify the updated protocol.", "OpenAI Chat reply.");
      expect(requests("/openai/v1/chat/completions").at(-1)).toMatchObject({
        bearer: digest(keys.openai), apiKey: undefined, body: { model: "manual-model", stream: true },
      });
      await modelPicker().click();
      await page.locator('[data-act="manage-providers"]').click({ timeout: 5000 });
      await test.step("Switch the same provider to Anthropic Messages without re-entering the saved key", async () => {
        await row.locator('[data-act="provider-menu"]').click();
        await page.getByRole("menuitem", { name: "Edit provider" }).click();
        await expect(protocol).toHaveText("OpenAI Chat Completions");
        await expect(form.locator('[name="key"]')).toHaveValue("");
        await chooseWorkspaceValue(protocol, "anthropic");
        await expect(form.getByRole("checkbox", { name: "manual-model" })).toBeChecked();
        await form.getByRole("button", { name: "Save" }).click();
        await expect(form).toHaveCount(0, { timeout: 5000 });
        await expect.poll(() => requests("/openai/v1/models").at(-1)).toMatchObject({
          apiKey: digest(keys.openai), bearer: undefined, anthropicVersion: "2023-06-01",
        });
        await expect(row.getByRole("status")).toHaveText("Connected");
      });
      const nav = page.locator(".dx-settings-nav");
      await nav.getByText("General", { exact: true }).click({ timeout: 5000 });
      await previewWorkspaceTheme(page, "dark");
      await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "zh");
      await nav.getByText("模型", { exact: true }).click({ timeout: 5000 });
      await expect(row.getByRole("status")).toHaveText("已连接", { timeout: 5000 });
      await expect(page.locator("#shell")).toHaveAttribute("data-theme", "dark");
      await page.locator(".dx-settings-content").screenshot({ path: test.info().outputPath("provider-dark.png"), scale: "css" });
    });

    await test.step("Restart restores the UI-selected Messages protocol, default and per-chat model", async () => {
      await app!.close();
      app = undefined;
      desktop = await launch();
      const { page, host } = desktop;
      const settings = await host("GET", "/v1/settings");
      expect(settings.llmProvider).toMatchObject({ type: "anthropic", model: "model-7" });
      await expect(page.locator(".dx-home-composer [data-act=model-picker]")).toHaveText("model-7", { timeout: 5000 });
      await openChat(page, id, withDeck);
      await expect(modelPicker()).toHaveText("manual-model", { timeout: 5000 });
      await expect(page.locator("#dx-conversation").getByText("Verify the updated protocol.", { exact: true })).toBeVisible();
      await send("Continue the same conversation after restart.", "Studio Messages reply.");
      const messages = requests("/openai/v1/messages");
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        apiKey: digest(keys.openai), bearer: undefined, anthropicVersion: "2023-06-01",
        body: { model: "manual-model", stream: true },
      });
      expect(JSON.stringify(messages[0].body.messages)).toContain("Verify the updated protocol.");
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
