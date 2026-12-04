import { isEditorClientToolName, parseEditorClientTool, type EditorClientTool } from "@officedex/contracts/editor-bridge";
import type { ClientStreamMsg, ClientToolResult } from "@officedex/contracts/stream-protocol";
import type { FileMeta } from "../shared/uiPort";
import { checkedHostOrigin, type HostConnection } from "./hostHttp";
import { reportHostSessionDisconnected, reportHostSessionEvent, reportHostSessionSubscribed } from "./hostSessions";

type ExecuteClientTool = (targetFileId: string, callId: string, operation: EditorClientTool) => Promise<unknown>;
export type ActiveClientEditor = Pick<FileMeta, "id" | "type"> & { execute: ExecuteClientTool };

const reconnectMinMs = 250;
const reconnectMaxMs = 4_000;
const maxCallIds = 4_096;
const maxResultBytes = 1024 * 1024;
const maxTimeoutMs = 2 ** 31 - 1;
const recentCallMs = 60_000;
const encoder = new TextEncoder();
const retiring = new Map<string, Promise<void>>();

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validSessionId(id: string) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
}

function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const suitePrefixes = { doc: ["word."], slides: ["presentation."], sheet: ["sheet.", "workbook."] } as const;

function failure(callId: string, code: string, message: string): ClientToolResult {
  return { type: "client_tool.result", callId, ok: false, error: { code, message } };
}

function resultFrame(result: ClientToolResult) {
  try {
    const frame = JSON.stringify(result);
    if (frame.length <= maxResultBytes && encoder.encode(frame).byteLength <= maxResultBytes) return frame;
  } catch {
    return JSON.stringify(failure(result.callId, "invalid-result", "The editor returned an invalid result."));
  }
  return JSON.stringify(failure(result.callId, "result-too-large", "The editor result is too large."));
}

interface SubscribeOptions {
  connection: () => Promise<HostConnection>;
  sessionId: string;
  activeEditor: () => ActiveClientEditor | null;
  seenCalls: Map<string, number>;
}

/** On navigation, finish acknowledged work on its original socket before unsubscribing. */
export function subscribeHostEditorTools({ connection, sessionId, activeEditor, seenCalls }: SubscribeOptions): () => void {
  if (!validSessionId(sessionId)) return () => {};
  let disposed = false;
  let socket: WebSocket | undefined;
  let socketClosure: Promise<void> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let retryMs = reconnectMinMs;
  let afterSeq = 0;
  let previousHost: HostConnection | undefined;
  const running = new Map<string, number>();
  let retireTimer: ReturnType<typeof setTimeout> | undefined;

  const current = (stream: WebSocket) => socket === stream && stream.readyState === WebSocket.OPEN;
  function send(stream: WebSocket, message: ClientStreamMsg) {
    if (current(stream)) stream.send(JSON.stringify(message));
  }

  function scheduleReconnect() {
    if (disposed || reconnect !== undefined) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      void connect();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, reconnectMaxMs);
  }

  async function handleTool(stream: WebSocket, msg: Record<string, unknown>) {
    const { callId, targetFileId, tool, args, timeoutMs } = msg;
    if (typeof callId !== "string" || !callId.trim() || callId.length > 128) return;
    const now = performance.now();
    for (const [id, expires] of seenCalls) if (expires <= now) seenCalls.delete(id);
    // The Host consumes the first reply and rejects a second. Reconnect replays journal
    // events only, and an editor command already dispatched may have changed the file.
    if (seenCalls.has(callId) || seenCalls.size >= maxCallIds) return;
    const validTimeout = coordinate(timeoutMs) && timeoutMs > 0 && timeoutMs <= maxTimeoutMs;
    const deadline = now + (validTimeout ? timeoutMs : recentCallMs);
    seenCalls.set(callId, Math.max(deadline, now + recentCallMs));
    const respond = (result: ClientToolResult) => {
      if (!current(stream) || performance.now() >= deadline) return;
      try { stream.send(resultFrame(result)); } catch { stream.close(); }
    };
    if (!validTimeout || typeof targetFileId !== "string" || !targetFileId.trim() || !object(args)) {
      respond(failure(callId, "invalid-request", "Invalid editor tool request."));
      return;
    }
    if (!isEditorClientToolName(tool)) {
      respond(failure(callId, "unknown-tool", "Unsupported editor tool."));
      return;
    }
    const operation = parseEditorClientTool(tool, args);
    if (!operation) {
      respond(failure(callId, "invalid-arguments", "Invalid editor tool arguments."));
      return;
    }
    const editor = activeEditor();
    if (!editor || editor.id !== targetFileId || editor.type === "image" ||
        !suitePrefixes[editor.type].some(prefix => operation.tool.startsWith(prefix))) {
      respond(failure(callId, "editor-unavailable", "The requested editor is not active."));
      return;
    }
    running.set(callId, deadline);
    try {
      const result = await editor.execute(targetFileId, callId, operation);
      respond({ type: "client_tool.result", callId, ok: true, result });
    } catch {
      respond(failure(callId, "editor-tool-failed", "The editor could not complete the tool request."));
    } finally {
      running.delete(callId);
      if (disposed && !running.size) retire();
    }
  }

  async function connect() {
    try {
      while (retiring.has(sessionId)) await retiring.get(sessionId);
      if (disposed) return;
      const credentials = await connection();
      if (disposed) return;
      const url = checkedHostOrigin(credentials);
      url.protocol = "ws:";
      url.pathname = "/v1/stream";
      if (previousHost?.origin !== credentials.origin || previousHost.token !== credentials.token) afterSeq = 0;
      previousHost = credentials;
      const stream = socket = new WebSocket(url);
      let closed!: () => void;
      const closure = new Promise<void>(resolve => { closed = resolve; });
      socketClosure = closure;
      let subscribed = false;
      let confirmed = false;
      stream.onopen = () => {
        if (disposed || !current(stream) || subscribed) return;
        try {
          send(stream, { type: "auth", token: credentials.token });
          // Replay the last known frame on reconnect, even when nothing new happened.
          send(stream, { type: "session.subscribe", sessionId, ...(afterSeq > 1 && { afterSeq: afterSeq - 1 }) });
          subscribed = true;
        } catch {
          stream.close();
        }
      };
      stream.onmessage = event => {
        if (disposed || !subscribed || !current(stream) || typeof event.data !== "string") return;
        let msg: unknown;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!object(msg) || msg.sessionId !== sessionId) return;
        if (msg.type === "session.event" && object(msg.event) && msg.event.schemaVersion === 1 && msg.event.sessionId === sessionId &&
            coordinate(msg.event.seq) && msg.event.seq > 0 &&
            (msg.event.seq > afterSeq || (!confirmed && msg.event.seq === afterSeq))) {
          afterSeq = msg.event.seq;
          retryMs = reconnectMinMs;
          if (confirmed) reportHostSessionEvent(sessionId, stream);
          else {
            confirmed = true;
            reportHostSessionSubscribed(sessionId, stream);
          }
        } else if (msg.type === "client_tool.request") {
          retryMs = reconnectMinMs;
          void handleTool(stream, msg);
        }
      };
      stream.onclose = () => {
        reportHostSessionDisconnected(sessionId, stream);
        closed();
        if (socket !== stream) return;
        socket = undefined;
        running.clear();
        clearTimeout(retireTimer);
        scheduleReconnect();
      };
    } catch {
      scheduleReconnect();
    }
  }

  function retire() {
    clearTimeout(retireTimer);
    const stream = socket;
    if (stream) {
      try { send(stream, { type: "session.unsubscribe", sessionId }); } catch {}
    }
    socket = undefined;
    stream?.close();
  }
  void connect();
  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(reconnect);
    if (socket && socketClosure) {
      reportHostSessionDisconnected(sessionId, socket);
      const closure = socketClosure;
      retiring.set(sessionId, closure);
      void closure.then(() => {
        if (retiring.get(sessionId) === closure) retiring.delete(sessionId);
      });
    }
    if (!running.size) return retire();
    retireTimer = setTimeout(retire, Math.max(0, Math.max(...running.values()) - performance.now()));
  };
}
