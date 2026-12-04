import { STATUS_CODES } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { maxPresentationPreviewSvgBytes } from "../../../packages/contracts/src/stream-protocol.ts";
import { checkConversationId, workspaceArtifactsSubscription } from "./session-id.mjs";

/** @typedef {import("../../../packages/contracts/src/stream-protocol").ServerStreamMsg} ServerStreamMsg */
/** @typedef {import("../../../packages/contracts/src/stream-protocol").ClientToolResult} ClientToolResult */
/** @typedef {import("../../../packages/contracts/src/session-events").SessionEvent} SessionEvent */

const path = "/v1/stream";
const protocol = "officedex";
const authTimeoutMs = 2_000;
const maxPayload = 1024 * 1024;
const maxQueuedBytes = 16 * 1024 * 1024;
const maxSubscriptions = 64;
const maxCachedPreviews = 32;

function rejectUpgrade(socket, status) {
  socket.once("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sessionIdIsValid(id) {
  if (id === workspaceArtifactsSubscription) return true;
  try { checkConversationId(id); } catch { return false; }
  return true;
}

function toolResult(message) {
  const { callId, ok, result, error } = message;
  if (typeof callId !== "string" || !callId || callId.length > 128 || typeof ok !== "boolean") return;
  if (error !== undefined && (!object(error) || typeof error.code !== "string" || typeof error.message !== "string")) return;
  return {
    type: "client_tool.result", callId, ok,
    ...(Object.hasOwn(message, "result") && { result }),
    ...(error && { error: { code: error.code, message: error.message } }),
  };
}

/**
 * @param {import("node:http").Server} server
 * @param {{
 *   authorizeRequest: (req: import("node:http").IncomingMessage) => number,
 *   validToken: (token: string) => boolean,
 *   readEvents: (sessionId: string) => readonly SessionEvent[] | Promise<readonly SessionEvent[]>,
 *   onToolResult?: (result: ClientToolResult, sessionId: string) => void | Promise<void>,
 * }} options
 */
export function attachStream(server, { authorizeRequest, validToken, readEvents, onToolResult }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    closeTimeout: 1_000,
    handleProtocols: offered => offered.has(protocol) ? protocol : false,
  });
  const clients = new Map();
  const toolRequests = new Map();
  const presentationTurns = new Map();
  const latestPreviews = new Map();
  let closing;

  function clearFinishedPreview(event) {
    if (event.type === "turn.end" && presentationTurns.get(event.sessionId) === event.payload.turnId) {
      presentationTurns.delete(event.sessionId);
      latestPreviews.delete(event.sessionId);
    }
  }

  function trackPresentation(event) {
    if (event.type === "turn.start" && event.payload.documentType === "pptx") {
      const { sessionId, payload: { turnId } } = event;
      if (presentationTurns.get(sessionId) === turnId) return;
      // The queue admits only one presentation turn per conversation.
      presentationTurns.set(sessionId, turnId);
      latestPreviews.delete(sessionId);
    } else clearFinishedPreview(event);
  }

  function forgetToolRequest(request) {
    clearTimeout(request.timer);
    toolRequests.delete(request.callId);
  }

  function trackToolRequest({ callId, sessionId, timeoutMs }) {
    if (typeof callId !== "string" || !callId || callId.length > 128 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
      throw new TypeError("Invalid client tool request");
    }
    if (toolRequests.has(callId)) throw new Error("Client tool call is already outstanding");
    const request = {
      callId, sessionId, deadline: performance.now() + timeoutMs, recipients: new WeakSet(),
      timer: setTimeout(() => toolRequests.delete(callId), timeoutMs).unref(),
    };
    toolRequests.set(callId, request);
    return request;
  }

  function requestIsOutstanding(request) {
    return toolRequests.get(request.callId) === request && performance.now() < request.deadline;
  }

  function encode(message) {
    const text = JSON.stringify(message);
    const size = Buffer.byteLength(text);
    return { text, size, seq: message.type === "session.event" ? message.event.seq : undefined,
      request: message.type === "client_tool.request" ? trackToolRequest(message) : undefined };
  }

  function send(socket, sub, frame) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (frame.seq !== undefined && frame.seq <= sub.seq) return;
    if (frame.request && !requestIsOutstanding(frame.request)) return;
    if (socket.bufferedAmount + frame.size > maxQueuedBytes) {
      socket.close(1009);
      return;
    }
    socket.send(frame.text);
    if (frame.request) frame.request.recipients.add(sub);
    if (frame.seq !== undefined) sub.seq = frame.seq;
  }

  function unsubscribe(state, sessionId) {
    const sub = state.subscriptions.get(sessionId);
    if (!sub) return;
    state.queuedBytes -= sub.queuedBytes;
    sub.pending = null;
    state.subscriptions.delete(sessionId);
  }

  async function subscribe(socket, state, sessionId, afterSeq) {
    unsubscribe(state, sessionId);
    if (state.subscriptions.size >= maxSubscriptions) return socket.close(1008);
    const sub = { seq: afterSeq, pending: sessionId === workspaceArtifactsSubscription ? null : [], queuedBytes: 0 };
    state.subscriptions.set(sessionId, sub);
    if (!sub.pending) return; // The workspace subscription has no journal.
    const current = () => socket.readyState === WebSocket.OPEN && state.subscriptions.get(sessionId) === sub;
    try {
      // Register first so publishes during a journal read can be sent after replay.
      const events = await readEvents(sessionId);
      if (!current()) return;
      for (const event of events) {
        if (!current()) return;
        if (event.sessionId !== sessionId) continue;
        clearFinishedPreview(event);
        if (event.seq <= sub.seq) continue;
        send(socket, sub, encode({ type: "session.event", sessionId, event }));
      }
      const pending = sub.pending;
      sub.pending = null;
      state.queuedBytes -= sub.queuedBytes;
      sub.queuedBytes = 0;
      for (const frame of pending) send(socket, sub, frame);
      const preview = latestPreviews.get(sessionId);
      if (preview) send(socket, sub, encode(preview));
    } catch {
      if (current()) socket.close(1011);
    }
  }

  async function receive(socket, state, bytes, binary) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (binary) return socket.close(1003);
    let message;
    try { message = JSON.parse(bytes.toString()); } catch { return socket.close(1007); }
    if (!object(message)) return socket.close(1008);

    try {
      if (!state.authenticated) {
        if (message.type !== "auth" || typeof message.token !== "string" || !validToken(message.token)) return socket.close(1008);
        state.authenticated = true;
        clearTimeout(state.authTimer);
        return;
      }
      switch (message.type) {
        case "session.subscribe":
        case "session.unsubscribe": {
          const { sessionId, afterSeq = 0 } = message;
          if (!sessionIdIsValid(sessionId)) return socket.close(1008);
          if (message.type === "session.unsubscribe") return unsubscribe(state, sessionId);
          if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return socket.close(1008);
          return await subscribe(socket, state, sessionId, afterSeq);
        }
        case "client_tool.result": {
          const result = toolResult(message);
          if (!onToolResult || !result) return socket.close(1008);
          const request = toolRequests.get(result.callId);
          const subscription = request && state.subscriptions.get(request.sessionId);
          if (!subscription || !requestIsOutstanding(request) || !request.recipients.has(subscription) ||
              (Object.hasOwn(message, "sessionId") && message.sessionId !== request.sessionId)) {
            return socket.close(1008);
          }
          // Consume the request before invoking the handler so a duplicate result cannot settle it.
          forgetToolRequest(request);
          await onToolResult(result, request.sessionId);
          return;
        }
        default:
          socket.close(1008);
      }
    } catch {
      socket.close(1011);
    }
  }

  function upgrade(req, socket, head) {
    if (authorizeRequest(req) !== 0) return rejectUpgrade(socket, 403);
    if (req.url?.split("?", 1)[0] !== path) return rejectUpgrade(socket, 404);
    if (req.url !== path) return rejectUpgrade(socket, 400);
    const offered = req.headers["sec-websocket-protocol"];
    let authenticated = false;
    if (offered !== undefined) {
      const names = offered.split(",").map(name => name.trim());
      if (names[0] !== protocol || names.length > 2) return rejectUpgrade(socket, 403);
      if (names.length === 2) {
        const token = names[1];
        if (!token || token === protocol || !validToken(token)) return rejectUpgrade(socket, 403);
        authenticated = true;
      }
    }
    wss.handleUpgrade(req, socket, head, client => {
      const state = { authenticated, subscriptions: new Map(), queuedBytes: 0, authTimer: undefined };
      clients.set(client, state);
      if (!state.authenticated) state.authTimer = setTimeout(() => client.close(1008), authTimeoutMs).unref();
      client.on("error", () => {}); // ws closes the connection after transport errors.
      client.once("close", () => {
        clearTimeout(state.authTimer);
        for (const sessionId of state.subscriptions.keys()) unsubscribe(state, sessionId);
        clients.delete(client);
      });
      client.on("message", (bytes, binary) => void receive(client, state, bytes, binary));
    });
  }

  server.on("upgrade", upgrade);
  return {
    /** @param {ServerStreamMsg} message */
    publish(message) {
      const global = message.type === "artifact.changed";
      const { sessionId } = message;
      if (sessionId === workspaceArtifactsSubscription) {
        if (message.type === "client_tool.request") throw new Error("No editor is subscribed to this session.");
        return;
      }
      if (message.type === "session.event") {
        if (message.event.sessionId !== sessionId) return;
        trackPresentation(message.event);
      }
      if (message.type === "client_tool.request") {
        let recipient;
        for (const [socket, state] of clients) {
          const sub = state.subscriptions.get(sessionId);
          if (!sub || !state.authenticated || socket.readyState !== WebSocket.OPEN) continue;
          if (recipient) throw new Error("Multiple editors are subscribed. Close the extra connections and try again.");
          recipient = { socket, sub };
        }
        if (!recipient) throw new Error("No editor is subscribed to this session.");
        const { socket, sub } = recipient;
        if (sub.pending) throw new Error("The editor is still connecting to this session. Try again.");
        const frame = encode(message);
        try {
          send(socket, sub, frame);
          if (!frame.request.recipients.has(sub)) throw new Error("The editor request could not be delivered.");
        } catch (error) {
          forgetToolRequest(frame.request);
          throw error;
        }
        return;
      }
      const isPreview = message.type === "pptx.vibe_ops";
      if (isPreview) {
        if (presentationTurns.get(sessionId) !== message.taskId) return;
        if ("svg" in message && Buffer.byteLength(message.svg) > maxPresentationPreviewSvgBytes) {
          const { type, taskId, slideIndex, phase } = message;
          message = { type, sessionId, taskId, slideIndex, phase, reason: "svg-too-large" };
        }
        latestPreviews.delete(sessionId);
        latestPreviews.set(sessionId, message);
        if (latestPreviews.size > maxCachedPreviews) latestPreviews.delete(latestPreviews.keys().next().value);
      }
      let frame;
      for (const [socket, state] of clients) {
        if (!state.authenticated || socket.readyState !== WebSocket.OPEN) continue;
        // Artifact invalidations are workspace-wide and have no sessionId on the wire.
        const sub = global ? undefined : state.subscriptions.get(sessionId);
        if (global ? !state.subscriptions.size : !sub) continue;
        // Catching up subscribers get the current preview once after journal replay.
        if (isPreview && sub?.pending) continue;
        frame ??= encode(message);
        if (sub?.pending) {
          if (frame.seq !== undefined && frame.seq <= sub.seq) continue;
          if (state.queuedBytes + frame.size > maxQueuedBytes) {
            socket.close(1009);
            continue;
          }
          sub.pending.push(frame);
          sub.queuedBytes += frame.size;
          state.queuedBytes += frame.size;
        } else {
          send(socket, sub, frame);
        }
      }
    },
    close() {
      if (closing) return closing;
      server.off("upgrade", upgrade);
      closing = new Promise(resolve => wss.close(resolve));
      presentationTurns.clear();
      latestPreviews.clear();
      for (const request of toolRequests.values()) forgetToolRequest(request);
      for (const socket of clients.keys()) socket.terminate();
      return closing;
    },
  };
}
