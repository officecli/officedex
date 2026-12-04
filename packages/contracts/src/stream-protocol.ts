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

export type ClientStreamMsg =
  | { type: "auth"; token: string }
  | { type: "session.subscribe"; sessionId: string; afterSeq?: number }
  | { type: "session.unsubscribe"; sessionId: string }
  | ClientToolResult;

export type ServerStreamMsg =
  | { type: "session.event"; sessionId: string; event: SessionEvent }
  | { type: "assistant.delta"; sessionId: string; turnId: string; delta: string; reasoningDelta?: string }
  | { type: "pptx.vibe_ops"; sessionId: string; taskId: string; slideIndex: number; svg: string; phase: "draft" | "ready" | "repairing" }
  | { type: "client_tool.request"; sessionId: string; callId: string; targetFileId: string; tool: EditorClientToolName; args: Record<string, unknown>; timeoutMs: number }
  | { type: "artifact.changed"; fileId: string; filePath: string; sha256: string; source: "harness" | "officecli" | "sandbox" };
