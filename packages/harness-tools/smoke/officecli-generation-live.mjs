import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { strFromU8, unzipSync } from "fflate";
import { _electron } from "playwright";
import { buildOfficeCliEnv } from "../src/officecli-env.mjs";
import { createOfficecliGeneration } from "../src/officecli-generation.mjs";

const shell = "https://workspace.officedex.local";
const editor = "https://offline.shimo-office.local";
const entry = fileURLToPath(new URL("../../../apps/desktop/main.mjs", import.meta.url));
const sourceResources = fileURLToPath(new URL("../../../", import.meta.url));
const {
  OFFICEDEX_P208_LIVE, OFFICEDEX_P208_BYOK_ENV, OFFICEDEX_P208_MODEL, OFFICEDEX_P208_PRESENTATION,
  OFFICEDEX_P208_TYPE, OFFICEDEX_P208_ENTRY = "runner",
  OFFICEDEX_DEV_OFFICECLI_BINARY, OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY,
} = process.env;

function artifactPath(value, name) {
  assert.ok(isAbsolute(value ?? ""), `Set ${name} to an absolute local path`);
  return value;
}

async function providerFromTestProfile() {
  const path = artifactPath(OFFICEDEX_P208_BYOK_ENV, "OFFICEDEX_P208_BYOK_ENV");
  const info = await lstat(path);
  assert.ok(info.isFile() && !(info.mode & 0o077), "The designated test profile must be a private regular file");
  const config = parseEnv(await readFile(path, "utf8"));
  const { OFFICEDEX_TEST_OPENAI_BASE_URL: baseUrl, OFFICEDEX_TEST_OPENAI_API_KEY: apiKey } = config;
  assert.ok(baseUrl && apiKey, "The designated test profile requires a BYOK endpoint and key");
  const endpoint = new URL(baseUrl);
  assert.ok(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash, "Expected an HTTPS BYOK endpoint without embedded credentials");
  let model = OFFICEDEX_P208_MODEL || config.OFFICEDEX_TEST_OPENAI_MODEL;
  if (!model) {
    const url = endpoint.href.replace(/\/+$/, "") + "/models";
    const response = await fetch(url, { headers: { authorization: `Bearer ${apiKey}` },
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000) });
    assert.ok(response.ok, `Designated provider model list returned ${response.status}`);
    const { data } = await response.json();
    const ids = Array.isArray(data) ? data.map(item => item?.id).filter(id => typeof id === "string") : [];
    model = ["gpt-5.4", "gpt-5.2", "gpt-5", "gpt-4.1", "gpt-4o"].find(id => ids.includes(id)) ??
      ids.find(id => /^gpt-[\w.-]+$/i.test(id) && !/audio|image|mini|nano|realtime|transcribe/i.test(id));
    assert.ok(model, "Set OFFICEDEX_P208_MODEL to a text model supported by the designated BYOK endpoint");
  }
  return { mode: "byok", protocol: "chat", provider: "openai", baseUrl, apiKey, model };
}

function expectedXml(bytes, type) {
  const parts = unzipSync(bytes);
  if (type === "docx") return strFromU8(parts["word/document.xml"]);
  const slides = Object.entries(parts).filter(([name]) => /^ppt\/slides\/slide[1-9]\d*\.xml$/.test(name));
  assert.ok(slides.length > 0, "PPTX has no slides");
  return slides.map(([, bytes]) => strFromU8(bytes)).join("\n");
}

async function withDesktop(root, files, extraEnv, use) {
  const userData = join(root, "electron");
  await mkdir(userData, { mode: 0o700 });
  const app = await _electron.launch({
    executablePath: OFFICEDEX_ELECTRON_BINARY,
    args: [entry, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", ...files.map(file => file.filePath)],
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", OFFICEDEX_DEV_USER_DATA_DIR: userData,
      OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY, ...extraEnv },
    timeout: 30_000,
  });
  try {
    await app.context().route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === shell || url.origin === editor ||
          (url.protocol === "http:" && url.hostname === "127.0.0.1")) return route.continue();
      return route.abort();
    });
    const page = await app.firstWindow();
    await page.waitForURL(`${shell}/`, { timeout: 15_000 });
    const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
    if (await notice.isVisible()) await notice.click({ timeout: 5_000 });
    await use({ page, userData, version: await app.evaluate(() => process.versions.electron) });
  } finally { await app.close(); }
}

async function openInDesktop(root, files) {
  await withDesktop(root, files, {}, async ({ page, version }) => {
    const missing = [];
    for (const { documentType, filePath, bytes } of files) {
      const suite = documentType === "pptx" ? "presentation" : "document";
      try {
        await page.locator('button[data-act="local"]').click({ timeout: 15_000 });
        await page.locator('[data-act="open-local"]').filter({ hasText: basename(filePath) }).first().click({ timeout: 15_000 });
        await page.frameLocator(`iframe[title="${basename(filePath)}"]`).locator(`html[data-ready="${suite}"]`)
          .waitFor({ state: "attached", timeout: 30_000 });
        assert.ok(bytes.equals(await readFile(filePath)), "Opening the generated file changed the artifact");
        console.log(JSON.stringify({ documentType, kit: suite, electron: version, opened: true, artifactUnchanged: true }));
      } catch {
        missing.push(documentType);
        console.error(JSON.stringify({ documentType, kit: suite, opened: false }));
      }
    }
    assert.equal(missing.length, 0, "The normal Electron entry did not open every generated document");
  });
}

async function containsKey(path, key) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory() && await containsKey(child, key)) return true;
    if (entry.isFile() && (await readFile(child)).includes(key)) return true;
  }
  return false;
}

async function generateInHost(root, provider, cliHome, cases) {
  const presentation = await realpath(OFFICEDEX_P208_PRESENTATION);
  let checkpoint = "desktop";
  try {
    // OfficeCLI also looks for bundled presentation assets above its task directory.
    await symlink(presentation, join(root, "presentation"), "junction");
    await withDesktop(root, [], {
      OFFICEDEX_DEV_OFFICECLI_HOME: cliHome,
      OFFICEDEX_DEV_OFFICECLI_BINARY,
      OFFICEDEX_DEV_PRESENTATION_ROOT: presentation,
      OFFICECLI_MOP_PRESENTATION_ROOT: presentation,
    }, async ({ page, userData, version }) => {
      const { origin, token } = await page.evaluate(() => window.documents.connection());
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      async function request(method, path, expected, body) {
        const response = await fetch(origin + path, { method,
          headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
          body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(12_000) });
        if (response.status !== expected) {
          const route = path.startsWith("/v1/sessions/") ? "session" : path;
          console.error(JSON.stringify({ route, method, status: response.status, expected }));
          throw new Error("Unexpected normal Host response");
        }
        return expected === 204 ? undefined : response.json();
      }
      checkpoint = "provider";
      const model = await request("PUT", "/v1/models", 200, {
        type: provider.provider, protocol: provider.protocol, baseUrl: provider.baseUrl,
        model: provider.model, apiKey: provider.apiKey,
      });
      assert.equal(model.id, "custom");
      assert.ok(!JSON.stringify(model).includes(provider.apiKey), "The provider route exposed the key");
      await request("PUT", "/v1/models/selection", 204, { id: "custom" });
      checkpoint = "create project";
      const folder = await request("POST", "/v1/folders", 201, { name: "P208 smoke" });
      assert.match(folder.id, /^[\w-]+$/);

      const history = new Map();
      const published = new Map();
      page.on("websocket", socket => {
        if (socket.url() !== `${origin.replace("http:", "ws:")}/v1/stream`) return;
        socket.on("framereceived", ({ payload }) => {
          try {
            const frame = JSON.parse(payload.toString());
            if (frame.type === "artifact.changed" && frame.source === "officecli") {
              published.set(frame.fileId, frame.sha256);
            } else if (frame.sessionId && ["session.event", "pptx.vibe_ops"].includes(frame.type)) {
              const events = history.get(frame.sessionId) ?? [];
              if (frame.type === "session.event") events.push({ type: frame.event.type, payload: frame.event.payload });
              else events.push({ type: frame.type, slideIndex: frame.slideIndex, phase: frame.phase,
                taskId: frame.taskId, at: performance.now() });
              history.set(frame.sessionId, events);
            }
          } catch {}
        });
      });

      for (const { type, name, marker, prompt } of cases) {
        const start = performance.now();
        checkpoint = "create session";
        const created = await request("POST", "/v1/sessions", 201, { title: name, folderId: folder.id, documentType: type });
        assert.match(created.id, /^[\w-]+$/);
        const path = `/v1/sessions/${created.id}`;
        checkpoint = "open session";
        await page.reload();
        const chat = page.locator(`[data-act="open-chat"][data-id="${created.id}"]`);
        const project = page.locator(`[data-project="${folder.id}"]`);
        await project.waitFor({ timeout: 15_000 });
        if (!await chat.isVisible()) {
          await project.locator('[data-act="toggle-project"]').first().click({ timeout: 10_000 });
        }
        await chat.click({ timeout: 10_000 });
        checkpoint = "subscribe to session";
        const subscriptionDeadline = performance.now() + 10_000;
        while (!(history.get(created.id) ?? []).some(event => event.type === "session.created")) {
          assert.ok(performance.now() < subscriptionDeadline, "The Shell did not subscribe to the live session");
          await delay(100);
        }

        checkpoint = "submit from composer";
        await page.locator("textarea:visible").fill(prompt);
        const [response] = await Promise.all([
          page.waitForResponse(r => r.url() === `${origin}${path}/turns` && r.request().method() === "POST",
            { timeout: 15_000 }),
          page.getByTitle("Send message").click({ timeout: 10_000 }),
        ]);
        assert.equal(response.status(), 202);
        assert.equal(response.request().postDataJSON().generation?.documentType, type);
        checkpoint = "generation outcome";
        let task;
        let previewRendered = false;
        do {
          if (type === "pptx" && !previewRendered) {
            previewRendered = await page.locator("img.shell-streamed-slide").evaluateAll(images =>
              images.some(image => image.complete && image.naturalWidth > 0));
          }
          task = await request("GET", path + "/projection", 200);
          if (task?.status === "done" && (history.get(created.id) ?? []).some(event => event.type === "turn.end")) break;
          assert.ok(performance.now() - start < 360_000, "The normal Host smoke timed out");
          await delay(300);
        } while (true);
        const events = history.get(created.id) ?? [];
        const completed = events.findIndex(event => event.type === "turn.end");
        if (task?.outcome !== "completed") {
          const text = events.find(event => event.type === "turn.end")?.payload?.error ?? "";
          const reason = knownFailures.find(([pattern]) => pattern.test(text))?.[1] ?? "host_generation";
          console.error(JSON.stringify({ documentType: type, outcome: task?.outcome, reason }));
          throw new Error("Normal Host generation failed");
        }
        checkpoint = "artifact registration and preview";
        const change = events.find(event => event.type === "artifact.changed");
        assert.ok(change?.payload?.fileId, "Missing journaled artifact event");
        const slides = events.slice(0, completed).filter(event => event.type === "pptx.vibe_ops" &&
          event.taskId === task.id && event.phase === "ready");
        if (type === "pptx") {
          console.log(JSON.stringify({ entry: "host", slidesBeforeCompletion: slides.length, previewRendered,
            firstSlideMs: slides.length ? Math.round(slides[0].at - start) : undefined,
            completeMs: Math.round(performance.now() - start) }));
          assert.ok(slides.length > 0 && slides[0].slideIndex === 0 && previewRendered,
            "Expected ready SVG slide frames rendered before completion");
        }
        const files = await request("GET", "/v1/files", 200);
        const artifact = files.find(file => file.id === change.payload.fileId);
        assert.ok(artifact && artifact.artifactTaskId === task.id);
        const filePath = await realpath(artifact.path);
        const location = relative(userData, filePath);
        assert.ok(location && location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location));
        const bytes = await readFile(filePath);
        assert.ok(expectedXml(bytes, type).includes(marker), "Generated OOXML is missing the synthetic marker");
        assert.equal(createHash("sha256").update(bytes).digest("hex"), published.get(artifact.id));

        checkpoint = "Kit import";
        const suite = type === "pptx" ? "presentation" : "document";
        const frame = page.frameLocator(`iframe[title="${artifact.name}"]`).locator(`html[data-ready="${suite}"]`);
        await frame.waitFor({ state: "attached", timeout: 30_000 });
        assert.ok(bytes.equals(await readFile(filePath)), "Opening the generated file changed the artifact");
        console.log(JSON.stringify({ entry: "host", documentType: type, kit: suite, electron: version,
          outcome: task.outcome, bytes: bytes.length, slides: slides.length, previewRendered, artifactOpened: true }));
      }
    });
  } catch (error) {
    console.error(JSON.stringify({ checkpoint, error: error?.name }));
    throw error;
  } finally {
    assert.ok(!await containsKey(root, Buffer.from(provider.apiKey)), "Found a plaintext API key in the disposable profile");
  }
}

const knownFailures = [
  [/generated OOXML is missing/i, "missing_marker"],
  [/ready SVG slide frames/i, "missing_precompletion_slides"],
  [/requires|needs a configured generation provider|not configured/i, "provider_configuration"],
  [/credits|license|unauthorized|credential|rejected/i, "authorization"],
  [/model list returned (\d{3})/, "provider_model_listing"],
  [/did not return|invalid artifact|artifact is missing/i, "artifact"],
  [/timed out|TimeoutError/i, "timeout"],
  [/lacks svg-design/i, "svg_capability"],
  [/OfficeCLI generation failed/i, "generation"],
];

async function run() {
  for (const [name, value] of Object.entries({ OFFICEDEX_DEV_OFFICECLI_BINARY, OFFICEDEX_ELECTRON_BINARY,
    OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY, OFFICEDEX_P208_PRESENTATION })) artifactPath(value, name);
  const root = await realpath(await mkdtemp(join(tmpdir(), "officedex-v2-dev-p208-")));
  let stage = "test profile";
  try {
    assert.ok(!OFFICEDEX_P208_TYPE || ["pptx", "docx"].includes(OFFICEDEX_P208_TYPE), "Invalid smoke artifact type");
    assert.ok(["runner", "host"].includes(OFFICEDEX_P208_ENTRY), "Invalid smoke entry");
    const provider = await providerFromTestProfile();
    const cliHome = join(root, "officecli");
    await mkdir(cliHome, { mode: 0o700 });
    const env = buildOfficeCliEnv({ provider, electronBinary: OFFICEDEX_ELECTRON_BINARY,
      resourcesDir: sourceResources, cliHome });
    env.OFFICECLI_MOP_PRESENTATION_ROOT = await realpath(OFFICEDEX_P208_PRESENTATION);
    const runner = createOfficecliGeneration({ binary: OFFICEDEX_DEV_OFFICECLI_BINARY, env, timeoutMs: 360_000 });

    const cases = [
      { type: "pptx", name: "p208-deck.pptx", marker: "Orchard Project", generate: runner.generatePptx,
        options: { enableImages: false, enableWebSearch: false },
        prompt: "Create a new PowerPoint presentation without images. Make exactly two editable slides titled Orchard Project. Slide one must display the literal words Orchard Project. Slide two must show three fictional milestones for planting a community orchard. Use shapes and editable text only. Do not use the web or attachments." },
      { type: "docx", name: "p208-draft.docx", marker: "Orchard Project", generate: runner.generateDocument,
        options: { documentType: "docx" },
        prompt: "Create a short editable Word draft titled Orchard Project. Put the literal words Orchard Project on their own line, followed by one paragraph about the schedule for planting a fictional community orchard. Do not use the web, images, or attachments." },
    ].filter(test => !OFFICEDEX_P208_TYPE || test.type === OFFICEDEX_P208_TYPE);

    if (OFFICEDEX_P208_ENTRY === "host") {
      stage = "normal Electron generation";
      await generateInHost(root, provider, cliHome, cases);
      return;
    }

    const files = [];
    for (const { type, name, marker, generate, options, prompt } of cases) {
      stage = type;
      const outputDir = join(root, type);
      await mkdir(outputDir, { mode: 0o700 });
      const slides = [];
      const started = performance.now();
      try {
        const result = await generate({ prompt, outputDir, outputFileName: name, ...options }, {
          ...(type === "pptx" && { onSlide(frame) { slides.push({ ...frame, at: performance.now() }); } }),
        });
        const finished = performance.now();
        assert.equal(result.documentType, type);
        const bytes = await readFile(result.filePath);
        assert.ok(expectedXml(bytes, type).includes(marker), "Generated OOXML is missing the synthetic marker");
        files.push({ ...result, bytes });
        if (type === "pptx") {
          assert.ok(slides.length > 0 && slides.every(({ at, taskId, svg, phase }, index) =>
            at < finished && slides[index].slideIndex === index && taskId === result.taskId &&
            phase === "ready" && /<svg(?:\s|>)/i.test(svg)), "Expected ready SVG slide frames before the PPTX completed");
        }
        console.log(JSON.stringify({ documentType: type, generated: true, bytes: bytes.length, slides: slides.length,
          firstSlideMs: slides.length ? Math.round(slides[0].at - started) : undefined,
          completeMs: Math.round(finished - started) }));
      } catch (error) {
        const reason = knownFailures.find(([pattern]) => pattern.test(String(error?.message)))?.[1] ?? "assertion_or_runtime";
        console.error(JSON.stringify({ stage, reason, slides: slides.length, elapsedMs: Math.round(performance.now() - started) }));
        process.exitCode = 1;
      }
    }
    stage = "normal Electron entry";
    if (files.length) await openInDesktop(root, files);
    assert.ok(!await containsKey(root, Buffer.from(provider.apiKey)), "Found a plaintext API key in the disposable profile");
    if (!files.length) process.exitCode = 1;
  } catch (error) {
    const reason = knownFailures.find(([pattern]) => pattern.test(String(error?.message)))?.[1] ?? "assertion_or_runtime";
    console.error(JSON.stringify({ stage, reason }));
    process.exitCode = 1;
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (OFFICEDEX_P208_LIVE !== "1") {
  console.log("Set OFFICEDEX_P208_LIVE=1 to run the live OfficeCLI smoke.");
} else {
  await run();
}
