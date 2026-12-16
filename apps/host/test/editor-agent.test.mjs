import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { createGeneralCapabilities } from "../src/general-capabilities.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createSessions } from "../src/sessions.mjs";
import { questionGate } from "../src/ask-question.mjs";

const token = "a".repeat(64);
const file = { id: "file", folderId: "local", name: "Notes.docx", type: "doc" };
const replacement = { callId: "provider-call", name: "word_replaceSelection", args: { text: "Updated" } };

test("ask_question rejects invalid calls before opening gates", () => {
  const valid = { question: "Scope?", options: ["Local", "Global"] };
  for (const questions of [[], Array(7).fill(valid), [{ ...valid, question: " " }], [{ ...valid, options: ["A"] }],
    [{ ...valid, is_multi_select: 1 }], [{ ...valid, options: ["A", { label: "B", recommended: "yes" }] }],
    [{ ...valid, options: ["A", " A"] }], [{ ...valid, options: ["A", "B".repeat(201)] }]]) {
    assert.throws(() => questionGate({ questions }));
  }
});

test("ask_question opens sequential gates and returns validated answers once in a read-only chat", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "officedex-questions-"));
  const events = [], requests = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const end = Promise.withResolvers();
  const audience = { question: "Audience?", options: [{ label: "Board", recommended: true, description: "Short" }, "Team"] };
  const sessions = createSessions(dir, {
    onEvent(event) {
      if (event.type === "gate.requested") gates[events.filter(e => e.type === event.type).length].resolve(event.payload);
      if (event.type === "turn.end") end.resolve(event.payload);
      events.push(event);
    },
    async complete(request) {
      requests.push(request);
      return requests.length === 1 ? { text: "", calls: [
        { callId: "one", name: "ask_question", args: { questions: [audience] } },
        { callId: "two", name: "ask_question", args: { questions: [
          { question: "Metrics?", options: ["Sales", "Cost"], is_multi_select: true }, audience,
        ] } },
      ] } : { text: "Aligned." };
    },
  });
  t.after(async () => { await sessions.close(); await rm(dir, { recursive: true, force: true }); });
  const post = (suffix, body) => sessions.route({ method: "POST", pathname: `/v1/sessions${suffix}`, body });
  const { body: { id } } = await post("", { title: "Scope", folderId: "local" });
  const answer = (gate, data) => post(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: gate.gateId, ...data });
  await post(`/${id}/turns`, { messageId: "user", text: "Read only, do not edit. Discuss the report." });
  const first = await gates[0].promise;
  assert.equal(first.kind, "question");
  assert.equal(first.question.options[0].recommended, true);
  assert.equal(requests[0].tools.find(tool => tool.name === "ask_question").parameters.properties.questions.maxItems, 6);
  assert.equal(events.filter(e => e.type === "gate.requested").length, 1);
  await answer(first, { optionId: first.question.options[0].id });
  const second = await gates[1].promise;
  const [metrics, audienceItem] = second.question.items;
  assert.equal(metrics.multiSelect, true);
  const rows = [{ id: metrics.id, optionIds: metrics.options.map(o => o.id), text: "Margin" },
    { id: audienceItem.id, optionIds: [], text: "A".repeat(500) }];
  for (const invalid of ["plain", "[]", JSON.stringify([rows[0], { ...rows[1], optionIds: ["unknown"], text: "" }])]) {
    await assert.rejects(answer(second, { text: invalid }), { status: 400 });
  }
  assert.equal(events.filter(e => e.type === "gate.resolved").length, 1);
  await answer(second, { text: JSON.stringify(rows) });
  assert.equal((await end.promise).outcome, "completed");
  assert.equal(events.filter(e => e.type === "gate.resolved").length, 2);
  assert.equal(requests[1].messages.filter(m => m.role === "user").length, 1);
  assert.deepEqual(requests[1].messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content).answers), [
    [{ question: "Audience?", selected: ["Board"] }],
    [{ question: "Metrics?", selected: ["Sales", "Cost"], text: "Margin" },
      { question: "Audience?", selected: [], text: rows[1].text }],
  ]);
});

test("a Word turn publishes a disclaimed draft when all web sources are unavailable", { timeout: 5_000 }, async t => {
  const userData = await mkdtemp(path.join(tmpdir(), "officedex-unverified-draft-"));
  const ended = Promise.withResolvers();
  const events = [];
  const text = "Historical context only. Live sources were unavailable.";
  const drafts = [];
  const sessions = createSessions(userData, {
    agentCapabilities: createGeneralCapabilities({ fetchImpl: async () => new Response(null, { status: 403 }) }),
    async complete({ messages, requestId, tools }) {
      if (requestId.endsWith(":language")) return { text: "en en" };
      assert.ok(!tools.some(tool => tool.name === "office_create_document"));
      assert.match(messages[0].content, /unverified=true/);
      const tool = messages.findLast(message => message.role === "tool");
      if (!tool) return { text: "", calls: [
        { callId: "source", name: "web_fetch", args: { url: "https://93.184.216.34/announcement" } },
      ] };
      if (tool.callId === "source") {
        assert.equal(JSON.parse(tool.content).unavailable, true);
        return { text: "", calls: [{ callId: "draft", name: "write_draft_paragraph", args: {
          id: "context", title: "Update", section: "Background", text, unverified: true,
        } }] };
      }
      assert.equal(tool.content, "Saved");
      return { text: "Draft ready." };
    },
    generate: Object.assign(async ({ draftPayload, validateDraft }) => {
      validateDraft();
      drafts.push(draftPayload);
      return { artifact: { id: "doc", name: "Update.docx", path: "/draft.docx" }, announce() {} };
    }, { supportsWordDraft: true }),
    onEvent(event) {
      events.push(event);
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
  });
  t.after(async () => {
    await sessions.close();
    await rm(userData, { recursive: true, force: true });
  });
  const { body } = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { title: "Update", folderId: "local" } });
  await sessions.route({ method: "POST", pathname: `/v1/sessions/${body.id}/turns`, body: {
    messageId: "latest", text: "Summarize the latest official update", generation: { kind: "document", documentType: "docx" },
  } });
  const end = await ended.promise;
  assert.equal(end.outcome, "completed", end.error);
  assert.deepEqual(drafts, [{ title: "Update", sections: [{ heading: "Background", level: 1, paragraphs: [text] }] }]);
  assert.ok(events.some(event => event.type === "artifact.changed"));
});

const officeTool = "office_create_document";
const workbook = { ...file, name: "Sales.xlsx", type: "sheet" };
const brief = { documentType: "xlsx", prompt: "Sales: Jan 10, Feb 20. Total = SUM(B2:B3)." };

test("read-only workbook context reaches a new presentation without becoming an edit target", async t => {
  const source = { ...workbook, path: path.resolve(import.meta.dirname, "../../../e2e/fixtures/qa26/original.xlsx") };
  const contextFiles = [{ id: source.id, folderId: source.folderId }];
  const result = await officeTurn(t, [], { source, input: {
    contextFiles, generation: { kind: "pptx", documentType: "pptx" },
  } });
  assert.equal(result.generations.length, 1);
  assert.equal(result.generations[0].options.documentType, "pptx");
  assert.match(result.generations[0].prompt, /B4: =SUM\(B2:B3\)/);
  assert.equal(result.generations[0].options.appendFileId, undefined);
  const chat = await officeTurn(t, [], { source, input: { contextFiles } });
  assert.ok(!chat.requests[0].tools.some(tool => tool.name === "workbook_write_cells"));
  assert.ok(chat.requests[0].messages.some(message => message.content.includes("B2: 15")));
});

async function officeTurn(t, args, { input, source = workbook, unavailable, fail, agentCapabilities } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "officedex-office-tool-"));
  const events = [], requests = [], generations = [], announcements = [];
  const end = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const sessions = createSessions(dir, {
    agentCapabilities,
    findFile: id => id === source.id ? source : undefined,
    onEvent(event) {
      events.push(event);
      if (event.type === "turn.end") end.resolve(event.payload);
      if (event.type === "gate.requested") gate.resolve(event.payload);
    },
    async complete(request) {
      if (request.requestId.endsWith(":language")) return { text: "zh en" };
      requests.push(request);
      return requests.length === 1 ? { text: "", calls: args.map((args, i) =>
        ({ name: officeTool, callId: `create${i}`, args })) } : { text: "Final model summary" };
    },
    generate: unavailable ? undefined : Object.assign(async request => {
      generations.push(request);
      request.onProgress({ step: "generate_llm", status: "running" });
      if (fail) throw new Error("Generation failed");
      const { documentType, appendFileId } = request.options;
      const name = appendFileId ? source.name : `Output.${documentType}`;
      const artifact = { id: appendFileId ?? documentType, name, path: `/project/${name}` };
      return { artifact, imageCreditsExhausted: documentType === "pptx", announce() {
        announcements.push(events.at(-1).payload.fileId);
      } };
    }, { supportsWordDraft: true }),
  });
  t.after(async () => {
    await sessions.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (suffix, body) => sessions.route({ method: "POST", pathname: `/v1/sessions${suffix}`, body });
  const { body: { id } } = await post("", { title: "Office", folderId: "local" });
  await post(`/${id}/turns`, { messageId: "user", text: "把上面的内容做成 Excel", approvalMode: "ask", ...input });
  const first = await Promise.race([gate.promise, end.promise]);
  return { first, events, requests, generations, announcements, async resolve(optionId) {
    await post(`/${id}/gates/${encodeURIComponent(first.gateId)}/resolve`, { messageId: "decision", optionId });
    return end.promise;
  } };
}

test("office_create_document publishes all formats in one batch and returns receipts to the model", { timeout: 5000 }, async t => {
  const calls = [{ ...brief, fileName: "Sales" }, { documentType: "docx", prompt: "Report: Jan 10" },
    { documentType: "pptx", prompt: "Sales deck: Jan 10", slideCount: 3, includeImages: true, enableWebSearch: false }];
  const run = await officeTurn(t, calls, { input: { text: "Please make an example of each Office format", mentions: [file.id] } });
  assert.equal(run.first.outcome, "completed", run.first.error);
  const [initial, final] = run.requests;
  const tool = initial.tools.find(item => item.name === officeTool);
  assert.deepEqual(tool.parameters.required, ["documentType", "prompt"]);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.properties.documentType.enum, ["xlsx", "docx", "pptx"]);
  assert.match(initial.messages[0].content, /office_create_document.*cannot access chat history/);
  assert.doesNotMatch(initial.messages[0].content, /aippt-jssdk-/);
  assert.match(initial.messages[0].content, /ask_question.*recommended: true/);
  assert.equal(run.generations.length, calls.length);
  for (const [i, { prompt, ...fields }] of calls.entries()) {
    const request = run.generations[i];
    assert.deepEqual(request.options, { ...fields, kind: i === 2 ? "pptx" : "document", generationMode: "fast" });
    assert.equal(request.prompt, prompt);
    assert.equal(request.outputLanguage, "English");
    assert.equal(request.folderId, "local");
    assert.equal(request.draftPayload, undefined);
  }
  const steps = run.events.filter(e => e.type === "step.start").map(e => e.payload.stepId);
  assert.equal(new Set(steps).size, steps.length);
  assert.ok(run.events.filter(e => e.type === "step.end").every(e => steps.includes(e.payload.stepId)));
  assert.ok(steps.every(id => !id.includes("undefined") && run.events.some(e => e.type === "step.end" && e.payload.stepId === id)));
  const ids = ["xlsx", "docx", "pptx"];
  assert.deepEqual(run.events.filter(e => e.type === "artifact.changed").map(e => e.payload.fileId), ids);
  assert.deepEqual(run.announcements, ids);
  assert.deepEqual(final.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content)), ids.map(documentType => ({
    status: "created", documentType, fileId: documentType, name: `Output.${documentType}`, path: `/project/Output.${documentType}`,
    ...(documentType === "pptx" && { imageCreditsExhausted: true }),
  })));
  assert.equal(run.events.findLast(e => e.type === "assistant.message").payload.text, "Final model summary");
});

test("office_create_document allows a copy and forwards explicitly selected skills", async t => {
  const run = await officeTurn(t, [brief], {
    input: { text: "保留原件，生成一份新的 Excel 副本", skillNames: ["sales"], attachments: [{ fileId: file.id, name: workbook.name }] },
    agentCapabilities: { ...createGeneralCapabilities(), selectedInstructions: names => names.map(name => `${name} workflow`) },
  });
  assert.equal(run.first.outcome, "completed", run.first.error);
  assert.ok(run.generations[0].prompt.startsWith(brief.prompt));
  assert.match(run.generations[0].prompt, /sales workflow/);
  assert.equal(run.generations[0].options.appendFileId, undefined);
});

test("office_create_document is hidden and refused when unavailable or read-only", async t => {
  for (const unavailable of [true, false]) {
    const run = await officeTurn(t, [brief], { unavailable, input: { text: unavailable ? "Create a file" : "只读" } });
    assert.ok(!run.requests[0].tools.some(tool => tool.name === officeTool));
    assert.equal(run.first.outcome, "failed");
    assert.equal(run.first.error, unavailable ? "Generation is unavailable." : "This request does not permit creating or modifying documents.");
    assert.equal(run.generations.length, 0);
  }
});

test("office_create_document gates explicit review even in full mode for new and existing files", { timeout: 5000 }, async t => {
  for (const append of [true, false]) {
    const args = append ? { ...brief, appendFileId: file.id } : { ...brief, fileName: "Copy.xlsx" };
    const run = await officeTurn(t, [args], { input: { text: "先确认再生成", approvalMode: "full" } });
    assert.equal(run.first.kind, "edit_review");
    assert.equal(run.first.question.approvalScope.fileName, append ? workbook.name : args.fileName);
    assert.deepEqual(run.first.question.options.map(o => o.id), ["approve", "reject"]);
    assert.equal(run.generations.length, 0);
    assert.equal((await run.resolve(append ? "reject" : "approve")).outcome, append ? "rejected" : "completed");
    assert.equal(run.generations.length, append ? 0 : 1);
  }
});

test("office_create_document appends with ask/approve-session or directly under auto/full", { timeout: 5000 }, async t => {
  const args = { ...brief, appendFileId: workbook.id };
  for (const approvalMode of ["ask", "auto", "full"]) {
    const run = await officeTurn(t, [args, args], { input: { text: "Add two worksheets", approvalMode } });
    if (approvalMode === "ask") {
      assert.equal(run.first.kind, "edit_review");
      assert.deepEqual(run.first.question.approvalScope, {
        scope: "routine_edits", grantKey: "routine_edits",
        toolName: officeTool, fileName: workbook.name, editSummary: { action: "add_worksheet" },
      });
      assert.equal(run.generations.length, 0);
      assert.equal((await run.resolve("approve-session")).outcome, "completed");
    } else assert.equal(run.first.outcome, "completed");
    assert.equal(run.generations.length, 2);
    assert.equal(run.generations[0].options.appendFileId, workbook.id);
    const result = JSON.parse(run.requests[1].messages.find(m => m.role === "tool").content);
    assert.equal(result.status, "updated");
    assert.equal(result.fileId, workbook.id);
  }
});

test("office_create_document rejects invalid arguments and unsafe appends before approval", async t => {
  const append = { appendFileId: workbook.id };
  for (const [fields, options] of [
    [{ prompt: " " }], [{ prompt: "x".repeat(64001) }], [{ documentType: "pdf" }], [{ extra: true }],
    ...["../bad", "bad.", " bad", "bad\nname", "a".repeat(81), "📄".repeat(70)].map(fileName => [{ fileName }]),
    [{ slideCount: 2 }], [{ includeImages: false }], [{ enableWebSearch: true }], [{ appendFileId: "" }],
    [{ documentType: "pptx", slideCount: 31 }], [{ documentType: "pptx", includeImages: "true" }],
    [{ ...append, documentType: "docx" }], [{ appendFileId: "unknown" }],
    [append, { input: { text: "保留原件，生成一份新的 Excel 副本" } }],
    [append, { source: file }], [append, { source: { ...workbook, folderId: "other" } }],
    [append, { source: { ...workbook, missing: true } }],
  ]) {
    const run = await officeTurn(t, [{ ...brief, ...fields }], options);
    assert.equal(run.first.outcome, "failed");
    assert.equal(run.generations.length, 0);
    assert.ok(!run.events.some(e => e.type === "tool.call" || e.type === "gate.requested"));
  }
});

test("office_create_document returns engine failure to the model without publishing", async t => {
  const run = await officeTurn(t, [brief], { fail: true });
  assert.equal(run.first.outcome, "completed");
  assert.equal(run.requests[1].messages.find(m => m.role === "tool").content, "Generation failed");
  assert.ok(!run.events.some(e => e.type === "artifact.changed"));
});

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

for (const scenario of ["recover", "mixed", "streak", "cancel"]) {
  test(`grouped slide inspection failures: ${scenario}`, { timeout: 5000 }, async t => {
    const deck = { ...file, name: "Slides.pptx", type: "slides" };
    const calls = ["missing", "retry", "last"].map(shapeId => ({
      callId: shapeId, name: "presentation_inspect", args: { slideId: "slide-1", shapeId, textOnly: true },
    }));
    if (scenario === "mixed") calls.push({ callId: "write", name: "presentation_undo", args: {} });
    const requests = [];
    const host = await start(t, async request => {
      requests.push(request);
      return requests.length === 1 ? { text: "", calls } : { text: "The title is present." };
    }, { findFile: () => deck });
    const { id } = await host.request("", { title: "Slides", folderId: "local", documentType: "pptx" });
    const editor = await host.open(id);
    await host.request(`/${id}/turns`, { messageId: "question", approvalMode: "auto",
      text: scenario === "mixed" ? "Inspect, then undo" : "Is this deck missing specific changes?",
      reference: { fileId: deck.id, label: "Slide 1", text: "" } });
    for (const [index, call] of calls.slice(0, 3).entries()) {
      const request = await editor.waitFor(msg => msg.tool === "presentation.inspect" && msg.args.shapeId === call.callId);
      assert.notEqual(request.callId, call.callId);
      if (scenario === "cancel") {
        const { payload } = await editor.event("turn.start");
        await host.request(`/${id}/turns/${payload.turnId}/cancel`, {});
        break;
      }
      const result = index === 0 ? { inspectionError: "shape_not_found", detail: "private" }
        : scenario === "streak" ? { inspectionError: "private" } : { slides: [{ title: "Title" }] };
      editor.send({ type: "client_tool.result", callId: request.callId, ...(index === 1
        ? { ok: false, error: { code: "editor-tool-failed", message: "private" } } : { ok: true, result }) });
    }
    const end = (await editor.event("turn.end")).payload;
    assert.ok(!editor.messages.some(msg => msg.tool === "presentation.undo"));
    if (scenario === "recover") {
      assert.equal(end.outcome, "completed", end.error);
      const results = requests[1].messages.filter(m => m.role === "tool").map(m => m.content);
      assert.match(results[0], /Shape not found/);
      assert.match(results[1], /Editor read failed/);
      assert.match(results[2], /Title/);
      assert.doesNotMatch(results.join(" "), /private/);
    } else if (scenario === "cancel") {
      assert.equal(end.outcome, "stopped");
      assert.equal(editor.messages.filter(msg => msg.tool === "presentation.inspect").length, 1);
    } else {
      assert.equal(end.outcome, "failed");
      assert.match(end.error, scenario === "mixed" ? /A tool in this batch failed/ : /3 consecutive times/);
      assert.doesNotMatch(end.error, /private/);
    }
  });
}

test("a worksheet write binds the approved range to the inspected editor state", { timeout: 5000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  const args = { sheet_name: "Sales", start_row: 8, start_column: 6, values: [[20]] };
  let turns = 0;
  const host = await start(t, async () => ++turns === 1 ? { text: "", calls: [
    { name: "workbook_write_cells", callId: "edit", args },
  ] } : { text: "Saved" }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, { messageId: "edit", text: "Set G9 to 20",
    reference: { fileId: sheet.id, label: "Sales!C13", text: "customer" } });
  const review = await editor.waitFor(msg => msg.tool === "workbook.review_write");
  editor.send({ type: "client_tool.result", callId: review.callId, ok: true,
    result: { target: "Sales!G9", cells: 1, formulas: 0, identifiers: 0, examples: ["G9: 12 → 20"] } });
  const { payload: gate } = await editor.event("gate.requested");
  assert.match(gate.question.text, /Sales!G9/);
  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "approve", optionId: "approve" });
  const edit = await editor.waitFor(msg => msg.tool === "workbook.write_cells");
  assert.deepEqual(edit.args, { ...args, review_id: review.args.review_id });
  editor.send({ type: "client_tool.result", callId: edit.callId, ok: true, result: { saved: true, result: { written: 1 } } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});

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
    assert.deepEqual(tools.map(tool => tool.name), ["word_readSelection", "word_readContext", "word_replaceSelection", "word_replaceExact", "ask_question", "office_create_document"]);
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
    assert.deepEqual(requests[0].tools.map(tool => tool.name), ["word_readSelection", "word_readContext", "word_replaceSelection", "word_replaceExact", "ask_question"]);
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
      assert.deepEqual(request.tools.map(tool => tool.name), ["word_readSelection", "word_readContext", "ask_question"]);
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

test("auto mode runs routine editor writes and formatting directly without pausing for approval", { timeout: 5_000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  const writeArgs = { sheet_name: "Sales", start_row: 28, start_column: 0, values: [["Average", 12.5]] };
  const formatArgs = {
    sheet_id: "AXNiC",
    range: { start_row: 28, start_column: 6, row_count: 1, column_count: 1 },
    style: { number_format: "number", precision: 2, align: "right" },
  };
  let turns = 0;
  const host = await start(t, async () => {
    turns++;
    if (turns === 1) return { text: "", calls: [{ callId: "write-row", name: "workbook_write_cells", args: writeArgs }] };
    if (turns === 2) return { text: "", calls: [{ callId: "fmt-cell", name: "workbook_format_cells", args: formatArgs }] };
    return { text: "Added average row and formatted cell." };
  }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, {
    messageId: "auto-routine", text: "Add an average row and format it", approvalMode: "auto", mentions: [sheet.id],
  });

  const writeCmd = await editor.waitFor(msg => msg.tool === "workbook.write_cells");
  assert.deepEqual(writeCmd.args, writeArgs);
  assert.equal("review_id" in writeCmd.args, false);
  editor.send({ type: "client_tool.result", callId: writeCmd.callId, ok: true, result: { saved: true, result: { written: 2 } } });

  const formatCmd = await editor.waitFor(msg => msg.tool === "workbook.format_cells");
  assert.deepEqual(formatCmd.args, formatArgs);
  editor.send({ type: "client_tool.result", callId: formatCmd.callId, ok: true, result: { saved: true } });

  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
  assert.equal(editor.messages.some(msg => msg.event?.type === "gate.requested"), false);
  assert.equal(editor.messages.some(msg => msg.tool === "workbook.review_write"), false);
});

test("auto mode still gates high-risk editor operations without offering turn-level skip", { timeout: 5_000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  let turns = 0;
  const host = await start(t, async () => {
    turns++;
    if (turns === 1) {
      return { text: "", calls: [{
        callId: "del-rows", name: "sheet_editRows", args: { action: "delete", index: 11, count: 4 },
      }] };
    }
    return { text: "Deleted rows." };
  }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, {
    messageId: "auto-delete", text: "Delete rows 12 to 15", approvalMode: "auto", mentions: [sheet.id],
  });

  const { payload: gate } = await editor.event("gate.requested");
  assert.equal(gate.kind, "edit_review");
  assert.equal(gate.question.approvalScope?.highRisk, true);
  assert.deepEqual(gate.question.approvalScope?.editSummary, { action: "delete_rows", startIndex: 12, count: 4 });
  assert.deepEqual(gate.question.options.map(option => option.id), ["approve", "reject"]);

  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "approve-del", optionId: "approve" });
  const cmd = await editor.waitFor(msg => msg.tool === "sheet.editRows");
  editor.send({ type: "client_tool.result", callId: cmd.callId, ok: true, result: { saved: true } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});

test("auto mode gates formula replacement and bulk writes over 50 cells", { timeout: 5_000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  const bulkValues = Array.from({ length: 51 }, (_, i) => [i + 1]);
  let turns = 0;
  const host = await start(t, async () => {
    turns++;
    if (turns === 1) {
      return { text: "", calls: [{
        callId: "bulk", name: "workbook_write_cells",
        args: { sheet_name: "Sales", start_row: 0, start_column: 0, values: bulkValues },
      }] };
    }
    return { text: "Done" };
  }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, {
    messageId: "auto-bulk", text: "Fill 51 rows", approvalMode: "auto", mentions: [sheet.id],
  });

  const review = await editor.waitFor(msg => msg.tool === "workbook.review_write");
  editor.send({ type: "client_tool.result", callId: review.callId, ok: true,
    result: { target: "Sales!A1:A51", cells: 51, formulas: 0, identifiers: 0, examples: ["A1: (blank) → 1"] } });
  const { payload: gate } = await editor.event("gate.requested");
  assert.equal(gate.question.approvalScope?.highRisk, true);
  assert.equal(gate.question.approvalScope?.editSummary?.cells, 51);
  assert.deepEqual(gate.question.options.map(option => option.id), ["approve", "reject"]);

  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "ok", optionId: "approve" });
  const writeCmd = await editor.waitFor(msg => msg.tool === "workbook.write_cells");
  assert.equal(writeCmd.args.review_id, review.args.review_id);
  editor.send({ type: "client_tool.result", callId: writeCmd.callId, ok: true, result: { saved: true, result: { written: 51 } } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});

test("ask mode offers chat approval for routine edits, skips later routine edits, and still gates high-risk edits", { timeout: 5_000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  const formatArgs = {
    sheet_id: "AXNiC",
    range: { start_row: 28, start_column: 6, row_count: 1, column_count: 1 },
    style: { number_format: "number", precision: 2, align: "right" },
  };
  const writeArgs = { sheet_name: "Sales", start_row: 28, start_column: 0, values: [["Average"]] };
  const deleteArgs = { action: "delete", index: 0, count: 2 };
  let turns = 0;
  const host = await start(t, async () => {
    turns++;
    if (turns === 1) return { text: "", calls: [{ callId: "fmt-1", name: "workbook_format_cells", args: formatArgs }] };
    if (turns === 2) return { text: "", calls: [{ callId: "write-2", name: "workbook_write_cells", args: writeArgs }] };
    if (turns === 3) return { text: "", calls: [{ callId: "del-3", name: "sheet_editRows", args: deleteArgs }] };
    return { text: "All done" };
  }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, {
    messageId: "ask-turn", text: "Format, write, then delete", approvalMode: "ask", mentions: [sheet.id],
  });

  const { payload: firstGate } = await editor.event("gate.requested");
  assert.equal(firstGate.kind, "edit_review");
  assert.equal(firstGate.question.approvalScope?.target, "G29");
  assert.deepEqual(firstGate.question.options.map(option => option.id), ["approve", "approve-session", "reject"]);

  await host.request(`/${id}/gates/${encodeURIComponent(firstGate.gateId)}/resolve`, {
    messageId: "allow-session", optionId: "approve-session",
  });
  const fmtCmd = await editor.waitFor(msg => msg.tool === "workbook.format_cells");
  editor.send({ type: "client_tool.result", callId: fmtCmd.callId, ok: true, result: { saved: true } });

  // Second routine edit runs directly without another gate or review_write.
  const writeCmd = await editor.waitFor(msg => msg.tool === "workbook.write_cells");
  assert.equal("review_id" in writeCmd.args, false);
  editor.send({ type: "client_tool.result", callId: writeCmd.callId, ok: true, result: { saved: true, result: { written: 1 } } });

  // Deleting rows still requires one-time approval.
  const secondGate = await editor.waitFor(msg =>
    msg.event?.type === "gate.requested" && msg.event.payload.gateId !== firstGate.gateId);
  assert.equal(secondGate.event.payload.question.approvalScope?.highRisk, true);
  assert.deepEqual(secondGate.event.payload.question.options.map(option => option.id), ["approve", "reject"]);

  await host.request(`/${id}/gates/${encodeURIComponent(secondGate.event.payload.gateId)}/resolve`, {
    messageId: "approve-del", optionId: "approve",
  });
  const delCmd = await editor.waitFor(msg => msg.tool === "sheet.editRows");
  editor.send({ type: "client_tool.result", callId: delCmd.callId, ok: true, result: { saved: true } });

  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});

test("auto mode still gates routine edits when the user explicitly asks to confirm first", { timeout: 5_000 }, async t => {
  const sheet = { ...file, name: "Sales.xlsx", type: "sheet" };
  const formatArgs = {
    sheet_id: "AXNiC",
    range: { start_row: 28, start_column: 6, row_count: 1, column_count: 1 },
    style: { number_format: "number", precision: 2, align: "right" },
  };
  let turns = 0;
  const host = await start(t, async () => {
    turns++;
    if (turns === 1) return { text: "", calls: [{ callId: "fmt-confirm", name: "workbook_format_cells", args: formatArgs }] };
    return { text: "Formatted." };
  }, { findFile: () => sheet });
  const { id } = await host.request("", { title: "Sales", folderId: "local", documentType: "xlsx" });
  const editor = await host.open(id);
  await host.request(`/${id}/turns`, {
    messageId: "auto-explicit-review", text: "Format G29, but review before applying", approvalMode: "auto", mentions: [sheet.id],
  });

  const { payload: gate } = await editor.event("gate.requested");
  assert.equal(gate.kind, "edit_review");
  assert.deepEqual(gate.question.options.map(option => option.id), ["approve", "reject"]);
  await host.request(`/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId: "ok", optionId: "approve" });
  const cmd = await editor.waitFor(msg => msg.tool === "workbook.format_cells");
  editor.send({ type: "client_tool.result", callId: cmd.callId, ok: true, result: { saved: true } });
  assert.equal((await editor.event("turn.end")).payload.outcome, "completed");
});
