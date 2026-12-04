import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { _electron as electron } from "playwright";
import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";

const shell = "https://workspace.officedex.local";
const editor = "https://editor.officedex.local";
const entry = fileURLToPath(new URL("../main.mjs", import.meta.url));
const sample = fileURLToPath(new URL("../../../e2e/fixtures/qa26/original.docx", import.meta.url));
const beforeText = "The report is ready for review.";
const afterText = "The report is approved for publication.";
const prompt = `Edit the open Word document in place. Call word_replaceExact now with find="${beforeText}" and text="${afterText}". Issuing the tool call opens the app's approval dialog.`;
const wordXml = "word/document.xml";
const cliConfig = "Library/Application Support/officecli/config.json";
const cliState = "Library/Application Support/officecli/license-state.json";
const testPaths = [
  ["GET", "/v1/files"],
  ["GET", "/v1/sessions"],
  ["GET", "/v1/setup"],
  ["GET", "/v1/update/status"],
  ["POST", "/v1/update/check"],
];

const { OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY,
  OFFICEDEX_COMPOSER_HOSTED_CONFIG: verifiedConfig,
  OFFICEDEX_COMPOSER_HOSTED_ACCOUNT: designatedAccount,
  OFFICEDEX_COMPOSER_TEST_SUBMIT: offlineSubmit,
  OFFICEDEX_DEV_OFFICECLI_BINARY: cliBinary } = process.env;
for (const path of [OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY]) {
  assert.ok(isAbsolute(path ?? ""), "Set absolute Electron, Offline Kit, and editor artifact paths");
}

const root = await realpath(await mkdtemp(join(tmpdir(), "officedex-v2-dev-composer-")));
let app;
let step = "isolated profile";
let targetId;
const localRequests = [];
const localSessionDirectory = join(root, "data", "v2", "sessions");

async function journalSummary() {
  const directories = await readdir(localSessionDirectory, { withFileTypes: true }).catch(() => []);
  const summaries = [];
  for (const dir of directories) {
    if (!dir.isDirectory() || !/^[A-Za-z0-9_-]{1,128}$/.test(dir.name)) continue;
    const text = await readFile(join(localSessionDirectory, dir.name, "session.v1.jsonl"), "utf8").catch(() => "");
    const events = text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const outcome = events.findLast(event => event.type === "turn.end")?.payload;
    const input = events.find(event => event.type === "user.message")?.payload;
    const calls = events.filter(event => event.type === "assistant.message").flatMap(event => event.payload.calls ?? []);
    const requested = events.filter(event => event.type === "client_tool.requested");
    const knownError = [
      ["Hosted credentials were rejected", "credentials_rejected"],
      ["Hosted credentials are unavailable", "credentials_unavailable"],
      ["OfficeCLI is not installed", "officecli_missing"],
      ["credits", "credits"],
      ["rate limit", "rate_limited"],
      ["budget", "budget"],
      ["model", "model"],
    ].find(([prefix]) => outcome?.error?.includes(prefix))?.[1];
    summaries.push({
      types: events.map(event => event.type),
      outcome: outcome?.outcome,
      knownError: outcome?.error ? knownError ?? "unclassified" : undefined,
      editStatus: outcome?.edit?.status,
      targeted: Boolean(targetId && input?.mentions?.includes(targetId)),
      toolCalls: calls.map(call => ["word_readSelection", "word_replaceExact", "word_replaceSelection"].includes(call.name)
        ? call.name : "other"),
      reviewRequested: events.some(event => event.type === "gate.requested" && event.payload.kind === "edit_review"),
      reviewApproved: events.some(event => event.type === "gate.resolved" && event.payload.optionId === "approve"),
      toolTargeted: requested.some(event => event.payload.fileId === targetId && event.payload.name === "word.replaceExact"),
    });
  }
  return summaries;
}

try {
  const userData = join(root, "data");
  const cliHome = join(root, "officecli");
  const target = join(root, "composer-smoke.docx");
  const control = join(root, "control.docx");
  const fixture = unzipSync(await readFile(sample));
  const xml = strFromU8(fixture[wordXml]).replace("<w:t></w:t>", `<w:t>${beforeText}</w:t>`);
  assert.equal(xml.split(beforeText).length, 2, "The synthetic Word file must contain exactly one match");
  fixture[wordXml] = strToU8(xml);
  const original = Buffer.from(zipSync(fixture));
  await Promise.all([mkdir(userData), mkdir(cliHome), writeFile(target, original), writeFile(control, original)]);
  const allowHosted = Boolean(verifiedConfig);
  const allowSubmit = allowHosted || offlineSubmit === "1";
  if (allowHosted) {
    step = "designated account configuration";
    assert.ok(isAbsolute(verifiedConfig) && isAbsolute(cliBinary ?? "") && designatedAccount);
    assert.ok((await lstat(verifiedConfig)).isFile());
    const { license } = JSON.parse(await readFile(verifiedConfig, "utf8"));
    assert.ok(typeof license?.session_token === "string" && license.session_token && !license.api_key);
    const sourceState = join(dirname(verifiedConfig), "license-state.json");
    assert.ok((await lstat(sourceState)).isFile());
    const { fingerprint_hash } = JSON.parse(await readFile(sourceState, "utf8"));
    assert.ok(typeof fingerprint_hash === "string" && /^[0-9a-f]{64}$/.test(fingerprint_hash));
    const isolatedConfig = join(cliHome, cliConfig);
    await mkdir(dirname(isolatedConfig), { recursive: true, mode: 0o700 });
    await writeFile(isolatedConfig, JSON.stringify({ license: { session_token: license.session_token } }), { mode: 0o600 });
    await writeFile(join(cliHome, cliState), JSON.stringify({ fingerprint_hash }), { mode: 0o600 });
  }

  step = "Electron startup";
  app = await electron.launch({
    executablePath: OFFICEDEX_ELECTRON_BINARY,
    args: [entry, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", target],
    env: {
      PATH: process.env.PATH, LANG: "en_US.UTF-8",
      OFFICEDEX_DEV_USER_DATA_DIR: userData,
      OFFICEDEX_DEV_OFFICECLI_HOME: cliHome,
      ...(allowSubmit && { OFFICEDEX_DEV_OFFICECLI_BINARY: allowHosted ? cliBinary : join(root, "missing-officecli") }),
      OFFICEDEX_EDITOR_DIST,
      OFFICEDEX_KIT_BINARY,
    },
    timeout: 15_000,
  });
  const localWrites = new Set(["POST /v1/update/check", "POST /v1/files/import-dropped"]);
  await app.context().route("**/*", route => {
    const { protocol, origin, hostname } = new URL(route.request().url());
    if (origin === shell || origin === editor) return route.continue();
    if (protocol === "http:" && hostname === "127.0.0.1") {
      const method = route.request().method();
      const path = new URL(route.request().url()).pathname;
      const hostedTurn = allowSubmit && method === "POST" &&
        /^\/v1\/sessions(?:\/[A-Za-z0-9_-]+\/(?:turns|gates\/[^/]+\/resolve))?$/.test(path);
      const fileOpen = method === "POST" && /^\/v1\/files\/[A-Za-z0-9_-]+\/open$/.test(path);
      const saveReceipt = allowSubmit && method === "PATCH" && /^\/v1\/files\/[A-Za-z0-9_-]+$/.test(path) &&
        Object.keys(route.request().postDataJSON() ?? {}).join() === "failure";
      if (["GET", "OPTIONS"].includes(method) || localWrites.has(`${method} ${path}`) || hostedTurn || fileOpen || saveReceipt) {
        return route.continue();
      }
    }
    return route.abort();
  });
  const page = await app.firstWindow();
  page.on("response", response => {
    const { protocol, hostname, pathname } = new URL(response.url());
    if (protocol !== "http:" || hostname !== "127.0.0.1") return;
    const operation = /^\/v1\/sessions(?:\/[^/]+\/(turns|projection|gates\/[^/]+\/resolve))?$/.exec(pathname);
    if (!operation || localRequests.length >= 30) return;
    localRequests.push([response.request().method(), operation[1]?.startsWith("gates/") ? "resolve" : operation[1] ?? "sessions", response.status()]);
  });
  page.on("requestfailed", request => {
    const { protocol, hostname, pathname } = new URL(request.url());
    if (protocol !== "http:" || hostname !== "127.0.0.1" || localRequests.length >= 30) return;
    const operation = /^\/v1\/(sessions|files|settings|auth)(?:\/|$)/.exec(pathname);
    if (operation) localRequests.push([request.method(), operation[1], "failed"]);
  });
  await page.waitForURL(`${shell}/`);
  await page.locator("#shell-root").waitFor({ state: "attached", timeout: 5_000 });
  const version = await app.evaluate(() => process.versions.electron);
  console.log(`Electron ${version}, normal Desktop entry, isolated userData`);

  step = "Host startup health";
  const health = await page.evaluate(async paths => {
    const { origin, token } = await window.documents.connection();
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d+$/.test(origin)) throw new Error("Expected a loopback Host");
    const entries = await Promise.all(paths.map(async ([method, path]) => {
      const response = await fetch(origin + path, { method, headers: { Authorization: `Bearer ${token}` },
        redirect: "error", signal: AbortSignal.timeout(4_000) });
      return [`${method} ${path}`, response.status];
    }));
    return Object.fromEntries(entries);
  }, testPaths);
  console.log(JSON.stringify(health));
  assert.equal(health["GET /v1/files"], 200);
  assert.equal(health["GET /v1/sessions"], 200);

  if (health["GET /v1/update/status"] !== 200) {
    step = "Shell update gate";
    const blocker = page.locator("#shell-root [role=alert]");
    await blocker.waitFor({ state: "visible", timeout: 5_000 });
    const hasRetry = await blocker.getByRole("button").count() === 1;
    const composerCount = await page.getByLabel("Message Dex about this document").count();
    const renderedEditorCount = await page.locator('iframe[title="composer-smoke.docx"]').count();
    console.log(JSON.stringify({ updateAlertVisible: true, hasRetry, composerCount, renderedEditorCount }));

    step = "local native editor bridge";
    const localOpen = await page.evaluate(async target => {
      const paths = await window.documents.takeOpenFiles();
      if (paths.length !== 1 || paths[0] !== target) throw new Error("Expected the isolated cold-open file");
      const { origin, token } = await window.documents.connection();
      const response = await fetch(`${origin}/v1/files/import-dropped`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: target }),
        redirect: "error",
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) return { importStatus: response.status };
      const { id } = await response.json();
      const opened = await window.documents.editor.open(id, { toolbar: "full" });
      await window.documents.editor.close(opened.sessionId);
      return { importStatus: response.status, editorSuite: opened.suite };
    }, target);
    assert.deepEqual(localOpen, { importStatus: 200, editorSuite: "document" });
    assert.ok((await readFile(target)).equals(original));
    console.log(JSON.stringify({ ...localOpen, sourceUnchanged: true }));

    step = "Shell update gate";
    assert.equal(health["GET /v1/update/status"], 200, "The normal Shell cannot mount until the Host supplies update status");
  }

  step = "Word editor and composer";
  const word = page.frameLocator('iframe[title="composer-smoke.docx"]');
  await word.locator('html[data-ready="document"]').waitFor({ state: "attached", timeout: 15_000 });
  if (allowSubmit) {
    step = "Local navigation";
    await page.locator('button[data-act="local"]').click({ timeout: 5_000 });
    step = "Local document open";
    await page.locator('[data-act="open-local"]').filter({ hasText: "composer-smoke.docx" }).first().click({ timeout: 5_000 });
    await word.locator('html[data-ready="document"]').waitFor({ state: "attached", timeout: 15_000 });
    targetId = await page.evaluate(async () => {
      const { origin, token } = await window.documents.connection();
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d+$/.test(origin)) throw new Error("Expected a loopback Host");
      const response = await fetch(`${origin}/v1/files`, { headers: { Authorization: `Bearer ${token}` },
        redirect: "error", signal: AbortSignal.timeout(4_000) });
      if (!response.ok) throw new Error("Could not read the isolated file library");
      const matches = (await response.json()).filter(file => file.name === "composer-smoke.docx" && file.type === "doc");
      if (matches.length !== 1) throw new Error("Expected one isolated Word target");
      return matches[0].id;
    });
    assert.ok(targetId);
  }
  step = "Word composer input";
  const composer = page.getByLabel("Message Dex about this document");
  if (!await composer.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click({ timeout: 5_000 });
  assert.deepEqual(editPolicy(prompt, "review"), { readOnly: false, copyOnly: false, review: true });
  await composer.fill(prompt, { timeout: 5_000 });
  assert.equal(await page.getByTitle("Send message").isEnabled(), true);
  assert.ok((await readFile(target)).equals(original), "Opening and preparing the edit must leave the target unchanged");
  console.log("Word target ready and composer accepts an in-place edit prompt");

  if (allowSubmit && !allowHosted) {
    step = "offline composer submission";
    await composer.press("Control+Enter", { timeout: 5_000 });
    const deadline = Date.now() + 12_000;
    for (;;) {
      const journals = await journalSummary();
      if (journals.some(summary => summary.knownError === "officecli_missing" && summary.targeted)) {
        console.log(JSON.stringify({ localRequests, journals }));
        break;
      }
      assert.ok(Date.now() < deadline, "The composer did not dispatch an offline session turn");
      await delay(200);
    }
  }

  if (allowHosted) {
    step = "designated account identity";
    const { license } = JSON.parse(await readFile(join(cliHome, cliConfig), "utf8"));
    const identity = await fetch("https://platform.officecli.io/api/cli/session", {
      headers: { Authorization: `Bearer ${license.session_token}` }, redirect: "error", signal: AbortSignal.timeout(12_000),
    });
    const { data } = identity.ok ? await identity.json() : {};
    if (data?.authenticated !== true || data.user_email !== designatedAccount) {
      throw new Error("The designated Hosted account could not be verified");
    }
    console.log("Production Hosted identity matched the designated account");

    step = "Hosted review gate";
    await composer.press("Control+Enter", { timeout: 5_000 });
    const gate = page.locator('.dx-dex-log [data-form="task-input"]')
      .filter({ hasText: "Apply this edit to composer-smoke.docx?" });
    const reviewDeadline = Date.now() + 45_000;
    while (!await gate.isVisible()) {
      const journals = await journalSummary();
      assert.ok(!journals.some(summary => summary.outcome), "The Hosted turn ended before review");
      assert.ok(Date.now() < reviewDeadline, "The Hosted review did not appear");
      await delay(200);
    }
    step = "review content and untouched document";
    const review = await gate.innerText();
    assert.ok(review.includes(beforeText) && review.includes(afterText), "Review must show the exact replacement");
    assert.ok((await readFile(target)).equals(original), "The target changed before the user approved the edit");
    assert.ok((await journalSummary()).some(summary => summary.targeted && summary.reviewRequested &&
      summary.toolCalls.includes("word_replaceExact")), "The journal must identify the target, tool, and review");
    console.log("Review gate targeted the Word document and its bytes were unchanged");

    step = "approval and saved document";
    await gate.getByRole("button", { name: "Apply", exact: true }).click({ timeout: 5_000 });
    await gate.locator('button[type="submit"]').click({ timeout: 5_000 });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const xml = strFromU8(unzipSync(await readFile(target))[wordXml]);
      const journals = await journalSummary();
      const saved = journals.some(summary => summary.toolTargeted && summary.reviewApproved &&
        summary.editStatus === "saved" && summary.outcome === "completed");
      if (saved && xml.split(afterText).length === 2 && !xml.includes(beforeText)) {
        console.log(JSON.stringify({ localRequests, journals }));
        break;
      }
      assert.ok(Date.now() < deadline, "The approved edit did not reach Word document XML");
      await delay(250);
    }
    assert.ok((await readFile(control)).equals(original), "The untargeted control changed");
    console.log("Approval saved the exact replacement to Word XML, with the control file unchanged");
  }
} catch (error) {
  console.error(`Normal composer smoke failed at ${step} (${error.name})`);
  if (offlineSubmit === "1" && !verifiedConfig) {
    console.error(String(error.message).split("\n").slice(0, 18).join("\n"));
  }
  console.error(JSON.stringify({ localRequests, journals: await journalSummary().catch(() => []) }));
  process.exitCode = 1;
} finally {
  try { await app?.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
}
