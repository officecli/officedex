import type { EditorClientToolName } from "./editor-bridge";
import type { SessionEvent } from "./session-events";

export type ClientToolResult = {
  type: "client_tool.result";
  /** Echoes the request ID, which the Host assigns uniquely across its sessions. */
  callId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
};

/** Offer this protocol followed by the bootstrap token; the Host selects only this protocol. */
export const hostStreamProtocol = "officedex";

export type ClientStreamMsg =
  | { type: "session.subscribe"; sessionId: string; afterSeq?: number }
  | { type: "session.unsubscribe"; sessionId: string }
  | ClientToolResult;

export const maxPresentationPreviewSvgBytes = 1024 * 1024;

export type PresentationPreviewFrame = {
  type: "pptx.vibe_ops";
  sessionId: string;
  taskId: string;
  slideIndex: number;
  phase: "draft" | "ready" | "repairing";
} & ({ svg: string } | { reason: "svg-too-large" });

export type ServerStreamMsg =
  | { type: "session.event"; sessionId: string; event: SessionEvent }
  | { type: "assistant.delta"; sessionId: string; turnId: string; delta: string; reasoningDelta?: string }
  | PresentationPreviewFrame
  | { type: "client_tool.request"; sessionId: string; callId: string; targetFileId: string; tool: EditorClientToolName; args: Record<string, unknown>; timeoutMs: number; attachmentEditId?: string }
  | { type: "artifact.changed"; fileId: string; filePath: string; sha256: string; source: "harness" | "officecli" | "sandbox" };
