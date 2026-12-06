import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isReadOnlyEditorTool } from "../../../packages/contracts/src/editor-bridge.ts";
import { projectUiTask } from "../../../packages/harness-core/src/projection.ts";
import { projectQueue, SessionQueue } from "../../../packages/harness-core/src/queue.ts";
import { createSessionDisk } from "../../../packages/harness-core/src/session-disk.ts";
import { removeQueuedMessage, submitSessionInput } from "../../../packages/harness-core/src/session-input.ts";
import { checkSessionId, SessionStore } from "../../../packages/harness-core/src/session-store.ts";
import { createSpillStore } from "../../../packages/harness-core/src/spill.ts";
import { EditorRequests } from "../../../packages/harness-tools/src/editor-requests.ts";
import { isScriptReview } from "./agent-scripts.mjs";
import { createAttachmentEdits } from "./attachment-edits.mjs";
import { createEditorAgent, editorTurnOutcome } from "./editor-agent.mjs";
import { changeParagraph, draftTask, wordPayload } from "./word-draft.mjs";
import { documentId } from "./library.mjs";
import { checkConversationId } from "./session-id.mjs";

const collection = "/v1/sessions";
const journal = "session.v1.jsonl";
const documentTypes = new Set(["docx", "xlsx", "pptx", "report", "img", "gif"]);
const generationTypes = { pptx: ["pptx"], image: ["img"], gif: ["gif"], document: ["docx", "xlsx", "report"] };
const generationGatePrefix = turnId => `${turnId}:generation:`;

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!stat(directory)?.isDirectory()) throw failure(403, "Unsafe session storage directory");
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function routeId(segment, validate) {
  try {
    const id = decodeURIComponent(segment);
    validate(id);
    return id;
  } catch {
    throw failure(400, "Invalid route ID");
  }
}

function checkGateId(id) {
  if (!text(id) || id === "." || id === ".." || /[/\\\x00-\x1f\x7f]/.test(id)) {
    throw new Error("Invalid gate ID");
  }
}

function sessionHeader(body) {
  if (!object(body) || !text(body.title) || !text(body.folderId) ||
      (body.documentType !== undefined && !documentTypes.has(body.documentType))) {
    throw failure(400, "Expected title, folderId and optional documentType");
  }
  return { title: body.title, folderId: body.folderId, documentType: body.documentType };
}

function turnInput(body) {
  if (!object(body) || !text(body.messageId) || typeof body.text !== "string") {
    throw failure(400, "Expected messageId and text");
  }
  const { messageId, text: prompt, mentions, attachments, reference, approvalMode } = body;
  if (approvalMode !== undefined && !["ask", "auto", "full"].includes(approvalMode)) {
    throw failure(400, "Unknown approval mode");
  }
  if ((mentions !== undefined && (!Array.isArray(mentions) || !mentions.every(text))) ||
      (attachments !== undefined && (!Array.isArray(attachments) || !attachments.every(a =>
        object(a) && text(a.fileId) && text(a.name) && (a.mimeType === undefined || text(a.mimeType))))) ||
      (reference !== undefined && (!object(reference) || !text(reference.fileId) ||
        typeof reference.label !== "string" || typeof reference.text !== "string"))) {
    throw failure(400, "Invalid input context");
  }
  if (!text(prompt) && !mentions?.length && !attachments?.length && !reference) {
    throw failure(400, "Expected text or input context");
  }
  return {
    messageId, text: prompt, mentions, ...(approvalMode !== undefined && { approvalMode }),
    attachments: attachments?.map(({ fileId, name, mimeType }) => ({ fileId, name, mimeType })),
    reference: reference && { fileId: reference.fileId, label: reference.label, text: reference.text },
  };
}

function generationInput(value, sessionType) {
  if (!object(value) || typeof value.kind !== "string" || !Object.hasOwn(generationTypes, value.kind)) {
    throw failure(400, "Invalid generation request");
  }
  const formats = generationTypes[value.kind];
  const defaultFormat = formats.length === 1 ? formats[0] : sessionType;
  const format = value.documentType === undefined ? defaultFormat : value.documentType;
  const { kind, templateId, fileName, slideCount, includeImages, enableWebSearch, ratio, size, style, fps, generationMode, baseFileId } = value;
  if (baseFileId !== undefined) documentId(baseFileId);
  if (!formats.includes(format) ||
      Object.keys(value).some(key => !["kind", "documentType", "templateId", "fileName", "slideCount", "includeImages",
        "enableWebSearch", "ratio", "size", "style", "fps", "generationMode", "baseFileId"].includes(key)) ||
      (baseFileId !== undefined && kind !== "image") ||
      (generationMode !== undefined && (!["pptx", "document"].includes(kind) || !["fast", "plan"].includes(generationMode))) ||
      (templateId !== undefined && (kind !== "pptx" || typeof templateId !== "string" || !/^tpl-[a-z0-9][a-z0-9-]{0,122}$/.test(templateId))) ||
      (fileName !== undefined && (!text(fileName) || fileName !== fileName.trim() || [...fileName].length > 80 || Buffer.byteLength(fileName) > 255 ||
        fileName.endsWith(".") || /[/\\:*?"<>|\x00-\x1f\x7f]/.test(fileName))) ||
      (slideCount !== undefined && (kind !== "pptx" || !Number.isSafeInteger(slideCount) || slideCount < 1 || slideCount > 30)) ||
      (includeImages !== undefined && (kind !== "pptx" || typeof includeImages !== "boolean")) ||
      (enableWebSearch !== undefined && (kind !== "pptx" || typeof enableWebSearch !== "boolean")) ||
      ([ratio, size, style].some(item => item !== undefined) && kind !== "image") ||
      (ratio !== undefined && !["square", "portrait", "landscape"].includes(ratio)) ||
      (size !== undefined && (typeof size !== "string" || !/^\d{3,4}x\d{3,4}$/.test(size) ||
        !size.split("x").every(side => Number(side) >= 256 && Number(side) <= 4096))) ||
      (style !== undefined && (typeof style !== "string" || [...style].length > 64 || /[\x00-\x1f\x7f]/.test(style))) ||
      (fps !== undefined && (kind !== "gif" || !Number.isInteger(fps) || fps < 4 || fps > 24))) {
    throw failure(400, "Invalid generation request");
  }
  return { kind, documentType: format, templateId, fileName, slideCount, includeImages, enableWebSearch, ratio, size, style, fps, generationMode, baseFileId };
}

function gateInput(body, gateId) {
  if (!object(body) || !text(body.messageId)) throw failure(400, "Expected messageId");
  const { messageId, text: answer = "", optionId, outline } = body;
  if (typeof answer !== "string" || (optionId !== undefined && !text(optionId)) || (!text(answer) && !optionId)) {
    throw failure(400, "Expected an option or answer text");
  }
  if (outline !== undefined && (optionId !== "approve" || !Array.isArray(outline) || !outline.every(page =>
    object(page) && Number.isSafeInteger(page.slide) && page.slide > 0 && text(page.title)) ||
    new Set(outline.map(page => page.slide)).size !== outline.length)) {
    throw failure(400, "Invalid outline approval");
  }
  return { messageId, gateId, text: answer, optionId, outline: outline?.map(({ slide, title }) => ({ slide, title })) };
}

function summary(task, id, updatedAt) {
  const { conversationId, folderId, title, status, phase, outcome } = task;
  return { id, conversationId, folderId, title, status, phase, updatedAt, ...(outcome && { outcome }) };
}

function individualSummaries(events) {
  const messages = new Map();
  const runs = new Map();
  for (const event of events) {
    if (event.type === "user.message" && !messages.has(event.payload.messageId)) {
      messages.set(event.payload.messageId, event);
    } else if (event.type === "turn.start") {
      runs.set(event.payload.turnId, [event]);
    } else if ("turnId" in event.payload) {
      runs.get(event.payload.turnId)?.push(event);
    }
  }
  if (!runs.size) return [summary(projectUiTask(events), events[0].sessionId, events.at(-1).at)];
  return Array.from(runs.values(), run => {
    const history = new Set();
    // Retry projection needs the prior runs' batch and outline state.
    for (let attempt = run; attempt && !history.has(attempt[0]);) {
      const { messageId, retryOf } = attempt[0].payload;
      const input = messages.get(messageId);
      if (input) history.add(input);
      for (const event of attempt) history.add(event);
      const previous = runs.get(retryOf);
      attempt = previous?.[0].seq < attempt[0].seq ? previous : undefined;
    }
    const task = projectUiTask([events[0], ...Array.from(history).sort((a, b) => a.seq - b.seq)]);
    return summary(task, task.id, run.at(-1).at);
  });
}

export function createSessions(userData, { onEvent, publish, complete, findFile, generate, baseImageTaskId, agentFiles, agentScripts, agentMcp,
  withCleanAttachmentSource } = {}) {
  ensureDirectory(userData);
  const versioned = path.join(fs.realpathSync(userData), "v2");
  ensureDirectory(versioned);
  const root = path.join(versioned, "sessions");
  ensureDirectory(root);
  const attachmentEdits = createAttachmentEdits(path.join(versioned, "attachment-edits"), findFile, withCleanAttachmentSource);
  const disk = createSessionDisk(root, fs, DatabaseSync);
  const queues = new Map();
  const agents = new Map();
  const jobs = new Set();
  const resumeRequests = new Set();
  const generationReviews = new Map();
  const shutdown = new AbortController();

  const store = new class extends SessionStore {
    append(id, input, expectedSeq) {
      if (input.type === "turn.start") {
        const events = this.read(id);
        const prior = projectUiTask(events);
        const message = events.find(e => e.type === "user.message" && e.payload.messageId === input.payload.messageId)?.payload;
        if (prior.networkDeclined && prior.documentType === "docx" && !message?.generation && !message?.attachments?.length &&
            !message?.reference && !message?.mentions?.length) {
          input = { ...input, payload: { ...input.payload, documentType: "docx", resumeDraftOf: prior.id } };
        }
      }
      if (baseImageTaskId && input.type === "turn.start" && input.payload.documentType === "img") {
        const events = this.read(id);
        const generation = events.find(event => event.type === "user.message" &&
          event.payload.messageId === input.payload.messageId)?.payload.generation;
        if (generation?.kind === "image" && generation.baseFileId) {
          const baseTaskId = baseImageTaskId(generation.baseFileId, events[0].payload.folderId);
          if (baseTaskId) input = { ...input, payload: { ...input.payload, baseTaskId } };
        }
      }
      if (complete && input.type === "turn.end" && ["completed", "failed"].includes(input.payload.outcome)) {
        const edit = editorTurnOutcome(this.read(id), input.payload.turnId);
        if (edit?.status === "unsaved") {
          input = { ...input, payload: { ...input.payload, outcome: "failed", error: edit.reason, edit } };
        } else if (edit && input.payload.outcome === "completed") {
          if (edit.status === "saved" && attachmentEdits.metadata(edit.suggestion.id)) edit.suggestion.undoable = true;
          input = { ...input, payload: { ...input.payload, edit } };
        }
      }
      let event;
      try {
        event = super.append(id, input, expectedSeq);
      } catch (error) {
        if (error.message === "Session revision conflict") throw failure(409, error.message);
        throw error;
      }
      // A failed live notification can be recovered by replaying the journal.
      try { onEvent?.(event); } catch {}
      return event;
    }
  }(disk);

  const dispatcher = new EditorRequests(publish, (id, input) => store.append(id, input));

  async function requestGenerationInput(id, turnId, { kind, question, outline }, signal) {
    signal.throwIfAborted();
    const events = store.read(id);
    const queue = projectQueue(events);
    if (!queue.active.has(turnId) || queue.gates.has(turnId)) throw new Error("The generation turn cannot open another review.");
    const gateId = `${generationGatePrefix(turnId)}${randomUUID()}`;
    const { promise, resolve, reject } = Promise.withResolvers();
    const abort = () => reject(signal.reason);
    generationReviews.set(gateId, { id, turnId, signal, resolve });
    signal.addEventListener("abort", abort, { once: true });
    try {
      store.append(id, { type: "gate.requested", payload: {
        turnId, gateId, kind, question: { ...question, id: gateId }, outline,
      } }, events.length);
      return await promise;
    } finally {
      signal.removeEventListener("abort", abort);
      generationReviews.delete(gateId);
    }
  }

  function readEvents(id) {
    checkConversationId(id);
    const dir = path.join(root, id);
    // SessionStore opens with a+, so check for a journal before reading.
    if (!stat(dir)?.isDirectory() || !stat(path.join(dir, journal))?.isFile()) return [];
    return store.read(id);
  }

  function queueFor(id, events) {
    let queue = queues.get(id);
    if (!queue) {
      queue = new SessionQueue(events);
      queues.set(id, queue);
    }
    return queue;
  }

  function agentFor(id) {
    let agent = agents.get(id);
    if (!agent) {
      agent = createEditorAgent({ store, sessionId: id, complete, findFile, dispatcher, attachmentEdits, generate, requestGenerationInput, agentFiles, agentScripts, agentMcp,
        spill: createSpillStore(path.join(root, id), fs.promises), shutdown: shutdown.signal });
      agents.set(id, agent);
    }
    return agent;
  }

  function run(id, agent, resumeTurnId, action = "live") {
    if (shutdown.signal.aborted) return;
    const job = Promise.resolve().then(() => {
      if (shutdown.signal.aborted) return;
      const documentType = readEvents(id)[0].payload.documentType;
      return resumeTurnId ? agent.resume(resumeTurnId)
        : agent.start(randomUUID(), message => message.generation?.documentType ??
          (documentType === "img" ? undefined : documentType), action);
    });
    jobs.add(job);
    void job.then(outcome => {
      if (outcome === "completed" || outcome === "failed") run(id, agent);
      if (outcome === "paused") {
        const turn = projectUiTask(readEvents(id));
        if (resumeRequests.delete(turn.id) && turn.status === "paused") run(id, agent, turn.id);
      } else if (resumeTurnId && outcome !== "busy") {
        resumeRequests.delete(resumeTurnId);
      }
    }).catch(error => {
      console.error("Unable to advance session", error.message);
    }).finally(() => jobs.delete(job));
  }

  function list(searchParams) {
    const folderId = searchParams?.get("folderId");
    const limitParam = searchParams?.get("limit");
    const individualRuns = searchParams?.get("individualRuns");
    const limit = limitParam == null ? 8 : Number(limitParam);
    if ((limitParam != null && !/^\d+$/.test(limitParam)) || !Number.isSafeInteger(limit) ||
        (individualRuns != null && individualRuns !== "true" && individualRuns !== "false")) {
      throw failure(400, "Invalid session list options");
    }
    if (!limit) return [];
    const rows = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try { checkConversationId(entry.name); } catch { continue; }
      const events = readEvents(entry.name);
      if (!events.length || (folderId != null && events[0].payload.folderId !== folderId)) continue;
      if (individualRuns === "true") {
        for (const row of individualSummaries(events)) rows.push(row);
      } else {
        const task = projectUiTask(events);
        const row = summary(task, entry.name, events.at(-1).at);
        const runTaskIds = events.flatMap(event => event.type === "turn.start" ? [event.payload.turnId] : []);
        rows.push({ ...row, runTaskIds, ...(task.image && { image: task.image }) });
      }
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) ||
      a.conversationId.localeCompare(b.conversationId)).slice(0, limit);
  }

  function submit(id, input, generation) {
    const events = readEvents(id);
    if (!events.length) throw failure(404, "Unknown session");
    const agent = complete || generate ? agentFor(id) : undefined;
    if (!agent) queueFor(id, events);
    const original = events.find(event => event.type === "user.message" && event.payload.messageId === input.messageId);
    if (generation !== undefined) {
      if (!generate) throw failure(503, "Generation is unavailable");
      if (!text(input.text) || input.mentions?.length || input.attachments?.length || input.reference) {
        throw failure(400, "Expected a generation prompt without editor inputs");
      }
      const options = generationInput(generation, events[0].payload.documentType);
      if (original) {
        if (JSON.stringify(original.payload.generation) !== JSON.stringify(options) || original.payload.text !== input.text ||
            original.payload.approvalMode !== input.approvalMode) {
          throw failure(409, "Message ID already used for different input");
        }
        return { status: 202, body: { kind: "accepted", seq: original.seq } };
      }
      if (projectQueue(events).gates.size || events.some(event => event.type === "gate.resolved" && event.payload.replyId === input.messageId)) {
        throw failure(409, "Resolve the pending question before starting generation");
      }
      const event = store.append(id, { type: "user.message", payload: { ...input, generation: options } }, events.length);
      run(id, agent);
      return { status: 202, body: { kind: "accepted", seq: event.seq } };
    }
    if (original?.payload.generation) throw failure(409, "Message ID already used for different input");
    const priorScriptGate = input.gateId && events.find(event => event.type === "gate.requested" &&
      event.payload.gateId === input.gateId && (isScriptReview(event.payload) || event.payload.kind === "mcp_approval"));
    if (priorScriptGate && projectQueue(events).gates.get(priorScriptGate.payload.turnId)?.gateId !== input.gateId) {
      throw failure(409, "This tool review is no longer pending");
    }
    const duplicateReply = events.some(event => event.type === "gate.resolved" && event.payload.replyId === input.messageId);
    if (!original && !duplicateReply) {
      const pending = [...projectQueue(events).gates.values()];
      const gate = input.gateId ? pending.find(item => item.gateId === input.gateId) : pending.length === 1 ? pending[0] : undefined;
      if (gate?.gateId.startsWith(generationGatePrefix(gate.turnId))) {
        const waiting = generationReviews.get(gate.gateId);
        if (!waiting || waiting.signal.aborted) throw failure(409, "Generation was interrupted. Stop this turn before trying again.");
        if (input.text.includes("\0") || (input.outline && (!input.outline.length || input.outline.some(page =>
          !gate.outline?.some(original => original.slide === page.slide) || page.title.includes("\0"))))) {
          throw failure(400, "Invalid generation review answer");
        }
      }
    }
    let result;
    try {
      result = submitSessionInput(store, id, input);
    } catch (error) {
      if (["No matching open gate", "Message ID already used for different input",
        "Message ID already used for a different gate reply", "Outline requires approval"].includes(error.message)) {
        throw failure(409, error.message);
      }
      throw error;
    }
    if (agent && result.kind === "accepted" && result.seq > events.length) {
      const accepted = readEvents(id)[result.seq - 1];
      if (accepted.type === "user.message") run(id, agent);
      if (accepted.type === "gate.resolved") {
        const { gateId, turnId } = accepted.payload;
        const waiting = generationReviews.get(gateId);
        if (waiting?.id === id && waiting.turnId === turnId && !waiting.signal.aborted) {
          waiting.resolve(accepted.payload);
        } else if (events.some(event => event.type === "gate.requested" && event.payload.gateId === gateId &&
          event.payload.turnId === turnId && ["edit_review", "sandbox_escalation", "mcp_approval"].includes(event.payload.kind))) {
          run(id, agent, turnId);
        }
      }
    }
    return { status: result.kind === "accepted" ? 202 : 200, body: result };
  }

  function cancel(id, turnId) {
    const events = readEvents(id);
    const turn = events.filter(event => event.payload.turnId === turnId);
    if (!turn.some(event => event.type === "turn.start")) throw failure(404, "Unknown turn");
    if (turn.some(event => event.type === "turn.end" && event.payload.outcome === "stopped")) {
      return { status: 200, body: { kind: "stopped" } };
    }
    if (!projectQueue(events).active.has(turnId)) throw failure(409, "Turn is not active");
    // The editor cannot retract a dispatched write. Keep the turn alive to record its receipt.
    if (turn.some(event => event.type === "client_tool.requested" && !isReadOnlyEditorTool(event.payload.name))) {
      return { status: 200, body: { kind: "edit-dispatched" } };
    }
    agentFor(id).cancel(turnId);
    return { status: 200, body: { kind: "stopped" } };
  }

  function control(id, turnId, action, body) {
    if (action === "cancel") return cancel(id, turnId);
    const events = readEvents(id);
    const queue = projectQueue(events);
    if (!queue.active.has(turnId)) throw failure(409, "Turn is no longer active.");
    const gate = queue.gates.get(turnId);
    if (gate && !(action === "intervene" && gate.question.options.some(option => option.id === "draft-reviewed"))) {
      throw failure(409, "Resolve the pending question first.");
    }
    const task = projectUiTask(events);
    if (task.id !== turnId) throw failure(409, "Turn is no longer selected");
    const agent = agentFor(id);
    if (action === "intervene") {
      if (task.status === "paused" || !text(body?.text) || body.text.length > 32_000) {
        throw failure(400, "Expected a running turn and an updated requirement.");
      }
      agent.intervene(turnId, body.text.trim());
      if (gate) {
        store.append(id, { type: "gate.resolved", payload: { turnId, gateId: gate.gateId, answer: "", optionId: "draft-superseded" } });
        run(id, agent, turnId);
      }
      return { status: 202, body: { kind: "accepted" } };
    }
    if (action === "pause") {
      resumeRequests.delete(turnId);
      if (task.status !== "paused") agent.pause(turnId);
    } else if (task.status === "paused") {
      if (!resumeRequests.has(turnId)) {
        resumeRequests.add(turnId);
        run(id, agent, turnId);
      }
    } else throw failure(409, "Turn is not paused");
    return { status: 202, body: { kind: "accepted" } };
  }

  return {
    readEvents,
    receiveToolResult: (result, id) => { dispatcher.receive(result, id); },
    async close() {
      shutdown.abort();
      dispatcher.close();
      await Promise.allSettled(jobs);
    },
    /** Inspect dispatch eligibility without claiming a turn. */
    queueAction(id, action = "live", classify) {
      const events = readEvents(id);
      if (!events.length) throw failure(404, "Unknown session");
      return queueFor(id, events).next(events, action, classify);
    },
    async route({ method, pathname, body, searchParams }) {
      const draftRoute = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/draft\/(edit|keep|accept|export)$/.exec(pathname);
      if (draftRoute && method === "POST") {
        const id = routeId(draftRoute[1], checkConversationId);
        const turnId = routeId(draftRoute[2], checkSessionId);
        if (draftRoute[3] === "export") {
          const { task } = draftTask(store, id, turnId);
          if (!generate?.supportsWordDraft || !task.wordDraft?.paragraphs.length) throw failure(409, "No Word draft to export.");
          const result = await generate({ options: { kind: "document", documentType: "docx" }, prompt: task.wordDraft.title,
            sessionId: id, folderId: task.folderId, turnId: randomUUID(), signal: shutdown.signal, draftPayload: wordPayload(task.wordDraft) });
          result.announce();
          return { status: 201, body: { name: result.artifact.name, id: result.artifact.id } };
        }
        if (!body || typeof body !== "object") throw failure(400, "Expected a paragraph decision.");
        changeParagraph(store, id, turnId, body, draftRoute[3]);
        const { task } = draftTask(store, id, turnId);
        if (task.question?.options.some(option => option.id === "draft-reviewed") &&
            !task.wordDraft.paragraphs.some(p => p.proposal !== undefined)) {
          submit(id, { messageId: randomUUID(), gateId: task.question.id, optionId: "draft-reviewed", text: "" });
        }
        return { status: 200, body: { kind: "accepted" } };
      }
      const review = /^\/v1\/sessions\/([^/]+)\/edits\/([^/]+)(?:\/(apply|undo|reject))?$/.exec(pathname);
      if (review) {
        const id = routeId(review[1], checkConversationId);
        const suggestionId = routeId(review[2], checkSessionId);
        const record = attachmentEdits.metadata(suggestionId);
        if (!record || record.sessionId !== id) throw failure(404, "Unknown reviewed edit");
        const events = readEvents(id);
        const completed = events.find(event => event.type === "turn.end" && event.payload.turnId === record.turnId &&
          event.payload.edit?.status === "saved" && event.payload.edit.suggestion.id === suggestionId);
        if (!completed) throw failure(404, "Unknown reviewed edit");
        const action = review[3];
        if (method === "GET" && !action) {
          return { status: 200, body: [{ part: "Document", before: record.find, after: record.text }] };
        }
        if (method !== "POST" || !action) throw failure(405, "Unsupported edit operation");
        const previous = events.findLast(event => event.type === "edit.reviewed" && event.payload.suggestionId === suggestionId);
        const applied = !previous || previous.payload.action === "apply";
        if (previous?.payload.action === "reject") throw failure(409, "The review was rejected");
        if (applied === (action === "apply") && action !== "reject") return { status: 200, body: {} };
        if (applied && action === "reject") throw failure(409, "Undo the edit before rejecting it");
        if (projectQueue(events).active.size) throw failure(409, "Wait for the current turn to finish");
        const finish = replace => {
          const seq = events.at(-1).seq;
          if (readEvents(id).at(-1)?.seq !== seq) throw failure(409, "The conversation changed during review");
          replace?.();
          store.append(id, { type: "edit.reviewed", payload: { turnId: record.turnId, suggestionId, fileId: record.fileId, action } }, seq);
        };
        if (action === "reject") finish();
        else await attachmentEdits.toggle(suggestionId, record, action === "apply", finish);
        return { status: 200, body: {} };
      }
      const queued = /^\/v1\/sessions\/([^/]+)\/queue\/(continue|messages\/([^/]+))$/.exec(pathname);
      if (queued) {
        const id = routeId(queued[1], checkConversationId);
        const events = readEvents(id);
        if (!events.length) throw failure(404, "Unknown session");
        if (method === "DELETE" && queued[3]) {
          if (!removeQueuedMessage(store, id, routeId(queued[3], checkSessionId))) throw failure(409, "Message is no longer queued");
          return { status: 200, body: { kind: "removed" } };
        }
        if (method === "POST" && queued[2] === "continue") {
          const queue = projectQueue(events);
          if (queue.active.size || !queue.pending.length) throw failure(409, "No queued turn can start");
          run(id, agentFor(id), undefined, "continue");
          return { status: 202, body: { kind: "accepted" } };
        }
        throw failure(405, "Unsupported queue operation");
      }
      if (pathname === collection) {
        if (method === "GET") return { status: 200, body: list(searchParams) };
        if (method === "POST") {
          const payload = sessionHeader(body);
          const id = randomUUID();
          const event = store.append(id, { type: "session.created", payload }, 0);
          return { status: 201, body: projectUiTask([event]) };
        }
        return;
      }

      const match = /^\/v1\/sessions\/([^/]+)\/(projection|turns|gates\/([^/]+)\/resolve|turns\/([^/]+)\/(cancel|pause|resume|intervene))$/.exec(pathname);
      if (!match) return;
      const [, sessionSegment, operation, gateSegment, turnSegment, controlAction] = match;
      if (method === "GET" && operation === "projection") {
        const events = readEvents(routeId(sessionSegment, checkConversationId));
        return { status: 200, body: events.length ? projectUiTask(events) : null };
      }
      if (method === "POST" && operation !== "projection") {
        const id = routeId(sessionSegment, checkConversationId);
        if (turnSegment) return control(id, routeId(turnSegment, checkSessionId), controlAction, body);
        const input = operation === "turns" ? turnInput(body) : gateInput(body, routeId(gateSegment, checkGateId));
        return submit(id, input, operation === "turns" ? body.generation : undefined);
      }
    },
  };
}
