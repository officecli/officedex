import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isReadOnlyEditorTool } from "../../../packages/contracts/src/editor-bridge.ts";
import { projectUiTask, sessionFolderId } from "../../../packages/harness-core/src/projection.ts";
import { canSteerQueued, claimedMessage, projectQueue, SessionQueue } from "../../../packages/harness-core/src/queue.ts";
import { createSessionDisk } from "../../../packages/harness-core/src/session-disk.ts";
import { modelConversationTitle } from "./conversation-title.mjs";
import { mutateQueue, removeQueuedMessage, submitSessionInput } from "../../../packages/harness-core/src/session-input.ts";
import { checkSessionId, SessionStore } from "../../../packages/harness-core/src/session-store.ts";
import { createSpillStore } from "../../../packages/harness-core/src/spill.ts";
import { EditorRequests } from "../../../packages/harness-tools/src/editor-requests.ts";
import { isScriptReview } from "./agent-scripts.mjs";
import { questionAnswers } from "./ask-question.mjs";
import { createAttachmentEdits } from "./attachment-edits.mjs";
import { createDocumentReviews } from "./document-reviews.mjs";
import { createEditorAgent, editorTurnOutcome } from "./editor-agent.mjs";
import { validGenerationFileName } from "./generation-options.mjs";
import { changeParagraph, createWordEditors, draftTask, wordPayload } from "./word-draft.mjs";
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
    if (typeof segment !== "string") throw new Error("Expected route ID");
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
  let id;
  if (body.id !== undefined) {
    try {
      checkConversationId(body.id);
      id = body.id;
    } catch {
      throw failure(400, "Invalid session ID");
    }
  }
  if (body.titleMode !== undefined && !["auto", "fixed"].includes(body.titleMode)) throw failure(400, "Invalid title mode");
  return { id, payload: { title: body.title, folderId: body.folderId, documentType: body.documentType,
    ...(body.titleMode && { titleMode: body.titleMode }) } };
}

function turnInput(body) {
  if (!object(body) || !text(body.messageId) || typeof body.text !== "string") {
    throw failure(400, "Expected messageId and text");
  }
  const { messageId, text: prompt, mentions, attachments, reference, approvalMode, intent, skillNames, mcpServerIds } = body;
  const { contextFiles } = body;
  if (contextFiles !== undefined && (!Array.isArray(contextFiles) ||
      !contextFiles.every(file => object(file) && text(file.id) && text(file.folderId)) ||
      new Set(contextFiles.map(file => file.id)).size !== contextFiles.length)) {
    throw failure(400, "Invalid reference files");
  }
  if (skillNames !== undefined && (!Array.isArray(skillNames) || !skillNames.every(name =>
    typeof name === "string" && /^[a-zA-Z0-9._-]{1,80}$/.test(name)) || new Set(skillNames).size !== skillNames.length)) {
    throw failure(400, "Invalid skill selection");
  }
  if (mcpServerIds !== undefined && (!Array.isArray(mcpServerIds) || mcpServerIds.length > 16 || !mcpServerIds.every(id =>
    typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) || new Set(mcpServerIds).size !== mcpServerIds.length)) {
    throw failure(400, "Invalid MCP server selection");
  }
  if (intent !== undefined && intent !== "queue") throw failure(400, "Unknown input intent");
  if (intent && !text(prompt)) throw failure(400, "Expected queued message text");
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
    messageId, text: prompt, mentions, intent, ...(skillNames?.length && { skillNames }),
    ...(mcpServerIds?.length && { mcpServerIds }), ...(approvalMode !== undefined && { approvalMode }),
    ...(contextFiles && { contextFiles: contextFiles.map(({ id, folderId }) => ({ id, folderId })) }),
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
  if (value.appendFileId !== undefined) documentId(value.appendFileId);
  if (!formats.includes(format) ||
      Object.keys(value).some(key => !["kind", "documentType", "templateId", "fileName", "slideCount", "includeImages",
        "enableWebSearch", "ratio", "size", "style", "fps", "generationMode", "baseFileId", "appendFileId"].includes(key)) ||
      (value.appendFileId !== undefined && (kind !== "document" || format !== "xlsx")) ||
      (baseFileId !== undefined && kind !== "image") ||
      (generationMode !== undefined && (!["pptx", "document"].includes(kind) || !["fast", "plan"].includes(generationMode))) ||
      (templateId !== undefined && (kind !== "pptx" || typeof templateId !== "string" || !/^tpl-[a-z0-9][a-z0-9-]{0,122}$/.test(templateId))) ||
      (fileName !== undefined && !validGenerationFileName(fileName)) ||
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
  return { kind, documentType: format, templateId, fileName, slideCount, includeImages, enableWebSearch, ratio, size, style, fps, generationMode, baseFileId,
    ...(value.appendFileId && { appendFileId: value.appendFileId }) };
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
    return summary({ ...task, folderId: sessionFolderId(events) }, task.id, run.at(-1).at);
  });
}

export function createSessions(userData, { onEvent, publish, complete, findFile, generate, baseImageTaskId, agentFiles, agentScripts, agentMcp, agentCapabilities,
  withCleanAttachmentSource, resolveModelId, withModel = (_modelId, run) => run() } = {}) {
  ensureDirectory(userData);
  const versioned = path.join(fs.realpathSync(userData), "v2");
  ensureDirectory(versioned);
  const root = path.join(versioned, "sessions");
  ensureDirectory(root);
  const attachmentEdits = createAttachmentEdits(path.join(versioned, "attachment-edits"), findFile, withCleanAttachmentSource);
  const documentReviews = createDocumentReviews(path.join(versioned, "document-reviews"), findFile, withCleanAttachmentSource);
  const disk = createSessionDisk(root, fs, DatabaseSync);
  const queues = new Map();
  const agents = new Map();
  const jobs = new Set();
  const resumeRequests = new Set();
  const generationReviews = new Map();
  const wordEditors = createWordEditors();
  const pausedOrEndedTurns = new Map();
  const shutdown = new AbortController();
  const sessionModel = events => events.findLast(event => event.type === "session.model" ||
    event.type === "session.created")?.payload.modelId;

  const store = new class extends SessionStore {
    append(id, input, expectedSeq) {
      if (input.type === "turn.start") {
        const events = this.read(id);
        const prior = projectUiTask(events);
        const message = projectQueue(events).pending.find(item => item.messageId === input.payload.messageId);
        const generation = message?.generation ?? events.findLast(event => event.type === "user.message" &&
          event.payload.messageId === input.payload.messageId)?.payload.generation;
        if (complete && generate?.supportsWordDraft && generation?.kind === "document" &&
            generation.documentType === "docx" && generation.generationMode !== "plan") {
          input = { ...input, payload: { ...input.payload, wordStage: true } };
        }
        const sourceBlocked = prior.networkDeclined || prior.sourceLookup === "empty" || prior.sourceLookup === "unavailable";
        if (!input.payload.retryOf && sourceBlocked && prior.status === "done" && !prior.artifact &&
            prior.documentType === "docx" && !message?.generation && !message?.attachments?.length &&
            !message?.reference && !message?.mentions?.length && !message?.contextFiles) {
          input = { ...input, payload: { ...input.payload, documentType: "docx", resumeDraftOf: prior.id } };
        }
      }
      if (baseImageTaskId && input.type === "turn.start" && input.payload.documentType === "img") {
        const events = this.read(id);
        const generation = events.find(event => event.type === "user.message" &&
          event.payload.messageId === input.payload.messageId)?.payload.generation;
        if (generation?.kind === "image" && generation.baseFileId) {
          const baseTaskId = baseImageTaskId(generation.baseFileId, sessionFolderId(events));
          if (baseTaskId) input = { ...input, payload: { ...input.payload, baseTaskId } };
        }
      }
      if (complete && input.type === "turn.end" && ["completed", "failed"].includes(input.payload.outcome)) {
        const edit = editorTurnOutcome(this.read(id), input.payload.turnId);
        if (edit?.status === "unsaved") {
          input = { ...input, payload: { ...input.payload, outcome: "failed", error: edit.reason, edit } };
        } else if (edit && input.payload.outcome === "completed") {
          if (edit.status === "saved") {
            edit.suggestion.undoable = Boolean(attachmentEdits.metadata(edit.suggestion.id));
            if (documentReviews.has(id, input.payload.turnId)) edit.suggestion.granularReview = true;
          }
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
      if ("turnId" in event.payload && typeof event.payload.turnId === "string") {
        const key = `${id}:${event.payload.turnId}`;
        if (event.type === "turn.start" || event.type === "turn.resumed") {
          pausedOrEndedTurns.delete(key);
        } else if (event.type === "turn.paused" || event.type === "turn.end") {
          pausedOrEndedTurns.set(key, event.type);
          if (pausedOrEndedTurns.size > 256) {
            for (const [oldKey, kind] of pausedOrEndedTurns) {
              if (kind === "turn.end") {
                pausedOrEndedTurns.delete(oldKey);
                if (pausedOrEndedTurns.size <= 256) break;
              }
            }
          }
        }
      }
      // A failed live notification can be recovered by replaying the journal.
      try { onEvent?.(event); } catch {}
      if (event.type === "user.message" && complete && text(event.payload.text) &&
          this.read(id)[0].payload.titleMode === "auto" && this.read(id).find(e => e.type === "user.message")?.seq === event.seq) {
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(20_000)]);
        const job = withModel(sessionModel(this.read(id)), () => modelConversationTitle(event.payload.text, complete, signal)).then(title => {
          if (title && !signal.aborted) this.append(id, { type: "session.titled", payload: { title } });
        }).catch(() => {}).finally(() => jobs.delete(job));
        jobs.add(job);
      }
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

  function openProjection(id) {
    let events = readEvents(id);
    if (!events.length || agents.has(id)) return events;
    const { active, gates, pending } = projectQueue(events);
    if (pending.length) {
      for (const turnId of active.keys()) {
        const lastControl = events.findLast(event => event.payload.turnId === turnId &&
          (event.type === "turn.paused" || event.type === "turn.resumed"));
        if (gates.has(turnId) || lastControl?.type === "turn.paused") continue;
        const published = events.some(event => event.type === "artifact.changed" && event.payload.turnId === turnId);
        const payload = published ? { turnId, outcome: "completed" } : {
          turnId, outcome: "failed", error: "The Host restarted during this task. Inspect any existing work before sending again.",
        };
        events = [...events, store.append(id, { type: "turn.end", payload }, events.length)];
      }
    }
    return events;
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
      agent = createEditorAgent({ store, sessionId: id, complete, publish, wordEditors,
        isTurnPaused: turnId => pausedOrEndedTurns.has(`${id}:${turnId}`),
        findFile, dispatcher, attachmentEdits, documentReviews, generate, requestGenerationInput, agentFiles, agentScripts, agentMcp, agentCapabilities,
        spill: createSpillStore(path.join(root, id), fs.promises), shutdown: shutdown.signal });
      agents.set(id, agent);
    }
    return agent;
  }

  function run(id, agent, resumeTurnId, action = "live") {
    if (shutdown.signal.aborted) return;
    const job = Promise.resolve().then(() => {
      if (shutdown.signal.aborted) return;
      const events = readEvents(id);
      const documentType = events[0].payload.documentType;
      return withModel(sessionModel(events), () => resumeTurnId ? agent.resume(resumeTurnId)
        : agent.start(randomUUID(), message => message.generation?.documentType ??
          (documentType === "img" ? undefined : documentType), action));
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
      if (!events.length || (folderId != null && sessionFolderId(events) !== folderId)) continue;
      if (individualRuns === "true") {
        for (const row of individualSummaries(events)) rows.push(row);
      } else {
        const task = projectUiTask(events);
        const row = summary(task, entry.name, events.findLast(event => event.type !== "session.titled" && event.type !== "session.moved").at);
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
      if (input.contextFiles?.some(file => file.id === options.appendFileId)) {
        throw failure(400, "A reference file cannot be an edit target");
      }
      if (original) {
        if (JSON.stringify(original.payload.generation) !== JSON.stringify(options) || original.payload.text !== input.text ||
            JSON.stringify(original.payload.contextFiles) !== JSON.stringify(input.contextFiles) ||
            original.payload.intent !== input.intent || original.payload.approvalMode !== input.approvalMode ||
            JSON.stringify(original.payload.skillNames ?? []) !== JSON.stringify(input.skillNames ?? []) ||
            JSON.stringify(original.payload.mcpServerIds ?? []) !== JSON.stringify(input.mcpServerIds ?? [])) {
          throw failure(409, "Message ID already used for different input");
        }
        return { status: 202, body: { kind: "accepted", seq: original.seq } };
      }
      if ((!input.intent && projectQueue(events).gates.size) || events.some(event =>
          (event.type === "gate.resolved" && event.payload.replyId === input.messageId) ||
          (event.type === "turn.intervene" && event.payload.messageId === input.messageId))) {
        throw failure(409, "Resolve the pending question before starting generation");
      }
      const event = store.append(id, { type: "user.message", payload: { ...input, generation: options } }, events.length);
      run(id, agent);
      return { status: 202, body: { kind: "accepted", seq: event.seq } };
    }
    if (original?.payload.generation) throw failure(409, "Message ID already used for different input");
    const priorScriptGate = input.gateId && events.find(event => event.type === "gate.requested" &&
      event.payload.gateId === input.gateId && (isScriptReview(event.payload) || event.payload.kind === "mcp_approval"));
    const duplicateReply = events.find(event => event.type === "gate.resolved" && event.payload.replyId === input.messageId);
    if (priorScriptGate && projectQueue(events).gates.get(priorScriptGate.payload.turnId)?.gateId !== input.gateId &&
        !duplicateReply?.payload.reason) {
      throw failure(409, "This tool review is no longer pending");
    }
    let answers;
    if (!original && !duplicateReply && !input.intent) {
      const pending = [...projectQueue(events).gates.values()];
      const gate = input.gateId ? pending.find(item => item.gateId === input.gateId) : pending.length === 1 ? pending[0] : undefined;
      if (gate?.gateId.startsWith(generationGatePrefix(gate.turnId))) {
        const waiting = generationReviews.get(gate.gateId);
        if (!waiting || waiting.signal.aborted) throw failure(409, "Generation was interrupted. Stop this turn before trying again.");
        if (gate.kind === "question" && gate.question.items?.length) {
          try {
            answers = questionAnswers(gate.question.items, input);
          } catch {
            throw failure(400, "Answer each question using the offered options or a custom answer.");
          }
        }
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
          waiting.resolve(answers ? { ...accepted.payload, answers } : accepted.payload);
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

  function move(id, body) {
    if (!object(body) || !text(body.folderId)) throw failure(400, "Expected folderId");
    const events = readEvents(id);
    if (!events.length) throw failure(404, "Unknown session");
    const queue = projectQueue(events);
    const task = projectUiTask(events);
    if (queue.active.size || queue.gates.size || ["reading", "writing", "working", "paused", "awaiting-review"].includes(task.status)) {
      throw failure(409, "Cannot move a conversation while a task is in progress.");
    }
    const folderId = body.folderId.trim();
    if (task.folderId === folderId) return { status: 200, body: projection(id, events) };
    const event = store.append(id, { type: "session.moved", payload: { folderId } }, events.length);
    return { status: 200, body: projection(id, [...events, event]) };
  }

  function control(id, turnId, action, body) {
    if (action === "cancel") return cancel(id, turnId);
    if (action === "intervene") return steer(id, turnId, body);
    const events = readEvents(id);
    const queue = projectQueue(events);
    if (!queue.active.has(turnId)) throw failure(409, "Turn is no longer active.");
    const gate = queue.gates.get(turnId);
    if (gate) {
      throw failure(409, "Resolve the pending question first.");
    }
    const task = projectUiTask(events);
    if (task.id !== turnId) throw failure(409, "Turn is no longer selected");
    const agent = agentFor(id);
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

  function steering(id, events, task, queue = projectQueue(events)) {
    const turnId = task.id;
    const gate = queue.gates.get(turnId);
    const draftReview = gate?.question.options.some(option => option.id === "draft-reviewed");
    const start = events.find(event => event.type === "turn.start" && event.payload.turnId === turnId);
    const input = start && claimedMessage(events, start);
    const generation = input?.generation;
    const supportedGeneration = generation?.generationMode !== "plan" &&
      (generation?.kind === "pptx" || (generation?.kind === "document" && generation.documentType === "docx"));
    const agent = agents.get(id);
    const published = events.some(event => event.type === "artifact.changed" && event.payload.turnId === turnId);
    const accepts = queue.active.size === 1 && queue.active.has(turnId) && task.status !== "paused" && !published &&
      (!gate || draftReview) && (!generation || supportedGeneration) &&
      Boolean(agent?.isDriving(turnId) || (draftReview && agent));
    return { accepts, input, gate };
  }

  function projection(id, events) {
    const task = projectUiTask(events);
    task.sessionGrants = task.sessionGrants.filter(grant => {
      if (grant.scope === "local_scripts") return agentScripts?.isGrantCurrent(task.folderId, grant.binding);
      if (grant.scope === "mcp") return agentMcp?.isGrantCurrent(grant);
      return true;
    });
    const { accepts, input } = steering(id, events, task);
    if (!accepts) return task;
    const steerable = new Set(projectQueue(events).pending.filter(message => !message.generation &&
      canSteerQueued(message, input)).map(message => message.messageId));
    return { ...task, acceptsSteering: true, activeApprovalMode: input?.approvalMode,
      queued: task.queued.map(item => steerable.has(item.id) ? { ...item, canSteer: true } : item) };
  }

  function steer(id, turnId, body, queuedId) {
    const events = readEvents(id);
    if (!events.length) throw failure(404, "Unknown session");
    const messageId = queuedId ?? (body?.messageId === undefined ? undefined : routeId(body.messageId, checkSessionId));
    const prompt = typeof body?.text === "string" ? body.text.trim() : undefined;
    const duplicate = messageId && events.find(event => event.type === "turn.intervene" && event.payload.messageId === messageId);
    if (duplicate) {
      if (duplicate.payload.turnId !== turnId || Boolean(duplicate.payload.fromQueue) !== Boolean(queuedId) ||
          (!queuedId && duplicate.payload.text !== prompt)) throw failure(409, "Message ID already used for different input");
      return { status: 202, body: { kind: "accepted", seq: duplicate.seq } };
    }
    if (!queuedId && messageId && events.some(event =>
      (event.type === "user.message" && event.payload.messageId === messageId) ||
      (event.type === "gate.resolved" && event.payload.replyId === messageId))) throw failure(409, "Message ID already used");
    const queue = projectQueue(events);
    const task = projectUiTask(events);
    const { accepts, input, gate } = steering(id, events, task, queue);
    if (task.id !== turnId || !accepts) throw failure(409, "This turn cannot accept adjustments. Queue the message instead.");
    const next = queuedId && queue.pending.find(item => item.messageId === queuedId);
    if (queuedId && (!next || next.generation || !canSteerQueued(next, input))) {
      throw failure(409, "This queued message requires a separate turn.");
    }
    const value = next ? next.text : prompt;
    if (!text(value) || value.length > 32_000 || value.includes("\0")) throw failure(400, "Expected an updated requirement.");
    const agent = agents.get(id);
    const event = agent.intervene(turnId, value, messageId, queuedId ? true : undefined);
    if (gate) {
      store.append(id, { type: "gate.resolved", payload: { turnId, gateId: gate.gateId, answer: "", optionId: "draft-superseded" } });
      run(id, agent, turnId);
    }
    return { status: 202, body: { kind: "accepted", seq: event.seq } };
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
      if (method === "GET" && pathname === "/v1/skills") {
        return { status: 200, body: await agentCapabilities?.listSkills() ?? [] };
      }
      const draftRoute = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/draft\/(hold|release|edit|keep|accept|export)$/.exec(pathname);
      if (draftRoute && method === "POST") {
        const id = routeId(draftRoute[1], checkConversationId);
        const turnId = routeId(draftRoute[2], checkSessionId);
        if (draftRoute[3] === "export") {
          const { task } = draftTask(store, id, turnId);
          if (!generate?.supportsWordDraft || !task.wordDraft?.paragraphs.length) throw failure(409, "No Word draft to export.");
          const result = await withModel(task.modelId, () => generate({ options: { kind: "document", documentType: "docx" }, prompt: task.wordDraft.title,
            sessionId: id, folderId: task.folderId, turnId: randomUUID(), signal: shutdown.signal, draftPayload: wordPayload(task.wordDraft) }));
          result.announce();
          return { status: 201, body: { name: result.artifact.name, id: result.artifact.id } };
        }
        if (!body || typeof body !== "object") throw failure(400, "Expected a paragraph decision.");
        const action = draftRoute[3];
        if (action === "hold") {
          const { task } = draftTask(store, id, turnId);
          const paragraph = task.wordDraft?.paragraphs.find(p => p.id === body.id);
          if (task.artifact || task.finishedAt !== undefined || !paragraph) {
            throw failure(409, "This paragraph is no longer open for editing.");
          }
          if (!wordEditors.owner(id, turnId, body.id) && paragraph.revision !== body.revision) {
            throw failure(409, "The paragraph changed. Review its current text.");
          }
          wordEditors.hold(id, turnId, body.id, body.token);
          return { status: 200, body: { kind: "accepted" } };
        }
        if (action === "release") {
          wordEditors.release(id, turnId, body.id, body.token);
          return { status: 200, body: { kind: "accepted" } };
        }
        changeParagraph(store, id, turnId, body, action, wordEditors);
        if (action === "edit" && body.token) wordEditors.release(id, turnId, body.id, body.token);
        const { task } = draftTask(store, id, turnId);
        if (task.question?.options.some(option => option.id === "draft-reviewed") &&
            !task.wordDraft.paragraphs.some(p => p.proposal !== undefined)) {
          submit(id, { messageId: randomUUID(), gateId: task.question.id, optionId: "draft-reviewed", text: "" });
        }
        return { status: 200, body: { kind: "accepted" } };
      }
      const granular = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/review(?:\/([^/]+))?$/.exec(pathname);
      if (granular) {
        const id = routeId(granular[1], checkConversationId);
        const turnId = routeId(granular[2], checkSessionId);
        const events = readEvents(id);
        if (!events.some(event => event.type === "turn.end" && event.payload.turnId === turnId)) {
          throw failure(404, "Unknown completed turn.");
        }
        if (method === "GET" && !granular[3]) return { status: 200, body: await documentReviews.get(id, turnId) };
        if (method !== "POST" || !granular[3]) throw failure(405, "Unsupported review operation.");
        const itemId = routeId(granular[3], checkSessionId);
        const result = await documentReviews.decide(id, turnId, itemId, body,
          () => !projectQueue(readEvents(id)).active.size);
        return { status: 200, body: result };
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
        if (completed.payload.edit.suggestion.granularReview) throw failure(409, "Use the individual review decisions for this turn.");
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
      const queued = /^\/v1\/sessions\/([^/]+)\/queue\/(continue|messages\/([^/]+)(?:\/(send))?)$/.exec(pathname);
      if (queued) {
        const id = routeId(queued[1], checkConversationId);
        const events = readEvents(id);
        if (!events.length) throw failure(404, "Unknown session");
        if (method === "DELETE" && queued[3] && !queued[4]) {
          if (!removeQueuedMessage(store, id, routeId(queued[3], checkSessionId))) throw failure(409, "Message is no longer queued");
          return { status: 200, body: { kind: "removed" } };
        }
        if (method === "PATCH" && queued[3] && !queued[4]) {
          const messageId = routeId(queued[3], checkSessionId);
          const operationId = routeId(body?.operationId, checkSessionId);
          const change = typeof body?.text === "string" && body.beforeId === undefined && text(body.text) &&
            body.text.length <= 32_000 && !body.text.includes("\0")
            ? { text: body.text.trim() }
            : body?.text === undefined && Object.hasOwn(body ?? {}, "beforeId")
              ? { beforeId: body.beforeId === null ? null : routeId(body.beforeId, checkSessionId) }
              : null;
          if (!change) throw failure(400, "Expected new text or queue position");
          let event;
          try { event = mutateQueue(store, id, { messageId, operationId, ...change }); }
          catch (error) { throw failure(409, error.message); }
          return { status: 200, body: { kind: "accepted", seq: event.seq } };
        }
        if (method === "POST" && queued[4]) {
          const messageId = routeId(queued[3], checkSessionId);
          if (body?.turnId !== undefined) return steer(id, routeId(body.turnId, checkSessionId), undefined, messageId);
          const claimed = events.find(event => event.type === "turn.start" && event.payload.messageId === messageId);
          if (claimed) return { status: 202, body: { kind: "accepted", seq: claimed.seq } };
          const queue = projectQueue(events);
          if (queue.active.size || !queue.pending.some(item => item.messageId === messageId)) {
            throw failure(409, "This queued message cannot start now");
          }
          run(id, agentFor(id), undefined, { messageId });
          return { status: 202, body: { kind: "accepted" } };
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
          const { id = randomUUID(), payload } = sessionHeader(body);
          if (resolveModelId) payload.modelId = await resolveModelId(body.modelId);
          const event = store.append(id, { type: "session.created", payload }, 0);
          return { status: 201, body: projectUiTask([event]) };
        }
        return;
      }

      const modelRoute = /^\/v1\/sessions\/([^/]+)\/model$/.exec(pathname);
      if (modelRoute && method === "PUT" && resolveModelId) {
        const id = routeId(modelRoute[1], checkConversationId);
        if (!text(body?.modelId)) throw failure(400, "Expected model ID");
        const modelId = await resolveModelId(body.modelId);
        const events = readEvents(id);
        if (!events.length) throw failure(404, "Unknown session");
        const queue = projectQueue(events);
        if (queue.active.size || queue.pending.length) throw failure(409, "Model is locked during a task");
        if (sessionModel(events) !== modelId) store.append(id, { type: "session.model", payload: { modelId } }, events.length);
        return { status: 204 };
      }
      const match = /^\/v1\/sessions\/([^/]+)\/(projection|move|approval-grants\/revoke|turns|gates\/([^/]+)\/resolve|turns\/([^/]+)\/(cancel|pause|resume|intervene))$/.exec(pathname);
      if (!match) return;
      const [, sessionSegment, operation, gateSegment, turnSegment, controlAction] = match;
      if (method === "GET" && operation === "projection") {
        const id = routeId(sessionSegment, checkConversationId);
        const events = openProjection(id);
        return { status: 200, body: events.length ? projection(id, events) : null };
      }
      if (method === "POST" && operation !== "projection") {
        const id = routeId(sessionSegment, checkConversationId);
        if (operation === "move") return move(id, body);
        if (operation === "approval-grants/revoke") {
          if (!object(body) || Object.keys(body).some(key => key !== "grantKey") ||
              ("grantKey" in body && !text(body.grantKey))) throw failure(400, "Expected an optional grantKey");
          const events = readEvents(id);
          if (!events.length) throw failure(404, "Unknown session");
          const event = store.append(id, { type: "approval.revoked", payload: { ...body, revokedAt: Date.now() } });
          return { status: 200, body: { seq: event.seq } };
        }
        if (turnSegment) return control(id, routeId(turnSegment, checkSessionId), controlAction, body);
        const input = operation === "turns" ? turnInput(body) : gateInput(body, routeId(gateSegment, checkGateId));
        if (operation === "turns" && resolveModelId) {
          const events = readEvents(id);
          const previous = sessionModel(events);
          const modelId = await resolveModelId(previous ?? body.modelId);
          if (body.modelId !== undefined && body.modelId !== modelId) throw failure(409, "Session model changed");
          const current = readEvents(id);
          if (sessionModel(current) !== previous) throw failure(409, "Session model changed");
          if (!previous && current.length) store.append(id, { type: "session.model", payload: { modelId } }, current.length);
        }
        return submit(id, input, operation === "turns" ? body.generation : undefined);
      }
    },
  };
}
