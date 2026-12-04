import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";

test("Desktop bootstrap opens the file library on a private port and disconnect releases it", { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-host-"));
  const token = randomBytes(32).toString("hex");
  const child = fork(new URL("../main.mjs", import.meta.url), [], {
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, OFFICEDEX_DEV_OFFICECLI_BINARY: join(root, "absent-officecli"),
      OFFICEDEX_DEV_OFFICECLI_HOME: join(root, "cli") },
  });
  const closed = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  const ready = Promise.race([once(child, "message"), closed.then(([code]) => { throw new Error(`Host exited early (${code})`); })]);
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData: root });
  const [message] = await ready;
  assert.deepEqual(Object.keys(message).sort(), ["port", "type"]);
  assert.equal(message.type, "host:ready");
  const endpoint = `http://127.0.0.1:${message.port}/v1/folders`;
  assert.equal((await fetch(endpoint)).status, 401);
  const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const folder = (await response.json()).find(folder => folder.isDefault);
  assert.ok(folder);
  const external = await mkdtemp(join(tmpdir(), "officedex-v2-dev-picker-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  const source = join(await realpath(external), "meeting.docx");
  await writeFile(source, "document");
  const dropped = `http://127.0.0.1:${message.port}/v1/files/import-dropped`;
  const request = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: source }) };
  assert.equal((await fetch(dropped, request)).status, 403);
  const granted = once(child, "message");
  child.send({ type: "desktop:file-grant", id: "selected", path: source });
  assert.deepEqual((await granted)[0], { type: "host:file-granted", id: "selected", path: source });
  const opened = await fetch(dropped, request);
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).name, "meeting.docx");

  const base = `127.0.0.1:${message.port}`;
  const post = (route, body) => fetch(`http://${base}${route}`, { ...request, body: JSON.stringify(body) });
  const sessionResponse = await post("/v1/sessions", { title: "Notes", folderId: folder.id, documentType: "docx" });
  assert.equal(sessionResponse.status, 201);
  const { id } = await sessionResponse.json();
  const socket = new WebSocket(`ws://${base}/v1/stream`, ["officedex", token]);
  t.after(() => socket.terminate());
  const ended = new Promise(resolve => socket.on("message", data => {
    const { event } = JSON.parse(data);
    if (event?.type === "turn.end") resolve(event.payload);
  }));
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  const turn = await post(`/v1/sessions/${id}/turns`, { messageId: "input", text: "Read this document" });
  assert.equal(turn.status, 202);
  const result = await ended;
  assert.equal(result.outcome, "failed");
  assert.match(result.error, /OfficeCLI is not installed/);

  child.disconnect();
  assert.deepEqual(await closed, [0, null]);
  await assert.rejects(fetch(endpoint));
});
