import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";

const { OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST } = process.env;
for (const value of [OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST]) {
  assert.ok(path.isAbsolute(value ?? ""), "Set absolute Electron, Kit and editor paths.");
}

const root = await mkdtemp(path.join(await realpath(tmpdir()), "officedex-v2-dev-electron-script-"));
const external = path.join(root, "Input's report.docx");
const marker = randomUUID();
const updatedMarker = randomUUID();
const plans = new Map();
const requests = [];
const scriptRequests = [];
const scriptServer = createServer((request, response) => {
  scriptRequests.push([request.method, request.url]);
  if (request.method !== "GET" || request.url !== "/script-check") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "text/plain" }).end(marker);
});
const provider = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    assert.equal(JSON.stringify(body).includes(root), false, "A machine path reached the provider");
    const prompt = body.messages.findLast(message => message.role === "user" && plans.has(message.content))?.content;
    const plan = plans.get(prompt);
    assert.ok(plan, "Unexpected model request");
    const result = body.messages.some(message => message.role === "tool");
    assert.ok(body.tools.some(tool => tool.function.name === plan.name));
    const delta = result ? { content: "Completed." } : {
      tool_calls: [{ index: 0, id: "script-call", type: "function",
        function: { name: plan.name, arguments: JSON.stringify(plan.args) } }],
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: result ? "stop" : "tool_calls" }],
    })}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    console.error(error.message);
    response.writeHead(400).end();
  }
});

let app;
try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  scriptServer.listen(0, "127.0.0.1");
  await once(scriptServer, "listening");
  const userData = path.join(root, "data");
  app = await _electron.launch({
    executablePath: OFFICEDEX_ELECTRON_BINARY,
    args: [fileURLToPath(new URL("../../desktop/main.mjs", import.meta.url))],
    env: {
      PATH: process.env.PATH, LANG: "en_US.UTF-8", OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST,
      OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICEDEX_DEV_OFFICECLI_HOME: path.join(root, "cli"),
    },
    timeout: 30_000,
  });
  const page = await app.firstWindow({ timeout: 15_000 });
  await page.waitForURL("https://workspace.officedex.local/", { timeout: 15_000 });
  const { origin, token } = await page.evaluate(() => window.documents.connection());
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  async function request(method, route, body, status) {
    const response = await fetch(`${origin}${route}`, {
      method, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(status ? response.status === status : response.ok, `${method} ${route} returned ${response.status}`);
    const payload = await response.text();
    return payload && response.headers.get("content-type")?.includes("application/json") ? JSON.parse(payload) : payload;
  }
  async function begin(prompt, plan, attachments) {
    plans.set(prompt, plan);
    const { id } = await request("POST", "/v1/sessions", { title: prompt, folderId: "folder:default" });
    const route = `/v1/sessions/${id}`;
    await request("POST", `${route}/turns`, { messageId: randomUUID(), text: prompt, attachments });
    const journal = path.join(userData, "v2", "sessions", id, "session.v1.jsonl");
    const events = async () => (await readFile(journal, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line));
    const waitFor = async type => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const current = await events();
        const found = current.find(event => event.type === type);
        if (found) return found.payload;
        const terminal = current.find(event => event.type === "turn.end");
        assert.ok(!terminal, `Turn ended before ${type}: ${JSON.stringify(terminal?.payload)}`);
        await delay(50);
      }
      throw new Error(`Timed out waiting for ${type}`);
    };
    const gate = await waitFor("gate.requested");
    assert.ok(!(await events()).some(event => event.type === "tool.call"));
    const decision = `${route}/gates/${encodeURIComponent(gate.gateId)}/resolve`;
    const answer = (optionId, status) => request("POST", decision, { messageId: randomUUID(), optionId }, status);
    async function decideInWindow(optionId, visibleDetails = []) {
      const option = gate.question.options.find(item => item.id === optionId);
      assert.ok(option, "Expected an offered decision");
      await page.reload();
      const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
      if (await notice.isVisible()) await notice.click();
      const chat = page.locator(`[data-act="open-chat"][data-id="${id}"]`);
      const project = page.locator('[data-project="folder:default"]');
      if (!await chat.isVisible() && await project.isVisible()) {
        await project.locator('[data-act="toggle-project"]').first().click({ timeout: 5_000 });
      }
      await chat.click({ timeout: 10_000 });
      const form = page.locator('#dx-conversation [data-approval]:visible');
      if (visibleDetails.length) await form.getByRole("button", { name: "Details", exact: true }).click();
      for (const label of visibleDetails) {
        const detail = gate.question.details.find(item => item.label === label);
        assert.ok(detail, `Expected the "${label}" review detail`);
        const row = form.locator("[data-question-details] > div").filter({
          has: page.getByText(label, { exact: true }),
        });
        const value = row.locator("dd");
        await value.waitFor({ state: "visible", timeout: 5_000 });
        const expected = label === "Script source" ? JSON.parse(detail.value) : detail.value;
        assert.equal(await value.textContent(), expected);
      }
      const [resolved] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + decision && response.request().method() === "POST",
          { timeout: 10_000 }),
        form.locator(`[data-option-id="${optionId}"]`).click({ timeout: 10_000 }),
      ]);
      assert.equal(resolved.status(), 202);
      assert.equal(resolved.request().postDataJSON().optionId, optionId);
    }
    return { gate, answer, decideInWindow, waitFor };
  }

  await request("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "test-local",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: randomUUID() });
  const folder = await request("GET", "/v1/folders/folder:default");
  const output = path.join(folder.path, "report.txt");
  const script = `require("node:fs").writeFileSync("report.txt", ${JSON.stringify(marker)})`;
  const plan = { name: "script_run", args: { runtime: "node", script } };
  const rejected = await begin("Prepare a report to decline", plan);
  assert.equal(rejected.gate.kind, "edit_review");
  await assert.rejects(readFile(output), { code: "ENOENT" });
  await rejected.decideInWindow("reject");
  assert.equal((await rejected.waitFor("turn.end")).outcome, "rejected");
  await assert.rejects(readFile(output), { code: "ENOENT" });

  const accepted = await begin("Prepare a report to apply", plan);
  assert.equal(accepted.gate.kind, "edit_review");
  assert.equal(accepted.gate.question.details.find(item => item.label === "Script source").value, JSON.stringify(script));
  await assert.rejects(readFile(output), { code: "ENOENT" });
  await accepted.decideInWindow(accepted.gate.question.options[0].id);
  assert.equal((await accepted.waitFor("turn.end")).outcome, "completed");
  assert.equal(await readFile(output, "utf8"), marker);

  await writeFile(external, marker);
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
  }, external);
  const file = await request("POST", "/v1/files/open-disk");
  const attachment = await begin("Read the attached test file", {
    name: "script_run_with_file",
    args: { runtime: "node", script: 'console.log(require("node:fs").readFileSync(OFFICEDEX_INPUT_FILE, "utf8"))',
      fileId: file.id },
  }, [{ fileId: file.id, name: file.name }]);
  assert.equal(attachment.gate.kind, "sandbox_escalation");
  assert.equal(attachment.gate.question.details.find(item => item.label === "Allow reading").value, external);
  assert.ok(requests.at(-1).messages[0].content.includes(file.id));
  await attachment.decideInWindow(attachment.gate.question.options[0].id, ["Allow reading", "Script source"]);
  const result = await attachment.waitFor("tool.result");
  assert.equal(result.failed, false, result.text);
  assert.equal(JSON.parse(result.text).stdout, `${marker}\n`);
  assert.equal((await attachment.waitFor("turn.end")).outcome, "completed");
  await attachment.answer(attachment.gate.question.options[0].id, 409);

  const attachmentWrite = await begin("Update the attached test file", {
    name: "script_run_with_file",
    args: {
      fileId: file.id, access: "write", runtime: "node",
      script: `require("node:fs").writeFileSync(OFFICEDEX_INPUT_FILE, ${JSON.stringify(updatedMarker)})`,
    },
  }, [{ fileId: file.id, name: file.name }]);
  assert.equal(attachmentWrite.gate.kind, "sandbox_escalation");
  assert.equal(attachmentWrite.gate.question.details.find(item => item.label === "Allow writing").value, external);
  assert.equal(await readFile(external, "utf8"), marker);
  await attachmentWrite.decideInWindow(attachmentWrite.gate.question.options[0].id, ["Allow writing", "Script source"]);
  const writeResult = await attachmentWrite.waitFor("tool.result");
  assert.equal(writeResult.failed, false, writeResult.text);
  assert.equal((await attachmentWrite.waitFor("turn.end")).outcome, "completed");
  assert.equal(await readFile(external, "utf8"), updatedMarker);
  await attachmentWrite.answer(attachmentWrite.gate.question.options[0].id, 409);

  const defaultFile = await begin("Try the same output from the default sandbox", {
    name: "script_run",
    args: {
      runtime: "node",
      script: `if (typeof OFFICEDEX_INPUT_FILE !== "undefined") throw new Error("Unexpected attachment handle");\n` +
        `require("node:fs").writeFileSync(${JSON.stringify(path.relative(folder.path, external))}, ${JSON.stringify(marker)})`,
    },
  });
  assert.equal(defaultFile.gate.kind, "edit_review");
  await defaultFile.decideInWindow(defaultFile.gate.question.options[0].id);
  const defaultFileResult = await defaultFile.waitFor("tool.result");
  assert.equal(defaultFileResult.failed, true, defaultFileResult.text);
  assert.match(JSON.parse(defaultFileResult.text).stderr, /EPERM|EACCES/);
  await defaultFile.waitFor("turn.end");
  assert.equal(await readFile(external, "utf8"), updatedMarker);

  const loopbackUrl = `http://127.0.0.1:${scriptServer.address().port}/script-check`;
  const networkArgs = {
    runtime: "node",
    script: `const req = require("node:http").get(${JSON.stringify(loopbackUrl)}, response => response.pipe(process.stdout));\n` +
      `req.setTimeout(2000, () => req.destroy(new Error("Loopback request timed out")));\n` +
      `req.on("error", error => { console.error(error.code ?? error.message); process.exitCode = 1; });`,
  };
  const network = await begin("Fetch the controlled loopback fixture", { name: "script_run_with_network", args: networkArgs });
  assert.equal(network.gate.kind, "sandbox_escalation");
  assert.match(network.gate.question.details.find(item => item.label === "Outbound network")?.value ?? "",
    /any reachable destination/i);
  assert.deepEqual(scriptRequests, []);
  await network.decideInWindow(network.gate.question.options[0].id, ["Outbound network", "Script source"]);
  const networkResult = await network.waitFor("tool.result");
  assert.equal(networkResult.failed, false, networkResult.text);
  assert.equal(JSON.parse(networkResult.text).stdout, marker);
  assert.equal((await network.waitFor("turn.end")).outcome, "completed");
  assert.deepEqual(scriptRequests, [["GET", "/script-check"]]);
  await network.answer(network.gate.question.options[0].id, 409);

  const defaultNetwork = await begin("Try the same fetch from the default sandbox", { name: "script_run", args: networkArgs });
  assert.equal(defaultNetwork.gate.kind, "edit_review");
  await defaultNetwork.decideInWindow(defaultNetwork.gate.question.options[0].id);
  const defaultNetworkResult = await defaultNetwork.waitFor("tool.result");
  assert.equal(defaultNetworkResult.failed, true, defaultNetworkResult.text);
  const deniedNetwork = JSON.parse(defaultNetworkResult.text);
  assert.equal(deniedNetwork.stdout, "");
  assert.match(deniedNetwork.stderr, /EPERM|EACCES/);
  await defaultNetwork.waitFor("turn.end");
  assert.deepEqual(scriptRequests, [["GET", "/script-check"]]);
  console.log("Electron approval UI verified attachment read/write and loopback access, then default sandbox denial for both.");
} finally {
  try { await app?.close(); }
  finally {
    provider.close();
    provider.closeAllConnections();
    scriptServer.close();
    scriptServer.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
}
