import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectUiTask } from "../../../packages/harness-core/src/projection.ts";
import { SessionQueue } from "../../../packages/harness-core/src/queue.ts";
import { createSessionDisk } from "../../../packages/harness-core/src/session-disk.ts";
import { submitSessionInput } from "../../../packages/harness-core/src/session-input.ts";
import { checkSessionId, SessionStore } from "../../../packages/harness-core/src/session-store.ts";

const collection = "/v1/sessions";
const journal = "session.v1.jsonl";
const documentTypes = new Set(["docx", "xlsx", "pptx", "report", "img", "gif"]);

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
  const { messageId, text: prompt, mentions, attachments, reference } = body;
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
    messageId, text: prompt, mentions,
    attachments: attachments?.map(({ fileId, name, mimeType }) => ({ fileId, name, mimeType })),
    reference: reference && { fileId: reference.fileId, label: reference.label, text: reference.text },
  };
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

/**
 * @param {string} userData
 * @param {{ onEvent?: (event: import("../../../packages/contracts/src/session-events.ts").SessionEvent) => void }} [options]
 */
export function createSessions(userData, { onEvent } = {}) {
  ensureDirectory(userData);
  const versioned = path.join(fs.realpathSync(userData), "v2");
  ensureDirectory(versioned);
  const root = path.join(versioned, "sessions");
  ensureDirectory(root);
  const disk = createSessionDisk(root, fs, DatabaseSync);
  const queues = new Map();

  const store = new class extends SessionStore {
    append(id, input, expectedSeq) {
      const event = super.append(id, input, expectedSeq);
      // A failed live notification can be recovered by replaying the journal.
      try { onEvent?.(event); } catch {}
      return event;
    }
  }(disk);

  function readEvents(id) {
    if (typeof id !== "string") throw new Error("Invalid session id");
    checkSessionId(id);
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
      try { checkSessionId(entry.name); } catch { continue; }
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

  function submit(id, input) {
    const events = readEvents(id);
    if (!events.length) throw failure(404, "Unknown session");
    queueFor(id, events);
    let result;
    try {
      result = submitSessionInput(store, id, input);
    } catch (error) {
      if (["Session revision conflict", "No matching open gate", "Message ID already used for different input",
        "Message ID already used for a different gate reply", "Outline requires approval"].includes(error.message)) {
        throw failure(409, error.message);
      }
      throw error;
    }
    return { status: result.kind === "accepted" ? 202 : 200, body: result };
  }

  return {
    readEvents,
    /** Inspect dispatch eligibility. Only a future runner should claim a turn. */
    queueAction(id, action = "live", classify) {
      const events = readEvents(id);
      if (!events.length) throw failure(404, "Unknown session");
      return queueFor(id, events).next(events, action, classify);
    },
    async route({ method, pathname, body, searchParams }) {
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

      const match = /^\/v1\/sessions\/([^/]+)\/(projection|turns|gates\/([^/]+)\/resolve)$/.exec(pathname);
      if (!match) return;
      const [, sessionSegment, operation, gateSegment] = match;
      if (method === "GET" && operation === "projection") {
        const events = readEvents(routeId(sessionSegment, checkSessionId));
        return { status: 200, body: events.length ? projectUiTask(events) : null };
      }
      if (method === "POST" && operation !== "projection") {
        const id = routeId(sessionSegment, checkSessionId);
        const input = operation === "turns" ? turnInput(body) : gateInput(body, routeId(gateSegment, checkGateId));
        return submit(id, input);
      }
    },
  };
}
