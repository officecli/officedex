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
  "session.created": ["title", "folderId"], "turn.start": ["turnId", "messageId"],
  "step.start": ["turnId", "stepId", "label"], "step.end": ["turnId", "stepId"],
  "turn.end": ["turnId", "outcome"], "system.message": ["text"],
  "user.message": ["messageId", "text"], "assistant.message": ["turnId", "text"],
  "assistant.attempt": ["turnId", "outcome", "reason"], "tool.call": ["turnId", "callId", "name"],
  "tool.result": ["turnId", "callId", "text"], "client_tool.requested": ["turnId", "callId", "name", "fileId"],
  "client_tool.resolved": ["turnId", "callId"], "gate.requested": ["turnId", "gateId", "kind"],
  "gate.resolved": ["turnId", "gateId", "answer"], "turn.intervene": ["turnId", "text"],
  "turn.paused": ["turnId"], "turn.resumed": ["turnId"], "artifact.changed": ["turnId", "fileId", "path", "name"],
  "compaction.applied": ["summary"],
} satisfies Record<SessionInput["type"], string[]>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function call(value: unknown) {
  return object(value) && typeof value.callId === "string" && typeof value.name === "string" && object(value.args);
}

function validDetails(input: SessionInput, seq: number): boolean {
  switch (input.type) {
    case "session.created": return input.payload.origin === undefined || input.payload.origin === "legacy-v1";
    case "turn.end": return ["completed", "failed", "stopped", "rejected"].includes(input.payload.outcome);
    case "assistant.attempt": return ["failed", "cancelled", "retry"].includes(input.payload.outcome);
    case "tool.call":
    case "client_tool.requested": return call(input.payload);
    case "client_tool.resolved": return Object.hasOwn(input.payload, "result");
    case "assistant.message": return input.payload.calls === undefined ||
      (Array.isArray(input.payload.calls) && input.payload.calls.every(call));
    case "gate.requested":
      return ["pptx_brief", "pptx_outline_gate", "edit_review", "sandbox_escalation", "mcp_approval", "question"]
        .includes(input.payload.kind) && object(input.payload.question) &&
        typeof input.payload.question.id === "string" && typeof input.payload.question.text === "string";
    case "compaction.applied":
      return Number.isSafeInteger(input.payload.throughSeq) && input.payload.throughSeq > 0 && input.payload.throughSeq < seq;
    case "user.message": {
      const { mentions, attachments, reference } = input.payload;
      return (mentions === undefined || (Array.isArray(mentions) && mentions.every(id => typeof id === "string"))) &&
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
