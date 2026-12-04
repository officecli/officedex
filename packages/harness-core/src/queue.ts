import type { SessionEvent } from "../../contracts/src/session-events";
import type { AgentQuestion } from "../../contracts/src/uiPort";
import type { DocumentType } from "../../contracts/src/types";
import type { SessionStore } from "./session-store.ts";

type UserMessage = Extract<SessionEvent, { type: "user.message" }>["payload"];
type Gate = Extract<SessionEvent, { type: "gate.requested" }>["payload"];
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

function chooseNext(
  events: readonly SessionEvent[],
  held: ReadonlySet<string>,
  classify: (next: UserMessage) => "document" | "image",
): QueueAction {
  const queue = projectQueue(events);
  if (!queue.pending.length) return { kind: "hold", reason: "empty" };
  if (held.has(queue.pending[0].messageId)) return { kind: "hold", reason: queue.stopped ? "stopped" : "restored" };
  if (queue.gates.size) return { kind: "hold", reason: "gate" };
  const imageSlot = classify(queue.pending[0]) === "image" && queue.active.size < 4 &&
    [...queue.active.values()].every(type => type === "image");
  if (queue.active.size && !imageSlot) return { kind: "hold", reason: "busy" };
  return { kind: "start", message: queue.pending[0] };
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

  next(events: readonly SessionEvent[], action: "live" | "continue", classify: (message: UserMessage) =>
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
    }
    this.processed = events.length;
    if (action === "continue") this.held.clear();
    return chooseNext(events, this.held, classify);
  }

  claimNext(
    store: SessionStore,
    sessionId: string,
    action: "live" | "continue",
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

export function routeGateAnswer(question: AgentQuestion, reply: { text?: string; optionId?: string }) {
  const option = question.options.find(candidate => candidate.id === reply.optionId);
  if (option) return { kind: "answer" as const, gateId: question.id, optionId: option.id };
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
