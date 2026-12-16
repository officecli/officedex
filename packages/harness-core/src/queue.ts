import type { SessionEvent } from "../../contracts/src/session-events";
import type { AgentQuestion } from "../../contracts/src/uiPort";
import type { DocumentType } from "../../contracts/src/types";
import type { SessionStore } from "./session-store.ts";
import { canDeclineWithText } from "../../contracts/src/approval.ts";

type UserMessage = Extract<SessionEvent, { type: "user.message" }>["payload"];
type Gate = Extract<SessionEvent, { type: "gate.requested" }>["payload"];
export type QueueDispatch = "live" | "continue" | { messageId: string };
export type QueueAction =
  | { kind: "hold"; reason: "restored" | "stopped" | "busy" | "gate" | "empty" }
  | { kind: "start"; message: UserMessage };

export function projectQueue(events: readonly SessionEvent[]) {
  const pending = new Map<string, UserMessage>();
  const received = new Set<string>();
  const active = new Map<string, "document" | "image">();
  const gates = new Map<string, Gate>();
  let stopped = false;
  for (const event of events) {
    if (event.sessionId !== events[0].sessionId) throw new Error("Mixed session history");
    switch (event.type) {
      case "user.message":
        if (!received.has(event.payload.messageId)) {
          received.add(event.payload.messageId);
          pending.set(event.payload.messageId, event.payload);
        }
        break;
      case "turn.start":
        pending.delete(event.payload.messageId);
        active.set(event.payload.turnId, event.payload.documentType === "img" ? "image" : "document");
        stopped = false;
        break;
      case "queue.removed": pending.delete(event.payload.messageId); break;
      case "queue.edited": {
        const message = pending.get(event.payload.messageId);
        if (message) pending.set(message.messageId, { ...message, text: event.payload.text });
        break;
      }
      case "queue.moved": {
        const { messageId, beforeId } = event.payload;
        const message = pending.get(messageId);
        if (!message || beforeId === messageId || (beforeId !== null && !pending.has(beforeId))) break;
        const order = [...pending.values()].filter(item => item.messageId !== messageId);
        order.splice(beforeId === null ? order.length : order.findIndex(item => item.messageId === beforeId), 0, message);
        pending.clear();
        for (const item of order) pending.set(item.messageId, item);
        break;
      }
      case "turn.intervene":
        if (event.payload.fromQueue && event.payload.messageId) pending.delete(event.payload.messageId);
        break;
      case "turn.end":
        active.delete(event.payload.turnId);
        gates.delete(event.payload.turnId);
        stopped ||= event.payload.outcome === "stopped" || event.payload.outcome === "rejected";
        break;
      case "gate.requested":
        if (active.has(event.payload.turnId)) gates.set(event.payload.turnId, event.payload);
        break;
      case "gate.resolved":
        if (gates.get(event.payload.turnId)?.gateId === event.payload.gateId) gates.delete(event.payload.turnId);
        break;
    }
  }
  return { pending: [...pending.values()], active, gates, stopped };
}

export function canSteerQueued(message: UserMessage, active: UserMessage | undefined) {
  return Boolean(active && active.approvalMode === message.approvalMode &&
    !message.attachments?.length && !message.reference && !message.contextFiles &&
    (message.mentions ?? []).every(id => active.mentions?.includes(id)));
}

/** Read the final queued text that was claimed at the start of this turn. */
export function claimedMessage(events: readonly SessionEvent[], start: Extract<SessionEvent, { type: "turn.start" }>) {
  const original = events.find(event => event.type === "user.message" && event.payload.messageId === start.payload.messageId);
  if (original?.type !== "user.message") return;
  for (let index = start.seq - 2; index >= 0; index--) {
    const event = events[index];
    if (event.type === "queue.edited" && event.payload.messageId === start.payload.messageId) {
      return { ...original.payload, text: event.payload.text };
    }
  }
  return original.payload;
}

function chooseNext(
  events: readonly SessionEvent[],
  held: ReadonlySet<string>,
  classify: (next: UserMessage) => "document" | "image",
  requested?: string,
): QueueAction {
  const queue = projectQueue(events);
  const next = requested ? queue.pending.find(message => message.messageId === requested) : queue.pending[0];
  if (!next) return { kind: "hold", reason: "empty" };
  if (!requested && held.has(next.messageId)) return { kind: "hold", reason: queue.stopped ? "stopped" : "restored" };
  if (queue.gates.size) return { kind: "hold", reason: "gate" };
  const imageSlot = classify(next) === "image" && next.intent !== "queue" && queue.active.size < 4 &&
    [...queue.active.values()].every(type => type === "image");
  if (queue.active.size && !imageSlot) return { kind: "hold", reason: "busy" };
  return { kind: "start", message: next };
}

/** One instance per open session. Replaying a journal never grants permission to spend. */
export class SessionQueue {
  private held: Set<string>;
  private processed: number;
  private sessionId: string | undefined;

  constructor(restored: readonly SessionEvent[]) {
    this.held = new Set(projectQueue(restored).pending.map(message => message.messageId));
    this.processed = restored.length;
    this.sessionId = restored[0]?.sessionId;
  }

  next(events: readonly SessionEvent[], action: QueueDispatch, classify: (message: UserMessage) =>
    "document" | "image" = () => "document"): QueueAction {
    this.sessionId ??= events[0]?.sessionId;
    if (events.length < this.processed || (events.length && events[0].sessionId !== this.sessionId)) {
      throw new Error("Queue is bound to an append-only session");
    }
    for (let i = this.processed; i < events.length; i++) {
      const e = events[i];
      if (e.type === "turn.end" && (e.payload.outcome === "stopped" || e.payload.outcome === "rejected")) {
        for (const message of projectQueue(events.slice(0, i + 1)).pending) this.held.add(message.messageId);
      }
      if (e.type === "turn.start" || e.type === "queue.removed") this.held.delete(e.payload.messageId);
      if (e.type === "turn.intervene" && e.payload.fromQueue && e.payload.messageId) this.held.delete(e.payload.messageId);
    }
    this.processed = events.length;
    if (action === "continue") this.held.clear();
    return chooseNext(events, this.held, classify, typeof action === "object" ? action.messageId : undefined);
  }

  claimNext(
    store: SessionStore,
    sessionId: string,
    action: QueueDispatch,
    turnId: string,
    classify: (message: UserMessage) => DocumentType,
  ) {
    const events = store.read(sessionId);
    let documentType: DocumentType | undefined;
    const decision = this.next(events, action, message => {
      documentType = classify(message);
      return documentType === "img" ? "image" : "document";
    });
    if (decision.kind !== "start") return decision;
    if (!turnId || events.some(e => e.type === "turn.start" && e.payload.turnId === turnId)) {
      throw new Error("Expected a new turn ID");
    }
    // Claim the revision used to make the decision, before the caller sends
    // anything to a provider. Another process may have taken this same item.
    const claim = store.append(sessionId, {
      type: "turn.start", payload: { turnId, messageId: decision.message.messageId, documentType },
    }, events.length);
    return { ...decision, turnId, seq: claim.seq };
  }
}

export function routeGateAnswer(question: AgentQuestion, reply: { text?: string; optionId?: string }):
  { kind: "answer"; gateId: string; optionId?: string; text?: string; reason?: string } |
  { kind: "choose-option"; gateId: string } {
  const option = question.options.find(candidate => candidate.id === reply.optionId);
  if (option) return {
    kind: "answer" as const, gateId: question.id, optionId: option.id,
    ...(option.id === "reject" && reply.text?.trim() && canDeclineWithText(question) && { reason: reply.text }),
  };
  if (!reply.optionId && question.allowFreeform && reply.text?.trim()) {
    return { kind: "answer" as const, gateId: question.id, text: reply.text.trim() };
  }
  return { kind: "choose-option" as const, gateId: question.id };
}

export function cancelActiveTurns(events: readonly SessionEvent[], turnId: string) {
  const { active } = projectQueue(events);
  if (!active.has(turnId)) return [];
  return active.get(turnId) === "document"
    ? [turnId]
    : [...active].filter(([, type]) => type === "image").map(([id]) => id);
}

export interface BatchItem {
  fileId: string;
  name: string;
  status: "queued" | "running" | "completed" | "failed" | "stopped";
}
export function makeBatch(files: readonly { fileId: string; name: string }[]): BatchItem[] {
  const unique = new Map<string, BatchItem>();
  for (const { fileId, name } of files) if (/\.(docx|xlsx|pptx)$/i.test(name) && !unique.has(fileId)) {
    unique.set(fileId, { fileId, name, status: "queued" });
  }
  return unique.size >= 2 ? [...unique.values()] : [];
}
export function nextBatchItem(batch: readonly BatchItem[]) {
  return batch.some(item => item.status === "running") ? undefined : batch.find(item => item.status === "queued");
}
export function retryBatch(batch: readonly BatchItem[]): BatchItem[] {
  if (batch.some(item => item.status === "running")) throw new Error("Batch is still running");
  return batch.map(item => item.status === "completed" ? { ...item } : { ...item, status: "queued" });
}
