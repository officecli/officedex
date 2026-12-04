import type { AgentQuestion, AgentReference } from "./uiPort";
import type { DocumentType } from "./types";

export type SessionOutcome = "completed" | "failed" | "stopped" | "rejected";
export type GateKind = "pptx_brief" | "pptx_outline_gate" | "edit_review" | "sandbox_escalation" | "mcp_approval" | "question";
export interface RecordedCall { callId: string; name: string; args: Record<string, unknown> }
export interface SessionAttachment { fileId: string; name: string; mimeType?: string }
export interface SessionPayloads {
  "session.created": { title: string; folderId: string; origin?: "legacy-v1"; documentType?: DocumentType };
  "turn.start": { turnId: string; messageId: string; documentType?: DocumentType; retryOf?: string };
  "step.start": { turnId: string; stepId: string; label: string };
  "step.end": { turnId: string; stepId: string };
  "turn.end": { turnId: string; outcome: SessionOutcome; error?: string };
  "system.message": { text: string };
  "user.message": { messageId: string; text: string; mentions?: string[]; attachments?: SessionAttachment[]; reference?: AgentReference };
  "assistant.message": { turnId: string; text: string; calls?: RecordedCall[] };
  "assistant.attempt": { turnId: string; outcome: "failed" | "retry" | "cancelled"; reason: string };
  "tool.call": RecordedCall & { turnId: string };
  "tool.result": { turnId: string; callId: string; text: string; spill?: string; failed?: boolean };
  "client_tool.requested": RecordedCall & { turnId: string; fileId: string };
  "client_tool.resolved": { turnId: string; callId: string; result: unknown };
  "gate.requested": { turnId: string; gateId: string; kind: GateKind; question: AgentQuestion };
  "gate.resolved": { turnId: string; gateId: string; answer: string };
  "turn.intervene": { turnId: string; text: string };
  "turn.paused": { turnId: string; reason?: string };
  "turn.resumed": { turnId: string };
  "artifact.changed": { turnId: string; fileId: string; path: string; name: string };
  "compaction.applied": { throughSeq: number; summary: string };
}
export type SessionInput = {
  [K in keyof SessionPayloads]: { type: K; payload: SessionPayloads[K] }
}[keyof SessionPayloads];
export type SessionEvent = SessionInput & { schemaVersion: 1; sessionId: string; seq: number; at: number };
