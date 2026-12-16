import type { SessionEvent, SessionInput } from "../../contracts/src/session-events";

export interface SessionFile {
  read(): Uint8Array;
  truncate(size: number): void;
  append(bytes: Uint8Array): void;
  sync(): void;
}

export interface SessionDisk {
  withLock<T>(sessionId: string, action: (file: SessionFile) => T): T;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const fields = {
  "session.created": ["title", "folderId"], "session.titled": ["title"], "session.moved": ["folderId"], "turn.start": ["turnId", "messageId"],
  "session.model": ["modelId"],
  "step.start": ["turnId", "stepId", "label"], "step.end": ["turnId", "stepId"],
  "turn.end": ["turnId", "outcome"], "system.message": ["text"],
  "edit.reviewed": ["turnId", "suggestionId", "fileId", "action"],
  "user.message": ["messageId", "text"], "queue.removed": ["messageId"], "assistant.message": ["turnId", "text"],
  "queue.edited": ["messageId", "text", "operationId"], "queue.moved": ["messageId", "operationId"],
  "assistant.attempt": ["turnId", "outcome", "reason"], "tool.call": ["turnId", "callId", "name"],
  "tool.result": ["turnId", "callId", "text"], "client_tool.requested": ["turnId", "callId", "name", "fileId"],
  "client_tool.resolved": ["turnId", "callId"], "gate.requested": ["turnId", "gateId", "kind"],
  "gate.resolved": ["turnId", "gateId", "answer"], "turn.intervene": ["turnId", "text"],
  "turn.paused": ["turnId"], "turn.resumed": ["turnId"], "artifact.changed": ["turnId", "fileId", "path", "name"],
  "compaction.applied": ["summary"],
  "approval.revoked": [],
  "draft.paragraph": ["turnId", "title", "id"],
} satisfies Record<SessionInput["type"], string[]>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function call(value: unknown) {
  return object(value) && typeof value.callId === "string" && typeof value.name === "string" && object(value.args);
}

function questionOptions(value: unknown) {
  return Array.isArray(value) && value.every(option => object(option) &&
    typeof option.id === "string" && typeof option.label === "string");
}

function questionItems(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.every(item => object(item) &&
    typeof item.id === "string" && typeof item.text === "string" && questionOptions(item.options) &&
    (item.multiSelect === undefined || typeof item.multiSelect === "boolean") &&
    (item.allowFreeform === undefined || typeof item.allowFreeform === "boolean")));
}

function outline(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.every(page =>
    object(page) && Number.isSafeInteger(page.slide) && Number(page.slide) > 0 && typeof page.title === "string" &&
    [null, "queued", "generating", "repairing", "ready", "failed", "canceled"].includes(page.state as string | null)));
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
function outlineTheme(value: unknown) {
  if (value === undefined) return true;
  if (!object(value)) return false;
  return ["background", "background2", "surface", "primary", "accent", "text", "muted", "divider"].every(
    key => value[key] === undefined || (typeof value[key] === "string" && HEX_COLOR.test(value[key])),
  );
}

function suggestion(value: unknown) {
  return object(value) && typeof value.id === "string" && typeof value.targetFileId === "string" &&
    typeof value.summary === "string" && typeof value.applied === "boolean" && typeof value.undoable === "boolean" &&
    (value.confirmed === undefined || typeof value.confirmed === "boolean");
}

function validEdit(value: unknown) {
  if (value === undefined) return true;
  if (!object(value)) return false;
  return value.status === "no-changes" || (value.status === "saved" && suggestion(value.suggestion)) ||
    (value.status === "unsaved" && typeof value.editorChanged === "boolean" && typeof value.reason === "string");
}

function checkpoint(value: unknown) {
  if (value === undefined) return true;
  if (!object(value) || typeof value.path !== "string" || !value.path.trim() || typeof value.retryable !== "boolean") return false;
  const count = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && Number(n) >= 0);
  return count(value.readyPages) && count(value.totalPages) &&
    (value.readyPages === undefined || value.totalPages === undefined || Number(value.readyPages) <= Number(value.totalPages));
}

function validDetails(input: SessionInput, seq: number): boolean {
  switch (input.type) {
    case "draft.paragraph": {
      const { id, paragraph } = input.payload;
      const validBody = (body: unknown) => object(body) && typeof body.text === "string" && typeof body.section === "string" &&
        (body.source === undefined || typeof body.source === "string");
      return paragraph === null || (validBody(paragraph) && paragraph.id === id && typeof paragraph.edited === "boolean" &&
        Number.isSafeInteger(paragraph.revision) && paragraph.revision > 0 &&
        (paragraph.proposal == null || validBody(paragraph.proposal)));
    }
    case "session.created": return input.payload.origin === undefined || input.payload.origin === "legacy-v1";
    case "turn.start": {
      const { batch, sourceFile, template, baseTaskId, resume_images, resume_checkpoint } = input.payload;
      return [sourceFile, template, baseTaskId, resume_checkpoint].every(value => value === undefined || typeof value === "string") &&
        (resume_images === undefined || typeof resume_images === "boolean") &&
        (batch === undefined || (Array.isArray(batch) && batch.every(item =>
          object(item) && typeof item.fileId === "string" && item.fileId.length > 0 && typeof item.name === "string") &&
          new Set(batch.map(item => item.fileId)).size === batch.length));
    }
    case "step.start": return input.payload.fileId === undefined || typeof input.payload.fileId === "string";
    case "step.end": {
      const { item } = input.payload;
      return outline(input.payload.outline) && outlineTheme(input.payload.outlineTheme) && checkpoint(input.payload.checkpoint) && (item === undefined || (object(item) && typeof item.fileId === "string" &&
        ["completed", "failed", "stopped"].includes(item.status) && (item.error === undefined || typeof item.error === "string") &&
        (item.suggestion === undefined || suggestion(item.suggestion))));
    }
    case "turn.end": return ["completed", "failed", "stopped", "rejected"].includes(input.payload.outcome) &&
      (input.payload.checkpoint === null || checkpoint(input.payload.checkpoint)) && validEdit(input.payload.edit);
    case "edit.reviewed": return ["apply", "undo", "reject"].includes(input.payload.action);
    case "assistant.attempt": return ["failed", "cancelled", "retry"].includes(input.payload.outcome);
    case "tool.call":
    case "client_tool.requested": return call(input.payload);
    case "client_tool.resolved": return Object.hasOwn(input.payload, "result");
    case "approval.revoked": {
      const { grantKey, revokedAt } = input.payload;
      return Object.keys(input.payload).every(key => key === "grantKey" || key === "revokedAt") &&
        (grantKey === undefined || (typeof grantKey === "string" && Boolean(grantKey.trim()))) &&
        (revokedAt === undefined || (Number.isSafeInteger(revokedAt) && revokedAt >= 0));
    }
    case "gate.resolved": return [input.payload.replyId, input.payload.optionId].every(id => id === undefined || typeof id === "string") &&
      (input.payload.reason === undefined || (input.payload.optionId === "reject" && typeof input.payload.reason === "string" &&
        Boolean(input.payload.reason.trim()) && input.payload.answer === ""));
    case "queue.moved": return input.payload.beforeId === null || typeof input.payload.beforeId === "string";
    case "turn.intervene": return (input.payload.messageId === undefined || typeof input.payload.messageId === "string") &&
      (input.payload.fromQueue === undefined || (input.payload.fromQueue === true && typeof input.payload.messageId === "string"));
    case "assistant.message": return (input.payload.calls === undefined ||
      (Array.isArray(input.payload.calls) && input.payload.calls.every(call))) &&
      (input.payload.reasoning === undefined ||
        (typeof input.payload.reasoning === "string" && input.payload.reasoning.length <= 16_384));
    case "gate.requested":
      return ["pptx_brief", "pptx_outline_gate", "edit_review", "sandbox_escalation", "mcp_approval", "question"]
        .includes(input.payload.kind) && outline(input.payload.outline) && object(input.payload.question) &&
        typeof input.payload.question.id === "string" && typeof input.payload.question.text === "string" &&
        typeof input.payload.question.allowFreeform === "boolean" && questionOptions(input.payload.question.options) &&
        questionItems(input.payload.question.items);
    case "compaction.applied":
      return Number.isSafeInteger(input.payload.throughSeq) && input.payload.throughSeq > 0 && input.payload.throughSeq < seq;
    case "user.message": {
      const { mentions, attachments, reference, intent, approvalMode } = input.payload;
      const { contextFiles } = input.payload;
      return (intent === undefined || intent === "queue") &&
        (contextFiles === undefined || (Array.isArray(contextFiles) && contextFiles.every(item =>
          object(item) && typeof item.id === "string" && typeof item.folderId === "string"))) &&
        (approvalMode === undefined || ["ask", "auto", "full"].includes(approvalMode)) &&
        (mentions === undefined || (Array.isArray(mentions) && mentions.every(id => typeof id === "string"))) &&
        (attachments === undefined || (Array.isArray(attachments) && attachments.every(a =>
          object(a) && typeof a.fileId === "string" && typeof a.name === "string"))) &&
        (reference === undefined || (object(reference) && [reference.fileId, reference.label, reference.text]
          .every(value => typeof value === "string")));
    }
    default: return true;
  }
}

function decodeEvent(record: SessionEvent, sessionId: string, seq: number): SessionEvent {
  if (!record || record.schemaVersion !== 1 || record.sessionId !== sessionId ||
      record.seq !== seq || !Number.isSafeInteger(record.at) || !Object.hasOwn(fields, record.type) ||
      !record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
    throw new Error(`Invalid session record at sequence ${seq}`);
  }
  const payload = record.payload as Record<string, unknown>;
  if (fields[record.type].some(name => typeof payload[name] !== "string") ||
      ((seq === 1) !== (record.type === "session.created")) || !validDetails(record, seq)) {
    throw new Error(`Invalid ${record.type} at sequence ${seq}`);
  }
  return record;
}

function readLocked(file: SessionFile, sessionId: string): SessionEvent[] {
  const bytes = file.read();
  const events: SessionEvent[] = [];
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline;
    let record: SessionEvent;
    try {
      record = JSON.parse(decoder.decode(bytes.subarray(start, end)));
    } catch (cause) {
      if (newline !== -1) throw new Error(`Corrupt committed session line ${events.length + 1}`, { cause });
      // Only the incomplete final write is disposable. A complete line with an
      // unknown schema must fail validation before anything is changed.
      file.truncate(start);
      file.sync();
      break;
    }
    events.push(decodeEvent(record, sessionId, events.length + 1));
    if (newline === -1) {
      file.append(encoder.encode("\n"));
      file.sync();
      break;
    }
    start = newline + 1;
  }
  return events;
}

export function checkSessionId(id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) {
    throw new Error("Invalid session id");
  }
}

export class SessionStore {
  private readonly disk: SessionDisk;
  private readonly now: () => number;

  constructor(disk: SessionDisk, now = Date.now) {
    this.disk = disk;
    this.now = now;
  }

  read(sessionId: string): SessionEvent[] {
    checkSessionId(sessionId);
    return this.disk.withLock(sessionId, file => readLocked(file, sessionId));
  }

  append(sessionId: string, input: SessionInput, expectedSeq?: number): SessionEvent {
    checkSessionId(sessionId);
    return this.disk.withLock(sessionId, file => {
      const seq = readLocked(file, sessionId).length + 1;
      if (expectedSeq !== undefined && expectedSeq !== seq - 1) throw new Error("Session revision conflict");
      const text = JSON.stringify({ type: input.type, payload: input.payload, sessionId, seq, at: this.now(), schemaVersion: 1 });
      const event = decodeEvent(JSON.parse(text), sessionId, seq);
      file.append(encoder.encode(text + "\n"));
      file.sync();
      return event;
    });
  }
}
