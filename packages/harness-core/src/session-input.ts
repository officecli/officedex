import type { SessionPayloads } from "../../contracts/src/session-events";
import type { AgentOutlinePage } from "../../contracts/src/uiPort";
import type { SessionStore } from "./session-store.ts";
import { outlineAnswer } from "./outline.ts";
import { projectQueue, routeGateAnswer } from "./queue.ts";

export type SessionReply = SessionPayloads["user.message"] & {
  gateId?: string;
  optionId?: string;
  outline?: readonly Pick<AgentOutlinePage, "slide" | "title">[];
};

export function submitSessionInput(store: SessionStore, sessionId: string, input: SessionReply) {
  const events = store.read(sessionId);
  if (events[0]?.type !== "session.created") throw new Error("Unknown session");
  const duplicate = events.find(event =>
    (event.type === "user.message" && event.payload.messageId === input.messageId) ||
    (event.type === "turn.intervene" && event.payload.messageId === input.messageId) ||
    (event.type === "gate.resolved" && event.payload.replyId === input.messageId));
  if (duplicate?.type === "turn.intervene") throw new Error("Message ID already used for different input");
  if (duplicate?.type === "user.message") {
    const original = duplicate.payload;
    const same = !input.gateId && !input.optionId && !input.outline && original.text === input.text &&
      original.intent === input.intent && original.approvalMode === input.approvalMode &&
      JSON.stringify(original.skillNames ?? []) === JSON.stringify(input.skillNames ?? []) &&
      JSON.stringify(original.mcpServerIds ?? []) === JSON.stringify(input.mcpServerIds ?? []) &&
      JSON.stringify(original.mentions ?? []) === JSON.stringify(input.mentions ?? []) &&
      JSON.stringify(original.contextFiles) === JSON.stringify(input.contextFiles) &&
      JSON.stringify((original.attachments ?? []).map(a => [a.fileId, a.name, a.mimeType])) ===
        JSON.stringify((input.attachments ?? []).map(a => [a.fileId, a.name, a.mimeType])) &&
      original.reference?.fileId === input.reference?.fileId && original.reference?.label === input.reference?.label &&
      original.reference?.text === input.reference?.text;
    if (!same) throw new Error("Message ID already used for different input");
    return { kind: "accepted" as const, seq: duplicate.seq };
  }
  if (duplicate?.type === "gate.resolved") {
    const request = events.find(event => event.type === "gate.requested" &&
      event.payload.turnId === duplicate.payload.turnId && event.payload.gateId === duplicate.payload.gateId);
    const question = request?.type === "gate.requested" ? request.payload : undefined;
    const reply = question && routeGateAnswer({ ...question.question, kind: question.kind }, input);
    const reason = reply?.kind === "answer" ? reply.reason : undefined;
    const answer = input.outline ? outlineAnswer(input.outline) : input.optionId ? "" : input.text.trim();
    if (input.intent || (input.gateId && input.gateId !== duplicate.payload.gateId) || input.optionId !== duplicate.payload.optionId ||
        answer !== duplicate.payload.answer || reason !== duplicate.payload.reason) throw new Error("Message ID already used for a different gate reply");
    return { kind: "accepted" as const, seq: duplicate.seq };
  }
  const { gates } = projectQueue(events);
  const pending = input.intent === "queue" ? [] : [...gates.values()];
  const gate = input.gateId ? pending.find(item => item.gateId === input.gateId) : pending.length === 1 ? pending[0] : undefined;
  if (!gate && (input.gateId || input.optionId || input.outline)) throw new Error("No matching open gate");
  if (pending.length > 1 && !gate) return { kind: "choose-gate" as const };
  if (gate) {
    const reply = routeGateAnswer({ ...gate.question, kind: gate.kind }, input);
    if (reply.kind === "choose-option") return { ...reply, gateId: gate.gateId };
    let answer = reply.text ?? "";
    if (input.outline) {
      if (gate.kind !== "pptx_outline_gate" || reply.optionId !== "approve") throw new Error("Outline requires approval");
      answer = outlineAnswer(input.outline);
    }
    const resolved = store.append(sessionId, { type: "gate.resolved", payload: {
      turnId: gate.turnId, gateId: gate.gateId, replyId: input.messageId, optionId: reply.optionId, answer,
      ...(reply.reason !== undefined && { reason: reply.reason }),
    } }, events.length);
    return { kind: "accepted" as const, seq: resolved.seq };
  }
  const { messageId, text, mentions, attachments, reference, approvalMode, intent, skillNames, mcpServerIds } = input;
  const recorded = store.append(sessionId, { type: "user.message", payload: { messageId, text, mentions, attachments, reference, approvalMode, intent, skillNames,
    ...(mcpServerIds?.length && { mcpServerIds }),
    ...(input.contextFiles && { contextFiles: input.contextFiles }) } }, events.length);
  return { kind: "accepted" as const, seq: recorded.seq };
}

type QueueMutation = { messageId: string; operationId: string } & ({ text: string } | { beforeId: string | null });

export function mutateQueue(store: SessionStore, sessionId: string, change: QueueMutation) {
  const events = store.read(sessionId);
  const previous = events.find(event => (event.type === "queue.edited" || event.type === "queue.moved") &&
    event.payload.operationId === change.operationId);
  const type = "text" in change ? "queue.edited" : "queue.moved";
  if (previous) {
    if (previous.type !== type || previous.payload.messageId !== change.messageId ||
      (previous.type === "queue.edited" ? !("text" in change) || previous.payload.text !== change.text
        : !("beforeId" in change) || previous.payload.beforeId !== change.beforeId)) {
      throw new Error("Queue operation ID already used");
    }
    return previous;
  }
  const pending = projectQueue(events).pending;
  if (!pending.some(item => item.messageId === change.messageId)) throw new Error("Message is no longer queued");
  if ("beforeId" in change && change.beforeId !== null &&
    (change.beforeId === change.messageId || !pending.some(item => item.messageId === change.beforeId))) {
    throw new Error("Queue position changed");
  }
  return "text" in change
    ? store.append(sessionId, { type: "queue.edited", payload: change }, events.length)
    : store.append(sessionId, { type: "queue.moved", payload: change }, events.length);
}

export function removeQueuedMessage(store: SessionStore, sessionId: string, messageId: string) {
  const events = store.read(sessionId);
  if (!projectQueue(events).pending.some(message => message.messageId === messageId)) return false;
  store.append(sessionId, { type: "queue.removed", payload: { messageId } }, events.length);
  return true;
}
