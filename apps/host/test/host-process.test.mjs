import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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

async function specialistHost(t, scenario = "success") {
  const root = await mkdtemp(join(await realpath(tmpdir()), "officedex-host-generation-"));
  const token = randomBytes(32).toString("hex");
  const binary = join(root, "officecli-fixture");
  const cliHome = join(root, "cli");
  const log = join(root, "bridge.jsonl");
  const bridge = fileURLToPath(new URL("../../../packages/harness-tools/test/fixtures/officecli-bridge.cjs", import.meta.url));
  const sh = value => `'${value.replaceAll("'", "'\\''")}'`;
  await mkdir(cliHome);
  await writeFile(binary, `#!/bin/sh\nCLI_SCENARIO=${sh(scenario)} CLI_TEST_LOG=${sh(log)} exec ${sh(process.execPath)} ${sh(bridge)} "$@"\n`, { mode: 0o700 });
  const child = fork(new URL("../main.mjs", import.meta.url), [], {
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, OFFICEDEX_DEV_OFFICECLI_BINARY: binary, OFFICEDEX_DEV_OFFICECLI_HOME: cliHome },
  });
  const closed = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  const userData = join(root, "data");
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData });
  const [{ type, port }] = await Promise.race([once(child, "message"), closed.then(() => { throw new Error("Host exited early"); })]);
  assert.equal(type, "host:ready");
  const authority = `127.0.0.1:${port}`;
  const request = (path, body, authorized = true) => fetch(`http://${authority}${path}`, {
    method: body ? "POST" : "GET",
    headers: { ...(authorized && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  const socket = new WebSocket(`ws://${authority}/v1/stream`, ["officedex", token]);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const readBridgeLog = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const readCalls = async () => (await readBridgeLog()).map(line => line.request).filter(Boolean);
  return { request, socket, userData, readBridgeLog, readCalls };
}

test("the normal Host entry delivers specialist artifacts through the authenticated library and stream", { timeout: 15_000 }, async t => {
  const { request, socket, readCalls, userData } = await specialistHost(t);
  const run = async (documentType, generation, conversationType = documentType) => {
    const { id } = await (await request("/v1/sessions", { title: documentType, folderId: "folder:default",
      documentType: conversationType })).json();
    const frames = [];
    let subscribed;
    let completed;
    const ready = new Promise(resolve => { subscribed = resolve; });
    const finished = new Promise(resolve => { completed = resolve; });
    const receive = data => {
      const message = JSON.parse(data);
      if (message.type === "artifact.changed" || message.sessionId === id) frames.push(message);
      if (message.sessionId === id && message.event?.type === "session.created") subscribed();
      if (message.sessionId === id && message.event?.type === "turn.end") completed(message.event.payload);
    };
    socket.on("message", receive);
    try {
      socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
      await ready;
      const route = `/v1/sessions/${id}/turns`;
      const input = { messageId: "one-run", text: "Create a draft", generation };
      assert.equal((await request(route, input, false)).status, 401);
      assert.equal((await request(route, { ...input, generation: { ...generation, outputDir: "/ungranted" } })).status, 400);
      if (documentType === "pptx") {
        for (const invalid of [
          { slideCount: 31 }, { fileName: "a".repeat(81) }, { enableWebSearch: "yes" },
          { generationMode: "best" }, { documentType: "docx" }, { documentType: null },
        ]) {
          assert.equal((await request(route, { ...input, generation: { ...generation, ...invalid } })).status, 400);
        }
        for (const editorInput of [
          { mentions: ["word-file"] },
          { attachments: [{ fileId: "word-file", name: "Notes.docx" }] },
          { reference: { fileId: "word-file", label: "Selection", text: "Original" } },
        ]) {
          assert.equal((await request(route, { ...input, ...editorInput })).status, 400);
        }
      }
      if (documentType === "img") {
        assert.equal((await request(route, { ...input, generation: { ...generation, generationMode: "plan" } })).status, 400);
        for (const extra of [{ reference_image: "/tmp/base.png" }, { referenceImage: "/tmp/base.png" },
          { baseFileId: "/tmp/base.png" }, { baseFileId: null }, { baseFileId: ["one", "two"] }]) {
          assert.equal((await request(route, { ...input, generation: { ...generation, ...extra } })).status, 400);
        }
      } else {
        assert.equal((await request(route, { ...input, generation: { ...generation, baseFileId: "base" } })).status, 400);
      }
      const accepted = await request(route, input);
      assert.equal(accepted.status, 202);
      const { seq } = await accepted.json();
      assert.deepEqual(await (await request(route, input)).json(), { kind: "accepted", seq });
      assert.equal((await request(route, { ...input, text: "Different request" })).status, 409);
      const end = await finished;
      assert.equal(end.outcome, "completed", end.error);
      const artifact = frames.find(frame => frame.type === "artifact.changed");
      const durable = frames.find(frame => frame.event?.type === "artifact.changed").event;
      assert.equal(artifact.fileId, durable.payload.fileId);
      assert.equal(artifact.source, "officecli");
      assert.equal(frames.find(frame => frame.event?.type === "turn.start").event.payload.documentType, documentType);
      if (documentType === "pptx") {
        assert.equal((await (await request(`/v1/sessions/${id}/projection`)).json()).documentType, documentType);
      }
      const file = `/v1/files/${artifact.fileId}`;
      assert.equal((await request(`${file}/path`, undefined, false)).status, 401);
      const indexed = await (await request(file)).json();
      assert.equal(indexed.path, artifact.filePath);
      assert.equal(indexed.artifactTaskId, end.turnId);
      assert.equal(artifact.sha256, createHash("sha256").update(await readFile(indexed.path)).digest("hex"));
      assert.match(indexed.path, /\/workspace\//);
      const slides = frames.filter(frame => frame.type === "pptx.vibe_ops");
      if (documentType === "pptx") {
        const [reset, ...pages] = slides;
        assert.equal(reset.reset, true);
        assert.ok(reset.attemptId);
        assert.ok(slides.every(frame => frame.attemptId === reset.attemptId && frame.taskId === end.turnId && frame.sessionId === id));
        assert.deepEqual(pages.map(frame => [frame.sessionId, frame.taskId, frame.slideIndex, frame.phase]),
          [[id, end.turnId, 0, "ready"], [id, end.turnId, 2, "ready"]]);
        assert.ok(frames.indexOf(pages[1]) < frames.indexOf(artifact));
      } else assert.deepEqual(slides, []);
    } finally {
      socket.off("message", receive);
    }
  };
  await run("pptx", { kind: "pptx", documentType: "pptx", includeImages: false, enableWebSearch: true, generationMode: "fast" }, "docx");
  const source = join(userData, "workspace", "Original.png");
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  await writeFile(source, bytes);
  const base = await (await request("/v1/files", { path: source })).json();
  await run("img", { kind: "image", ratio: "portrait", baseFileId: base.id });
  assert.deepEqual(await readFile(source), bytes);
  await run("gif", { kind: "gif", fps: 12 });
  // This fixture exercises the specialist bridge. Interactive Word drafts use a model-backed turn.
  await run("docx", { kind: "document", generationMode: "plan" });
  await run("xlsx", { kind: "document" });
  const invocations = (await readCalls()).filter(frame => frame.method === "task/invoke");
  assert.deepEqual(invocations.map(frame => frame.params.args.document_type), ["pptx", "img", "gif", "docx", "xlsx"]);
  const imageArgs = invocations[1].params.args;
  assert.equal(imageArgs.baseFileId, undefined);
  assert.notEqual(imageArgs.reference_image, source);
  assert.ok(imageArgs.reference_image.startsWith(join(userData, "v2", ".generation-")));
  await assert.rejects(lstat(imageArgs.reference_image), { code: "ENOENT" });
  assert.equal(invocations[0].params.args.enable_images, false);
  assert.equal(invocations[0].params.args.enable_web_search, true);
  assert.equal(invocations[0].params.args.mode, "fast");
  assert.equal(invocations[0].params.interactive, false);
});

test("image edits journal and project the selected generated base through failure and retry", { timeout: 15_000 }, async t => {
  const { request, socket, userData } = await specialistHost(t, "image-history");
  const { id } = await (await request("/v1/sessions", {
    title: "Artwork", folderId: "folder:default", documentType: "img",
  })).json();
  const root = `/v1/sessions/${id}`;
  const ready = Promise.withResolvers();
  const events = [];
  let ended;
  socket.on("message", data => {
    const { event } = JSON.parse(data);
    if (event?.sessionId !== id) return;
    events.push(event);
    if (event.type === "session.created") ready.resolve();
    if (event.type === "turn.end") ended.resolve(event.payload);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  await ready.promise;
  async function run(text, baseFileId, expectedBase, outcome) {
    ended = Promise.withResolvers();
    assert.equal((await request(`${root}/turns`, { messageId: `msg-${events.length}`, text,
      generation: { kind: "image", baseFileId } })).status, 202);
    const end = await ended.promise;
    assert.equal(end.outcome, outcome, end.error);
    const start = events.find(e => e.type === "turn.start" && e.payload.turnId === end.turnId);
    assert.equal(start.payload.baseTaskId, expectedBase);
    const projection = await (await request(`${root}/projection`)).json();
    const run = projection.image.runs.find(run => run.taskId === end.turnId);
    assert.equal(run.status, outcome === "failed" ? "failed" : "done");
    assert.equal(run.baseTaskId, expectedBase);
    return { turnId: end.turnId, fileId: events.find(e => e.type === "artifact.changed" && e.payload.turnId === end.turnId)?.payload.fileId };
  }
  const path = join(userData, "workspace", "Imported.png");
  await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64"));
  const imported = await (await request("/v1/files", { path })).json();
  const first = await run("From import", imported.id, undefined, "completed");
  const second = await run("Change color", first.fileId, first.turnId, "completed");
  assert.notEqual(first.fileId, second.fileId);
  await run("Fail this edit", first.fileId, first.turnId, "failed");
  await run("Retry from original version", first.fileId, first.turnId, "completed");
});

test("plan review reaches the live specialist through durable Host replies", { timeout: 10_000 }, async t => {
  const { request, socket, readCalls } = await specialistHost(t, "review");
  const { id } = await (await request("/v1/sessions", {
    title: "Board notes", folderId: "folder:default", documentType: "docx",
  })).json();
  const base = `/v1/sessions/${id}`;
  const subscribed = Promise.withResolvers();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const events = [];
  socket.on("message", data => {
    const { event } = JSON.parse(data);
    if (event?.sessionId !== id) return;
    events.push(event);
    if (event.type === "session.created") subscribed.resolve();
    if (event.type === "gate.requested") {
      (event.payload.question.options.length ? second : first).resolve(event.payload);
    }
    if (event.type === "turn.end") ended.resolve(event.payload);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  await subscribed.promise;
  assert.equal((await request(`${base}/turns`, {
    messageId: "draft", text: "Create board notes", generation: { kind: "document", generationMode: "plan" },
  })).status, 202);
  const question = await first.promise;
  assert.equal((await (await request(`${base}/projection`)).json()).question.id, question.gateId);
  assert.deepEqual(await (await request("/v1/files")).json(), []);
  assert.equal((await request(`${base}/turns`, { messageId: "audience", text: "Board members" })).status, 202);
  const plan = await second.promise;
  assert.equal(plan.question.text, "# Proposed draft");
  assert.equal(plan.turnId, question.turnId);
  const route = `${base}/gates/${encodeURIComponent(plan.gateId)}/resolve`;
  const input = { messageId: "approve", optionId: "approve" };
  assert.equal((await request(route, input, false)).status, 401);
  const accepted = await request(route, input);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await (await request(route, input)).json(), await accepted.json());
  const end = await ended.promise;
  assert.equal(end.outcome, "completed", end.error);
  const calls = await readCalls();
  const invoke = calls.find(call => call.method === "task/invoke");
  assert.equal(invoke.params.interactive, true);
  assert.equal(invoke.params.args.mode, "best");
  assert.equal(invoke.params.args.generation_mode, "plan");
  assert.equal(calls.filter(call => call.method === "task/invoke").length, 1);
  assert.equal(calls.filter(call => call.method === "task/respond").length, 2);
  const approvals = events.filter(event => event.type === "gate.resolved");
  assert.deepEqual(approvals.map(event => event.payload.replyId), ["audience", "approve"]);
  assert.ok(approvals[1].seq < events.find(event => event.type === "artifact.changed").seq);
  assert.equal((await (await request("/v1/files")).json()).length, 1);
});

test("cancel at a pending plan review stops its specialist and rejects late answers", { timeout: 10_000 }, async t => {
  const { request, socket, readCalls, userData } = await specialistHost(t, "review");
  const { id } = await (await request("/v1/sessions", {
    title: "Cancelable plan", folderId: "folder:default", documentType: "pptx",
  })).json();
  const subscribed = Promise.withResolvers();
  const review = Promise.withResolvers();
  const ended = Promise.withResolvers();
  socket.on("message", data => {
    const { event } = JSON.parse(data);
    if (event?.sessionId !== id) return;
    if (event.type === "session.created") subscribed.resolve();
    if (event.type === "gate.requested") review.resolve(event.payload);
    if (event.type === "turn.end") ended.resolve(event.payload);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  await subscribed.promise;
  const base = `/v1/sessions/${id}`;
  assert.equal((await request(`${base}/turns`, {
    messageId: "draft", text: "Draft a deck", generation: { kind: "pptx", generationMode: "plan" },
  })).status, 202);
  const { turnId, gateId } = await review.promise;
  const cancel = `${base}/turns/${turnId}/cancel`;
  assert.deepEqual(await (await request(cancel, {})).json(), { kind: "stopped" });
  assert.deepEqual(await ended.promise, { turnId, outcome: "stopped" });
  assert.deepEqual(await (await request(cancel, {})).json(), { kind: "stopped" });
  assert.equal((await request(`${base}/gates/${encodeURIComponent(gateId)}/resolve`, {
    messageId: "late", optionId: "approve",
  })).status, 409);
  let calls;
  for (let attempt = 0; attempt < 50; attempt++) {
    calls = await readCalls();
    if (calls.some(frame => frame.method === "task/cancel") &&
        !(await readdir(join(userData, "v2"))).some(name => name.startsWith(".generation-"))) break;
    await delay(25);
  }
  assert.equal(calls.filter(call => call.method === "task/cancel").length, 1);
  assert.equal(calls.filter(call => call.method === "task/respond").length, 0);
  assert.deepEqual((await readdir(join(userData, "v2"))).filter(name => name.startsWith(".generation-")), []);
  assert.deepEqual(await (await request("/v1/files")).json(), []);
});

test("stopping generation cancels its specialist and leaves queued input and artifacts untouched", { timeout: 10_000 }, async t => {
  const { request, socket, readCalls } = await specialistHost(t, "hang");
  const { id } = await (await request("/v1/sessions", {
    title: "Cancelable deck", folderId: "folder:default", documentType: "pptx",
  })).json();
  const frames = [];
  let ready;
  let streaming;
  let stopped;
  const subscribed = new Promise(resolve => { ready = resolve; });
  const slide = new Promise(resolve => { streaming = resolve; });
  const ended = new Promise(resolve => { stopped = resolve; });
  socket.on("message", data => {
    const frame = JSON.parse(data);
    frames.push(frame);
    if (frame.event?.type === "session.created") ready();
    if (frame.type === "pptx.vibe_ops" && frame.phase === "ready") streaming(frame);
    if (frame.event?.type === "turn.end") stopped(frame.event.payload);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  await subscribed;
  const route = `/v1/sessions/${id}/turns`;
  for (const messageId of ["running", "queued"]) {
    assert.equal((await request(route, { messageId, text: "Draft", generation: { kind: "pptx" } })).status, 202);
  }
  const { taskId } = await slide;
  const cancel = await request(`${route}/${taskId}/cancel`, {});
  assert.deepEqual(await cancel.json(), { kind: "stopped" });
  assert.deepEqual(await ended, { turnId: taskId, outcome: "stopped" });
  let calls;
  for (let attempt = 0; attempt < 40; attempt++) {
    calls = await readCalls();
    if (calls.some(frame => frame.method === "task/cancel")) break;
    await delay(25);
  }
  assert.equal(calls.filter(frame => frame.method === "task/invoke").length, 1);
  assert.equal(calls.filter(frame => frame.method === "task/cancel").length, 1);
  assert.deepEqual(await (await request("/v1/files")).json(), []);
  assert.ok(!frames.some(frame => frame.type === "artifact.changed" || frame.event?.type === "artifact.changed"));
});

test("an abnormal specialist exit removes staging and bridge runtime directories", { timeout: 10_000 }, async t => {
  const { request, socket, readBridgeLog, userData } = await specialistHost(t, "early-exit");
  const { id } = await (await request("/v1/sessions", {
    title: "Failed deck", folderId: "folder:default", documentType: "pptx",
  })).json();
  const subscribed = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const artifacts = [];
  socket.on("message", data => {
    const frame = JSON.parse(data);
    if (frame.event?.type === "session.created") subscribed.resolve();
    if (frame.event?.type === "turn.end") ended.resolve(frame.event.payload);
    if (frame.type === "artifact.changed" || frame.event?.type === "artifact.changed") artifacts.push(frame);
  });
  socket.send(JSON.stringify({ type: "session.subscribe", sessionId: id }));
  await subscribed.promise;
  assert.equal((await request(`/v1/sessions/${id}/turns`, {
    messageId: "fail", text: "Create a deck", generation: { kind: "pptx" },
  })).status, 202);

  const end = await ended.promise;
  assert.equal(end.outcome, "failed");
  const log = await readBridgeLog();
  const opening = log.find(entry => entry.request?.method === "session/open");
  assert.ok(opening?.runtimeDir);
  await assert.rejects(lstat(opening.runtimeDir), { code: "ENOENT" });
  assert.deepEqual((await readdir(join(userData, "v2"))).filter(name => name.startsWith(".generation-")), []);
  assert.deepEqual(await (await request("/v1/files")).json(), []);
  assert.deepEqual(artifacts, []);
});
