import type { AgentOutlinePage, AgentOutlineTheme, AgentQuestion, AgentReference, AgentSuggestion } from "./uiPort";
import type { DocumentType } from "./types";

export type SessionOutcome = "completed" | "failed" | "stopped" | "rejected";
export type GateKind = "pptx_brief" | "pptx_outline_gate" | "edit_review" | "sandbox_escalation" | "mcp_approval" | "question";
export interface RecordedCall { callId: string; name: string; args: Record<string, unknown> }
export interface SessionAttachment { fileId: string; name: string; mimeType?: string }
export interface SessionBatchFile { fileId: string; name: string }
export interface SessionCheckpoint { path: string; retryable: boolean; readyPages?: number; totalPages?: number }
export type SessionEditResult =
  | { status: "no-changes" }
  | { status: "saved"; suggestion: AgentSuggestion }
  | { status: "unsaved"; editorChanged: boolean; reason: string };
export interface SessionPayloads {
  "session.created": { title: string; folderId: string; origin?: "legacy-v1"; documentType?: DocumentType; titleMode?: "auto" | "fixed"; modelId?: string };
  "session.model": { modelId: string };
  "session.titled": { title: string };
  "session.moved": { folderId: string };
  "turn.start": { turnId: string; messageId: string; documentType?: DocumentType; retryOf?: string; resumeDraftOf?: string; wordStage?: boolean;
    sourceFile?: string; template?: string; resume_images?: boolean; resume_checkpoint?: string; baseTaskId?: string; batch?: SessionBatchFile[] };
  "step.start": { turnId: string; stepId: string; label: string; fileId?: string };
  "step.end": { turnId: string; stepId: string; label?: string; reasoning?: string; failed?: boolean;
    outline?: AgentOutlinePage[]; outlineTheme?: AgentOutlineTheme; checkpoint?: SessionCheckpoint;
    item?: { fileId: string; status: "completed" | "failed" | "stopped"; error?: string; suggestion?: AgentSuggestion } };
  "turn.end": { turnId: string; outcome: SessionOutcome; error?: string; checkpoint?: SessionCheckpoint | null; edit?: SessionEditResult };
  "edit.reviewed": { turnId: string; suggestionId: string; fileId: string; action: "apply" | "undo" | "reject" };
  "system.message": { text: string };
  "user.message": { messageId: string; text: string; skillNames?: string[]; mcpServerIds?: string[]; intent?: "queue"; approvalMode?: "ask" | "auto" | "full"; mentions?: string[]; attachments?: SessionAttachment[]; reference?: AgentReference; contextFiles?: { id: string; folderId: string }[] };
  "queue.edited": { messageId: string; text: string; operationId: string };
  "queue.moved": { messageId: string; beforeId: string | null; operationId: string };
  "queue.removed": { messageId: string };
  "assistant.message": { turnId: string; text: string; calls?: RecordedCall[]; reasoning?: string };
  "assistant.attempt": { turnId: string; outcome: "failed" | "retry" | "cancelled"; reason: string };
  "tool.call": RecordedCall & { turnId: string };
  "tool.result": { turnId: string; callId: string; text: string; spill?: string; failed?: boolean; superseded?: boolean };
  "client_tool.requested": RecordedCall & { turnId: string; fileId: string };
  "client_tool.resolved": { turnId: string; callId: string; result: unknown };
  "gate.requested": { turnId: string; gateId: string; kind: GateKind; question: AgentQuestion; outline?: AgentOutlinePage[] };
  /** `answer` is the existing freeform/outline payload. `reason` is the original text of a typed tool rejection only. */
  "gate.resolved": { turnId: string; gateId: string; answer: string; replyId?: string; optionId?: string; reason?: string };
  "approval.revoked": { grantKey?: string; revokedAt?: number };
  "turn.intervene": { turnId: string; text: string; messageId?: string; fromQueue?: boolean };
  "draft.paragraph": { turnId: string; title: string; id: string; paragraph: import("./word-draft").DraftParagraph | null };
  "turn.paused": { turnId: string; reason?: string };
  "turn.resumed": { turnId: string };
  "artifact.changed": { turnId: string; fileId: string; path: string; name: string };
  "compaction.applied": { throughSeq: number; summary: string };
}
export type SessionInput = {
  [K in keyof SessionPayloads]: { type: K; payload: SessionPayloads[K] }
}[keyof SessionPayloads];
export type SessionEvent = SessionInput & { schemaVersion: 1; sessionId: string; seq: number; at: number };
