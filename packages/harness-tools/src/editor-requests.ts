import type { ClientToolResult, ServerStreamMsg } from "../../contracts/src/stream-protocol";
import type { SessionEvent, SessionInput } from "../../contracts/src/session-events";
import { attachmentEditTimeoutMs, isAttachmentEditId } from "../../contracts/src/editor-bridge.ts";

type Request = Extract<ServerStreamMsg, { type: "client_tool.request" }>;
type Dispatch = Omit<Request, "type" | "callId"> & { turnId: string };
type EditorEvent = Extract<SessionInput, { type: "client_tool.requested" | "client_tool.resolved" }>;
type Append = (sessionId: string, event: EditorEvent) => SessionEvent;
type Pending = { sessionId: string; finish(result?: ClientToolResult, error?: Error): void };

export class EditorRequests {
  private readonly pending = new Map<string, Pending>();
  private readonly publish: (request: Request) => void;
  private readonly append: Append;
  private closed = false;
  constructor(publish: (request: Request) => void, append: Append) {
    this.publish = publish;
    this.append = append;
  }

  dispatch(input: Dispatch, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Editor connection closed"));
    if (!input.sessionId || !input.turnId || !input.targetFileId || !Number.isSafeInteger(input.timeoutMs) ||
        input.timeoutMs <= 0 || input.timeoutMs > 2 ** 31 - 1) {
      throw new Error("Invalid editor request");
    }
    if (input.attachmentEditId !== undefined && (!isAttachmentEditId(input.attachmentEditId) ||
        input.tool !== "word.replaceExact" || input.timeoutMs !== attachmentEditTimeoutMs)) {
      throw new Error("Invalid attachment editor request");
    }
    const callId = input.attachmentEditId ?? crypto.randomUUID();
    if (this.pending.has(callId)) throw new Error("Editor request is already pending");
    const { turnId, ...request } = input;
    return new Promise((resolve, reject) => {
      const abort = () => finish(undefined, new Error("Editor request cancelled"));
      const timer = setTimeout(() => finish(undefined, new Error("Editor result unknown after timeout")), input.timeoutMs);
      const finish = (result?: ClientToolResult, error?: Error) => {
        if (!this.pending.delete(callId)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!result) return reject(error);
        try {
          this.append(input.sessionId, { type: "client_tool.resolved", payload: { turnId, callId, result } });
          if (result.ok) resolve(result.result);
          else reject(new Error(result.error?.message || "Editor command failed"));
        } catch (cause) { reject(cause); }
      };
      this.pending.set(callId, { sessionId: input.sessionId, finish });
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.append(input.sessionId, { type: "client_tool.requested", payload: {
          turnId, callId, fileId: input.targetFileId, name: input.tool, args: input.args,
        } });
        if (this.pending.has(callId)) this.publish({ ...request, type: "client_tool.request", callId });
      }
      catch (error) { finish(undefined, error instanceof Error ? error : new Error("Editor dispatch failed")); }
    });
  }

  receive(result: ClientToolResult, sessionId: string): boolean {
    const pending = this.pending.get(result.callId);
    if (!pending || pending.sessionId !== sessionId) return false;
    pending.finish(result);
    return true;
  }

  close() {
    this.closed = true;
    for (const pending of this.pending.values()) pending.finish(undefined, new Error("Editor connection closed"));
  }
}
