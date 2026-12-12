import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";

const marker = randomUUID();
const calls = [
  ["fs_search", { query: "delivery-key" }],
  ["fs_read", { path: "brief.txt" }],
  ["fs_write", { path: "result.txt", content: marker }],
];

// A loopback provider drives the same four model exchanges on each run.
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const results = body.messages.filter(item => item.role === "tool");
    assert.ok(results.length <= calls.length);
    if (results.length) {
      const last = results.at(-1);
      assert.equal(last.tool_call_id, `call-${results.length}`);
      if (results.length < calls.length) assert.ok(last.content.includes(marker));
    }
    const next = calls[results.length];
    const delta = next ? { tool_calls: [{ index: 0, id: `call-${results.length + 1}`,
      type: "function", function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { content: "Completed." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: next ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    console.error(error.message);
    res.writeHead(400).end();
  }
});

const { OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST } = process.env;
for (const resource of [OFFICEDEX_ELECTRON_BINARY, OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST]) {
  assert.ok(isAbsolute(resource ?? ""), "Set absolute Electron, editor and Kit artifact paths.");
}
const root = await mkdtemp(join(await realpath(tmpdir()), "officedex-v2-dev-project-files-"));
let app;
try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  app = await _electron.launch({
    executablePath: OFFICEDEX_ELECTRON_BINARY,
    args: [fileURLToPath(new URL("../../../apps/desktop/main.mjs", import.meta.url))],
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", OFFICEDEX_KIT_BINARY, OFFICEDEX_EDITOR_DIST,
      OFFICEDEX_DEV_USER_DATA_DIR: join(root, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: join(root, "cli") },
    timeout: 30_000,
  });
  const page = await app.firstWindow({ timeout: 15_000 });
  await page.waitForURL("https://workspace.officedex.local/", { timeout: 15_000 });
  const { origin, token } = await page.evaluate(() => window.documents.connection());
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  async function request(method, path, body) {
    const response = await fetch(origin + path, { method, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
    if (response.status !== 204) return response.json();
  }
  await request("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "project-test",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: randomUUID() });
  const folder = await request("POST", "/v1/folders", { name: "Delivery" });
  await writeFile(join(folder.path, "brief.txt"), `delivery-key ${marker}\n`);
  const { id } = await request("POST", "/v1/sessions", { title: "Delivery check", folderId: folder.id, documentType: "docx" });
  const route = `/v1/sessions/${id}`;
  await request("POST", `${route}/turns`, { messageId: randomUUID(), text: "Find the delivery key in this project and write its value into result.txt." });
  const journal = join(root, "data", "v2", "sessions", id, "session.v1.jsonl");
  async function waitEvent(type) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const lines = (await readFile(journal, "utf8")).split("\n").slice(0, -1);
      const events = lines.map(line => JSON.parse(line));
      const found = events.find(event => event.type === type);
      if (found) return found.payload;
      const terminal = events.find(event => event.type === "turn.end");
      assert.ok(!terminal, `Turn ended before ${type}: ${JSON.stringify(terminal?.payload)}`);
      await delay(80);
    }
    throw new Error(`Timed out waiting for ${type}`);
  }
  const review = await waitEvent("gate.requested");
  assert.equal(review.kind, "edit_review");
  const output = join(folder.path, "result.txt");
  await assert.rejects(readFile(output), { code: "ENOENT" });
  const apply = review.question.options.find(option => option.label === "Apply");
  assert.ok(apply);
  await request("POST", `${route}/gates/${encodeURIComponent(review.gateId)}/resolve`, {
    messageId: randomUUID(), optionId: apply.id,
  });
  assert.equal((await waitEvent("turn.end")).outcome, "completed");
  assert.equal(await readFile(output, "utf8"), marker);
  console.log("Electron Host searched, read, reviewed and wrote the project file.");
} finally {
  try { await app?.close(); } finally {
    provider.close();
    provider.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
}
