import type { SessionCheckpoint, SessionEvent } from "../../contracts/src/session-events";
import type { SessionStore } from "./session-store.ts";

export interface DocumentRecord { id: string; name: string; path: string; folderId: string }

export function renamedDocument(document: DocumentRecord, requested: string): DocumentRecord {
  const name = requested.trim();
  if (!name || name === "." || name === ".." || /[/\\:\0]/.test(name)) throw new Error("Invalid document name");
  const extension = /\.[^.]+$/.exec(document.name)?.[0] ?? "";
  const stem = extension && name.toLowerCase().endsWith(extension.toLowerCase()) ? name.slice(0, -extension.length) : name;
  if (!stem || /^[. ]+$/.test(stem)) throw new Error("Invalid document name");
  const filename = stem + extension;
  const dir = document.path.slice(0, Math.max(document.path.lastIndexOf("/"), document.path.lastIndexOf("\\")) + 1);
  return { ...document, name: filename, path: dir + filename };
}

export interface RenameIO {
  renameExclusive(from: string, to: string): Promise<void>;
  updateIndex(record: DocumentRecord): Promise<void>;
  relocateSession(id: string, path: string): Promise<void>;
}

/** Callers serialize changes for this document ID. A project move only uses the index. */
export async function renameDocument(document: DocumentRecord, name: string, io: RenameIO) {
  const next = renamedDocument(document, name);
  if (next.path === document.path) return document;
  await io.renameExclusive(document.path, next.path);
  let indexed = false;
  try {
    await io.updateIndex(next);
    indexed = true;
    await io.relocateSession(next.id, next.path);
  } catch (error) {
    try {
      await io.renameExclusive(next.path, document.path);
      if (indexed) {
        await io.updateIndex(document);
        await io.relocateSession(document.id, document.path);
      }
    } catch (rollback) {
      throw new AggregateError([error, rollback], "Document rename and rollback failed");
    }
    throw error;
  }
  return next;
}

export async function moveDocument(document: DocumentRecord, folderId: string, updateIndex: RenameIO["updateIndex"]) {
  const next = { ...document, folderId };
  await updateIndex(next);
  return next;
}

export interface ResumeRequest {
  prompt: string; sourceFile?: string; template?: string; resume_images?: boolean;
}
export function resumeFailed<T extends ResumeRequest>(
  original: T, failure: { retryable: boolean; resume_checkpoint?: string }, status: string,
) {
  const checkpoint = failure.resume_checkpoint?.trim();
  if (status !== "failed" || !failure.retryable || !checkpoint) throw new Error("No retryable checkpoint");
  return { ...original, resume_checkpoint: checkpoint };
}

export function recoveryForTurn(events: readonly SessionEvent[], turnId: string) {
  const head = events[0];
  if (head?.type !== "session.created") return;
  let start: Extract<SessionEvent, { type: "turn.start" }> | undefined;
  let checkpoint: SessionCheckpoint | null | undefined;
  let terminal = false;
  let failed = false;
  for (const event of events) {
    if (event.sessionId !== head.sessionId) throw new Error("Mixed session history");
    if (!("turnId" in event.payload) || event.payload.turnId !== turnId || terminal) continue;
    if (event.type === "turn.start") start = event;
    if (!start) continue;
    if (event.type === "step.end" && event.payload.checkpoint) checkpoint = event.payload.checkpoint;
    if (event.type === "turn.end") {
      terminal = true;
      failed = event.payload.outcome === "failed";
      // An explicit null withdraws a checkpoint previously announced by a worker.
      if (event.payload.checkpoint !== undefined) checkpoint = event.payload.checkpoint;
    }
  }
  if (!failed || !checkpoint?.retryable || !start || (start.payload.documentType ?? head.payload.documentType) !== "pptx") return;
  const messageId = start.payload.messageId;
  const message = events.find(e => e.type === "user.message" && e.seq < start.seq && e.payload.messageId === messageId);
  if (message?.type !== "user.message") return;
  const { sourceFile, template, resume_images } = start.payload;
  const request = resumeFailed({ prompt: message.payload.text, sourceFile, template, resume_images },
    { retryable: checkpoint.retryable, resume_checkpoint: checkpoint.path }, "failed");
  return { checkpoint, request, messageId, retryOf: turnId };
}

export function claimRecovery(store: SessionStore, sessionId: string, failedTurnId: string, newTurnId: string) {
  const events = store.read(sessionId);
  const active = new Set<string>();
  for (const e of events) {
    if (e.type === "turn.start") {
      if (e.payload.retryOf === failedTurnId || e.payload.turnId === newTurnId) throw new Error("Recovery already claimed");
      active.add(e.payload.turnId);
    }
    if (e.type === "turn.end") active.delete(e.payload.turnId);
  }
  if (active.size) throw new Error("Session already has an active turn");
  const recovery = recoveryForTurn(events, failedTurnId);
  if (!recovery || !newTurnId.trim()) throw new Error("No retryable checkpoint");
  const { prompt, ...settings } = recovery.request;
  const started = store.append(sessionId, { type: "turn.start", payload: {
    turnId: newTurnId, retryOf: failedTurnId, messageId: recovery.messageId, documentType: "pptx", ...settings,
  } }, events.length);
  return { turnId: newTurnId, seq: started.seq, prompt, ...settings };
}
