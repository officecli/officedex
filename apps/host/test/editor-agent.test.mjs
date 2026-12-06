import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.mjs";
import { createSessions } from "../src/sessions.mjs";

const token = "a".repeat(64);
const file = { id: "file", folderId: "local", name: "Notes.docx", type: "doc" };
const replacement = { callId: "provider-call", name: "word_replaceSelection", args: { text: "Updated" } };

async function start(t, complete, { userData, findFile = id => id === file.id ? file : undefined, generate } = {}) {
  if (!userData) {
    userData = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-editor-agent-"));
    t.after(() => rm(userData, { recursive: true, force: true }));
  }
  const sessions = createSessions(userData, {
    onEvent: event => gateway.publish({ type: "session.event", sessionId: event.sessionId, event }),
    publish: request => gateway.publish(request),
    findFile, complete, generate,
  });
  const gateway = await startGateway({
    token, routes: [sessions.route], readEvents: sessions.readEvents, onToolResult: sessions.receiveToolResult,
  });
  async function close() {
    await sessions.close();
    await gateway.close();
  }
  t.after(close);
  const origin = `127.0.0.1:${gateway.port}`;
  function fetchRoute(suffix, body) {
    return fetch(`http://${origin}/v1/sessions${suffix}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function request(suffix, body) {
    const response = await fetchRoute(suffix, body);
    assert.ok(response.ok, `${suffix} returned ${response.status}`);
    return response.json();
  }
  async function open(sessionId) {
    const socket = new WebSocket(`ws://${origin}/v1/stream`, ["officedex", token]);
    const messages = [];
    socket.on("message", bytes => messages.push(JSON.parse(bytes)));
    function send(message) { socket.send(JSON.stringify(message)); }
    async function waitFor(predicate) {
      while (true) {
        const match = messages.find(predicate);
        if (match) return match;
        await once(socket, "message", { signal: AbortSignal.timeout(3_000) });
      }
    }
    await once(socket, "open");
    send({ type: "session.subscribe", sessionId });
    const event = async type => (await waitFor(msg => msg.event?.type === type)).event;
    await event("session.created");
    return { send, event, messages, waitFor };
  }
  return { close, open, request, fetchRoute, userData };
}

test("a mid-generation correction replaces pending work on the same turn", { timeout: 5000 }, async t => {
  const prompts = [];
  const begun = Promise.withResolvers();
  const host = await start(t, undefined, {
    async generate({ prompt, signal }) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        begun.resolve();
        await once(signal, "abort");
        signal.throwIfAborted();
      }
      return { artifact: { id: "draft", name: "Updates.docx", path: "/draft.docx" }, announce() {} };
    },
  });
  const { id } = await host.request("", { title: "Update notes", folderId: "local", documentType: "docx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "first", text: "Summarize official changes", generation: { kind: "document", documentType: "docx" } });
  await begun.promise;
  const { payload: { turnId } } = await editor.event("turn.start");
  await host.request(`/${id}/turns/${turnId}/intervene`, { text: "Only include ranked changes" });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Summarize official changes[\s\S]+Only include ranked changes/);
  assert.equal(editor.messages.filter(message => message.event?.type === "artifact.changed").length, 1);
});

test("editing after cross-format generation still targets the current turn's explicit file", { timeout: 5000 }, async t => {
  const deck = { id: "deck", folderId: "local", path: "/deck.pptx", name: "Deck.pptx", type: "slides" };
  const lookups = [];
  let calls = 0;
  const host = await start(t, async ({ tools }) => {
    assert.deepEqual(tools.map(tool => tool.name), ["word_readSelection", "word_replaceSelection", "word_replaceExact"]);
    return ++calls === 1 ? { text: "Proposed replacement", calls: [replacement] } : { text: "Completed" };
  }, {
    async generate({ options }) {
      assert.equal(options.documentType, "pptx");
      return { artifact: deck, announce() {} };
    },
    findFile(id) {
      lookups.push(id);
      return [file, deck].find(item => item.id === id);
    },
  });
  const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
  const editor = await host.open(id);
  const turns = `/${id}/turns`;
  await host.request(turns, { messageId: "new-deck", text: "Generate a deck", generation: { kind: "pptx" } });
  const generated = (await editor.event("turn.end")).payload;
  assert.equal(generated.outcome, "completed");
  assert.equal((await host.request(`/${id}/projection`)).documentType, "pptx");
  assert.deepEqual(lookups, []);
  assert.equal(calls, 0);

  await host.request(turns, { messageId: "word-edit", text: "Replace the selection with Updated",
    reference: { fileId: file.id, label: "Selection", text: "Original" } });
  const { payload: gate } = await editor.event("gate.requested");
  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "approve-edit", optionId: "approve" });
  const command = await editor.waitFor(message => message.type === "client_tool.request");
  assert.equal(command.targetFileId, file.id);
  assert.equal(command.tool, "word.replaceSelection");
  editor.send({ type: "client_tool.result", callId: command.callId, ok: true, result: { saved: true } });
  const { event: ended } = await editor.waitFor(message =>
    message.event?.type === "turn.end" && message.event.payload.turnId === gate.turnId);
  assert.equal(ended.payload.outcome, "completed");
  assert.ok(lookups.length > 0 && lookups.every(id => id === file.id));
});

for (const [label, outcome, projected] of [
  ["saved", { result: { noChanges: false }, saved: true }, "completed"],
  ["no changes", { noChanges: true, applied: 0 }, "completed"],
  ["unsaved", { saved: false, editorChanged: true, reason: "The editor changed the document, but saving failed." }, "failed"],
  ["uncertain", { uncertain: true, retryable: false, reason: "Lost acknowledgement" }, "failed"],
  ["unknown", undefined, "failed"],
]) {
  test(`normal session submission and approval journal the ${label} editor outcome`, { timeout: 5_000 }, async t => {
    const requests = [];
    const host = await start(t, async request => {
      requests.push(request);
      if (requests.length === 1) return { text: "Proposed replacement", calls: [replacement] };
      assert.ok(request.messages.some(message => message.role === "tool" && message.callId === replacement.callId));
      return { text: "Completed" };
    });
    const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
    const editor = await host.open(id);
    const input = { messageId: "input", text: "Replace the selection with Updated",
      reference: { fileId: "file", label: "Selection", text: "Original" } };
    await host.request(`/${id}/turns`, input);
    const { payload: gate } = await editor.event("gate.requested");
    assert.deepEqual(requests[0].tools.map(tool => tool.name), ["word_readSelection", "word_replaceSelection", "word_replaceExact"]);
    assert.ok(requests[0].messages.at(-1).content.includes("Original"));
    assert.equal(gate.kind, "edit_review");
    assert.deepEqual(gate.question.changes, [{ before: "Original", after: "Updated" }]);
    await host.request(`/${id}/turns`, input);
    assert.ok(editor.messages.every(msg => msg.type !== "client_tool.request"));

    const approval = { messageId: "decision", optionId: "approve" };
    const approvalRoute = `/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`;
    const accepted = await host.request(approvalRoute, approval);
    assert.deepEqual(await host.request(approvalRoute, approval), accepted);
    const command = await editor.waitFor(msg => msg.type === "client_tool.request");
    assert.equal(command.targetFileId, file.id);
    assert.equal(command.tool, "word.replaceSelection");
    assert.deepEqual(command.args, { text: "Updated", expectedText: "Original" });
    const journaledRequest = await editor.event("client_tool.requested");
    assert.equal(journaledRequest.payload.callId, command.callId);
    if (label === "saved") {
      const cancel = `/${id}/turns/${gate.turnId}/cancel`;
      assert.deepEqual(await host.request(cancel, {}), { kind: "edit-dispatched" });
      assert.ok(!editor.messages.some(message => message.event?.type === "turn.end"));
    }
    editor.send({ type: "client_tool.result", callId: command.callId,
      ...(outcome ? { ok: true, result: outcome } : { ok: false, error: { code: "closed", message: "Editor disconnected" } }) });
    const resolved = await editor.event("client_tool.resolved");
    assert.equal(resolved.payload.callId, command.callId);
    const { payload: end } = await editor.event("turn.end");
    assert.equal(end.outcome, projected);
    const task = await host.request(`/${id}/projection`);
    assert.equal(task.outcome, projected);
    if (label === "saved") {
      assert.deepEqual(task.suggestion, { id: command.callId, targetFileId: "file",
        applied: true, confirmed: true, undoable: false, summary: "Saved to the document." });
      assert.equal(end.edit.status, "saved");
    }
    if (label === "no changes") assert.equal(task.noChanges, true);
    if (label === "unsaved") assert.deepEqual(end.edit, {
      status: "unsaved", editorChanged: true, reason: outcome.reason,
    });
    if (label === "unsaved") assert.equal(task.error, outcome.reason);
    if (label === "unknown") assert.equal(end.edit, undefined);
    if (label === "uncertain") assert.match(task.error, /Inspect it and reopen/);
    assert.equal(requests.length, projected === "failed" ? 1 : 2);
    assert.equal(editor.messages.filter(msg => msg.type === "client_tool.request").length, 1);
  });
}

test("Stop aborts the live provider, journals stopped, and does not run queued input", { timeout: 5_000 }, async t => {
  let finishProvider;
  const providerAborted = new Promise(resolve => { finishProvider = resolve; });
  let starts = 0;
  const host = await start(t, ({ signal }) => {
    starts++;
    return new Promise(resolve => signal.addEventListener("abort", () => {
      finishProvider();
      resolve({ text: "Late provider response", calls: [replacement] });
    }, { once: true }));
  });
  const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "first", text: "Edit the notes", mentions: [file.id] });
  const { payload: { turnId } } = await editor.event("turn.start");
  await host.request(`/${id}/turns`, { messageId: "queued", text: "Edit again", mentions: [file.id] });
  assert.equal(starts, 1);
  assert.equal((await host.fetchRoute(`/${id}/turns/unknown/cancel`, {})).status, 404);

  const route = `/${id}/turns/${turnId}/cancel`;
  assert.deepEqual(await host.request(route, {}), { kind: "stopped" });
  await providerAborted;
  assert.deepEqual(await host.request(route, {}), { kind: "stopped" });
  assert.equal((await editor.event("turn.end")).payload.outcome, "stopped");
  const projection = await host.request(`/${id}/projection`);
  assert.equal(projection.outcome, "stopped");
  assert.equal(projection.question, null);
  assert.equal(starts, 1);
  assert.equal(editor.messages.some(message => message.type === "client_tool.request"), false);
});

test("Stop closes a parked approval and refuses a late Apply", { timeout: 5_000 }, async t => {
  const host = await start(t, async () => ({ text: "", calls: [replacement] }));
  const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "first", text: "Replace the selection",
    reference: { fileId: file.id, label: "Selection", text: "Original" } });
  const { payload: gate } = await editor.event("gate.requested");
  assert.deepEqual(await host.request(`/${id}/turns/${gate.turnId}/cancel`, {}), { kind: "stopped" });
  assert.equal((await editor.event("turn.end")).payload.outcome, "stopped");
  const approval = await host.fetchRoute(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, {
    messageId: "late-approval", optionId: "approve",
  });
  assert.equal(approval.status, 409);
  assert.equal((await host.request(`/${id}/projection`)).question, null);
  assert.equal(editor.messages.some(message => message.type === "client_tool.request"), false);
});

for (const text of ["Inspect this document read-only", "Save a modified copy and preserve the original"]) {
  test(`source write calls are refused for: ${text}`, { timeout: 5_000 }, async t => {
    const host = await start(t, async request => {
      assert.deepEqual(request.tools.map(tool => tool.name), ["word_readSelection"]);
      return { text: "", calls: [replacement] };
    });
    const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
    const editor = await host.open(id);
    await host.request(`/${id}/turns`, { messageId: "input", text,
      reference: { fileId: "file", label: "Selection", text: "Original" } });
    const { payload } = await editor.event("turn.end");
    assert.equal(payload.outcome, "failed");
    assert.match(payload.error, /does not permit changes to the original/);
    assert.equal(editor.messages.some(msg => msg.event?.type === "gate.requested" || msg.type === "client_tool.request"), false);
  });
}

for (const optionId of ["approve", "reject"]) {
  test(`a restarted Host can ${optionId} the parked review`, { timeout: 5_000 }, async t => {
    const first = await start(t, async () => ({ text: "", calls: [replacement] }));
    const { id } = await first.request("", { title: "Notes", folderId: "local", documentType: "docx" });
    const editor = await first.open(id);
    await first.request(`/${id}/turns`, { messageId: "first", text: "Replace the selection",
      reference: { fileId: "file", label: "Selection", text: "Original" } });
    const { payload: gate } = await editor.event("gate.requested");
    await first.close();

    let calls = 0;
    const second = await start(t, async () => { calls++; return { text: "Saved." }; }, { userData: first.userData });
    const reopened = await second.open(id);
    assert.equal(calls, 0);
    assert.ok(reopened.messages.every(msg => msg.type !== "client_tool.request"));
    await second.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "decision", optionId });
    const approved = optionId === "approve";
    if (approved) {
      const command = await reopened.waitFor(msg => msg.type === "client_tool.request");
      assert.deepEqual(command.args, { text: "Updated", expectedText: "Original" });
      assert.equal(calls, 0);
      reopened.send({ type: "client_tool.result", callId: command.callId, ok: true,
        result: { result: { noChanges: false }, saved: true } });
    }
    assert.equal((await reopened.event("turn.end")).payload.outcome, approved ? "completed" : "rejected");
    assert.equal(reopened.messages.filter(msg => msg.type === "client_tool.request").length, approved ? 1 : 0);
    assert.equal(calls, approved ? 1 : 0);
  });
}

test("an invalid model call cannot open an approval or send a client tool request", { timeout: 5_000 }, async t => {
  const host = await start(t, async () => ({ text: "", calls: [{ ...replacement, args: { text: "New", expectedText: "Other" } }] }));
  const { id } = await host.request("", { title: "Notes", folderId: "local", documentType: "docx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "input", text: "Replace the selection",
    reference: { fileId: "file", label: "Selection", text: "Original" } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "failed");
  assert.ok(editor.messages.every(msg => msg.event?.type !== "gate.requested" && msg.type !== "client_tool.request"));
});

test("the reviewed workbook image uses its attached file ID and dispatches bytes only after approval", { timeout: 5_000 }, async t => {
  const userData = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-workbook-host-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const sheet = { id: "sheet-file", name: "Inventory.xlsx", type: "sheet", folderId: "local" };
  const image = { id: "image-file", name: "Product.png", type: "image", folderId: "local", path: path.join(userData, "Product.png") };
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+fj0sAAAAASUVORK5CYII=";
  await writeFile(image.path, Buffer.from(data, "base64"));
  const findFile = id => [sheet, image].find(file => file.id === id);
  const args = { sheet_id: "inventory", file_id: image.id, row: 2, column: 3, status_column: 4 };
  let round = 0;
  const host = await start(t, async ({ tools, messages }) => {
    assert.ok(tools.some(tool => tool.name === "sheet_setData"));
    assert.equal(tools.filter(tool => tool.name.startsWith("workbook_")).length, 11);
    assert.ok(messages[0].content.includes(`"${image.id}"`));
    assert.ok(!messages[0].content.includes(image.path));
    return round++ === 0 ? { text: "", calls: [{ callId: "image", name: "workbook_stage_media", args }] } : { text: "Saved" };
  }, { userData, findFile });
  const { id } = await host.request("", { title: "Inventory", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "turn-image", text: "Insert the product image",
    mentions: [sheet.id], attachments: [{ fileId: image.id, name: image.name }] });
  const { payload: gate } = await editor.event("gate.requested");
  assert.equal(gate.kind, "edit_review");
  assert.ok(gate.question.details.some(({ value }) => value.includes(image.id)));
  assert.ok(editor.messages.every(message => message.type !== "client_tool.request"));
  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "approval", optionId: "approve" });
  const command = await editor.waitFor(message => message.type === "client_tool.request");
  const { file_id: _id, ...expected } = args;
  assert.equal(command.targetFileId, sheet.id);
  assert.equal(command.tool, "workbook.stage_media");
  assert.deepEqual(command.args, { ...expected, mime: "image/png", data_base64: data });
  editor.send({ type: "client_tool.result", callId: command.callId, ok: true,
    result: { saved: true, result: { noChanges: false, inserted: true } } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});

test("an unattached library image cannot be selected by a model workbook tool", { timeout: 5_000 }, async t => {
  const sheet = { id: "sheet-file", name: "Inventory.xlsx", type: "sheet", folderId: "local" };
  const lookups = [];
  const host = await start(t, async () => ({ text: "", calls: [{
    callId: "image", name: "workbook_stage_media",
    args: { sheet_id: "inventory", file_id: "not-attached", row: 2, column: 3 },
  }] }), { findFile(id) { lookups.push(id); return id === sheet.id ? sheet : undefined; } });
  const { id } = await host.request("", { title: "Inventory", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "turn-image", text: "Insert an image", mentions: [sheet.id] });
  assert.equal((await editor.event("turn.end")).payload.outcome, "failed");
  assert.ok(!lookups.includes("not-attached"));
  assert.ok(editor.messages.every(message => message.event?.type !== "gate.requested" && message.type !== "client_tool.request"));
});
