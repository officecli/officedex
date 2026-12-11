import { STATUS_CODES } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  hostStreamProtocol,
  isLivePreviewCursor,
  isValidPreviewCursor,
  isValidPreviewReplayRequest,
  isValidPreviewSlideIndex,
  maxPresentationPreviewSvgBytes,
  maxPresentationPreviewTaskBytes,
  maxPresentationPreviewWireBytes,
  parseLivePresentationFrameHeader,
  validateSlidePreviewImages,
} from "../../../packages/contracts/src/stream-protocol.ts";
import { checkConversationId, workspaceArtifactsSubscription } from "./session-id.mjs";
import { createLivePreviewCache } from "./live-preview-cache.mjs";

/** @typedef {import("../../../packages/contracts/src/stream-protocol").ServerStreamMsg} ServerStreamMsg */
/** @typedef {import("../../../packages/contracts/src/stream-protocol").ClientToolResult} ClientToolResult */
/** @typedef {import("../../../packages/contracts/src/session-events").SessionEvent} SessionEvent */

const path = "/v1/stream";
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
export function attachStream(server, { authorizeRequest, validToken, readEvents, onToolResult, previewBackpressure = {} }) {
  const highWaterBytes =
    Number.isSafeInteger(previewBackpressure.highWaterBytes) && previewBackpressure.highWaterBytes > 0
      ? Math.min(previewBackpressure.highWaterBytes, maxQueuedBytes)
      : maxQueuedBytes / 2;
  const backpressureStallTimeoutMs =
    Number.isSafeInteger(previewBackpressure.stallTimeoutMs) && previewBackpressure.stallTimeoutMs > 0
      ? previewBackpressure.stallTimeoutMs
      : 5_000;
  const backpressurePollMs =
    Number.isSafeInteger(previewBackpressure.pollMs) && previewBackpressure.pollMs > 0
      ? previewBackpressure.pollMs
      : 15;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    closeTimeout: 1_000,
    handleProtocols: () => hostStreamProtocol,
  });
  const clients = new Map();
  const toolRequests = new Map();
  const presentationTurns = new Map();
  const sessionPreviews = new Map();
  const officePreviews = createLivePreviewCache();
  let nextPreviewEpoch = 0;
  let closing;

  function wakeSessionPreviewBackpressure(sessionId) {
    for (const state of clients.values()) {
      const sub = state.subscriptions.get(sessionId);
      sub?.cancelBackpressure?.();
      sub?.cancelPreviewResume?.();
      sub?.cancelDeferredPreviewResume?.();
    }
  }

  function flushFittablePreviews(sessionId) {
    const deck = sessionPreviews.get(sessionId);
    if (!deck || presentationTurns.get(sessionId) !== deck.taskId) return;
    for (const [socket, state] of clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const sub = state.subscriptions.get(sessionId);
      if (!sub || sub.pending) continue;
      const entries = collectPreviewReplayEntries(deck, sub.previewCursor);
      for (const entry of entries) {
        const encoded = encode(entry.frame);
        if (!canFitLivePreview(socket, encoded.size)) break;
        socket.send(encoded.text);
        updateSubPreviewCursor(sub, entry.frame);
      }
    }
  }

  function clearFinishedPreview(event) {
    if (event.type === "turn.end" && presentationTurns.get(event.sessionId) === event.payload.turnId) {
      if (event.payload.outcome === "completed") {
        // Only on successful completion, synchronously flush any remaining cached preview frames
        // that already fit within `previewSendLimit` (never waiting or delaying `turn.end`).
        // Stopped, failed, or cancelled turns discard previews immediately.
        flushFittablePreviews(event.sessionId);
      }
      presentationTurns.delete(event.sessionId);
      sessionPreviews.delete(event.sessionId);
      wakeSessionPreviewBackpressure(event.sessionId);
    }
  }

  function trackPresentation(event) {
    if (event.type === "turn.start" && event.payload.documentType === "pptx") {
      const { sessionId, payload: { turnId } } = event;
      if (presentationTurns.get(sessionId) === turnId) return;
      // The queue admits only one presentation turn per conversation.
      presentationTurns.set(sessionId, turnId);
      sessionPreviews.delete(sessionId);
      wakeSessionPreviewBackpressure(sessionId);
    } else clearFinishedPreview(event);
  }

  function validAttemptId(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 128 ? value : undefined;
  }

  function normalizePreviewMessage(sessionId, message) {
    const { taskId, slideIndex, phase } = message;
    if (typeof taskId !== "string" || !taskId.trim() || taskId.length > 128) return undefined;
    const attemptId = validAttemptId(message.attemptId);
    if (message.reset === true) {
      return {
        kind: "reset",
        frame: { type: "pptx.vibe_ops", sessionId, taskId, ...(attemptId && { attemptId }), reset: true },
      };
    }
    if (!isValidPreviewSlideIndex(slideIndex)) return undefined;
    if (phase !== "draft" && phase !== "ready" && phase !== "repairing") return undefined;
    const { totalSlides } = message;
    const runtimeHeader = message.liveProtocol === 2 ? parseLivePresentationFrameHeader(message) : undefined;
    if (message.liveProtocol !== undefined && !runtimeHeader) return undefined;
    const base = { type: "pptx.vibe_ops", sessionId, taskId, ...(attemptId && { attemptId }), slideIndex, phase,
      ...runtimeHeader,
      ...(typeof totalSlides === "number" && isValidPreviewSlideIndex(totalSlides - 1) && { totalSlides }) };
    if (phase !== "ready" && !runtimeHeader) return undefined;
    if (phase === "repairing") return { kind: "advisory", frame: base };
    if (phase === "draft") {
      if (typeof message.svg !== "string" || Buffer.byteLength(message.svg) > maxPresentationPreviewSvgBytes) return undefined;
      const validated = validateSlidePreviewImages(message.svg, undefined);
      if (!validated.ok || Buffer.byteLength(validated.svg) > maxPresentationPreviewSvgBytes) return undefined;
      const frame = { ...base, svg: validated.svg };
      return serializedSize(frame) <= maxPresentationPreviewWireBytes ? { kind: "advisory", frame } : undefined;
    }
    if (
      message.reason === "svg-too-large" ||
      message.reason === "preview-budget-exceeded" ||
      message.reason === "invalid-assets"
    ) {
      return { kind: "slide", frame: { ...base, reason: message.reason } };
    }
    if (typeof message.svg !== "string" || !message.svg.trim()) return undefined;
    const svgBytes = Buffer.byteLength(message.svg);
    if (svgBytes > maxPresentationPreviewSvgBytes) {
      return { kind: "slide", frame: { ...base, reason: "svg-too-large" } };
    }
    const validatedImages = validateSlidePreviewImages(message.svg, message.assets);
    if (!validatedImages.ok) {
      return {
        kind: "slide",
        frame: {
          ...base,
          reason: validatedImages.reason === "asset-too-large" ? "svg-too-large" : "invalid-assets",
        },
      };
    }
    const normalizedSvg = validatedImages.svg;
    if (Buffer.byteLength(normalizedSvg) > maxPresentationPreviewSvgBytes) {
      return { kind: "slide", frame: { ...base, reason: "svg-too-large" } };
    }
    return {
      kind: "slide",
      frame: { ...base, svg: normalizedSvg, ...(validatedImages.assets ? { assets: validatedImages.assets } : {}) },
    };
  }

  function serializedSize(message) {
    return Buffer.byteLength(JSON.stringify(message));
  }

  function storeDeck(sessionId, deck) {
    sessionPreviews.delete(sessionId);
    sessionPreviews.set(sessionId, deck);
    if (sessionPreviews.size > maxCachedPreviews) {
      sessionPreviews.delete(sessionPreviews.keys().next().value);
    }
  }

  function recordPreviewSlide(sessionId, normalized) {
    if (normalized.kind === "advisory") {
      const { frame } = normalized;
      const deck = sessionPreviews.get(sessionId);
      if (deck?.taskId === frame.taskId && deck.attemptId === frame.attemptId && deck.slides.has(frame.slideIndex)) return null;
      return { stamped: frame, evictedFrames: [] };
    }
    if (normalized.kind === "reset") {
      const resetFrame = normalized.frame;
      const deck = {
        taskId: resetFrame.taskId,
        attemptId: resetFrame.attemptId,
        epoch: ++nextPreviewEpoch,
        nextRevision: 0,
        resetEntry: null,
        slides: new Map(),
        totalBytes: 0,
      };
      const revision = ++deck.nextRevision;
      const stamped = { ...resetFrame, epoch: deck.epoch, revision };
      const bytes = serializedSize(stamped);
      deck.resetEntry = { frame: stamped, bytes, revision };
      deck.totalBytes = bytes;
      storeDeck(sessionId, deck);
      return { stamped, evictedFrames: [] };
    }

    const { frame: baseFrame } = normalized;
    const { taskId, attemptId, slideIndex } = baseFrame;
    let deck = sessionPreviews.get(sessionId);
    if (
      !deck ||
      deck.taskId !== taskId ||
      (attemptId !== undefined && deck.attemptId !== undefined && deck.attemptId !== attemptId)
    ) {
      deck = {
        taskId,
        attemptId,
        epoch: ++nextPreviewEpoch,
        nextRevision: 0,
        resetEntry: null,
        slides: new Map(),
        totalBytes: 0,
      };
    } else if (attemptId !== undefined && deck.attemptId === undefined) {
      deck.attemptId = attemptId;
    }
    storeDeck(sessionId, deck);

    const existing = deck.slides.get(slideIndex);
    if (baseFrame.liveProtocol === 2 && existing?.frame.liveProtocol === 2 &&
        baseFrame.revision <= existing.frame.revision) return null;
    if (existing) {
      deck.totalBytes -= existing.bytes;
      deck.slides.delete(slideIndex);
    }

    const makeReasonFrame = reason => ({
      type: baseFrame.type,
      sessionId,
      taskId,
      ...(attemptId && { attemptId }),
      slideIndex,
      phase: baseFrame.phase,
      ...(baseFrame.liveProtocol === 2 && { liveProtocol: 2, seq: baseFrame.seq, revision: baseFrame.revision }),
      reason,
    });

    // Account for actual serialized UTF-8 wire bytes of the final JSON frame (including warning frames).
    let frame = baseFrame;
    let nextBytes = serializedSize({ ...frame, epoch: deck.epoch, revision: deck.nextRevision + 1 });
    if ("svg" in frame && nextBytes > maxPresentationPreviewWireBytes) {
      frame = makeReasonFrame("svg-too-large");
      nextBytes = serializedSize({ ...frame, epoch: deck.epoch, revision: deck.nextRevision + 1 });
    }

    const evictedFrames = [];
    while (deck.totalBytes + nextBytes > maxPresentationPreviewTaskBytes) {
      let victim;
      for (const [oldIndex, oldEntry] of deck.slides) {
        if ("svg" in oldEntry.frame) {
          victim = [oldIndex, oldEntry];
          break;
        }
      }
      if (!victim) break;
      const [oldIndex, oldEntry] = victim;
      deck.totalBytes -= oldEntry.bytes;
      const { type, taskId: oldTaskId, attemptId: oldAttemptId, slideIndex: oldSlideIndex, phase: oldPhase } = oldEntry.frame;
      const evictRevision = ++deck.nextRevision;
      const evictedFrame = {
        type,
        sessionId,
        taskId: oldTaskId,
        ...(oldAttemptId && { attemptId: oldAttemptId }),
        slideIndex: oldSlideIndex,
        phase: oldPhase,
        epoch: deck.epoch,
        revision: evictRevision,
        reason: "preview-budget-exceeded",
        evictedFromCache: true,
        ...(oldEntry.frame.liveProtocol === 2 && { liveProtocol: 2, seq: oldEntry.frame.seq,
          revision: oldEntry.frame.revision, cacheRevision: evictRevision }),
      };
      const evictedBytes = serializedSize(evictedFrame);
      deck.slides.delete(oldIndex);
      deck.slides.set(oldIndex, { frame: evictedFrame, bytes: evictedBytes, revision: evictRevision });
      deck.totalBytes += evictedBytes;
      evictedFrames.push(evictedFrame);

      // Recompute candidate bytes after revision increment so digit expansion is accounted for accurately.
      nextBytes = serializedSize({ ...frame, epoch: deck.epoch, revision: deck.nextRevision + 1 });
      if ("svg" in frame && nextBytes > maxPresentationPreviewWireBytes) {
        frame = makeReasonFrame("svg-too-large");
        nextBytes = serializedSize({ ...frame, epoch: deck.epoch, revision: deck.nextRevision + 1 });
      }
    }

    if (deck.totalBytes + nextBytes > maxPresentationPreviewTaskBytes && "svg" in frame) {
      frame = makeReasonFrame("preview-budget-exceeded");
      nextBytes = serializedSize({ ...frame, epoch: deck.epoch, revision: deck.nextRevision + 1 });
    }
    while (deck.totalBytes + nextBytes > maxPresentationPreviewTaskBytes && deck.slides.size > 0) {
      const oldestKey = deck.slides.keys().next().value;
      const oldest = deck.slides.get(oldestKey);
      deck.slides.delete(oldestKey);
      deck.totalBytes -= oldest.bytes;
    }

    const revision = ++deck.nextRevision;
    const stamped = frame.liveProtocol === 2
      ? { ...frame, epoch: deck.epoch, cacheRevision: revision }
      : { ...frame, epoch: deck.epoch, revision };
    const finalBytes = serializedSize(stamped);
    deck.slides.set(slideIndex, { frame: stamped, bytes: finalBytes, revision });
    deck.totalBytes += finalBytes;
    return { stamped, evictedFrames };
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
      droppable: message.type === "assistant.delta" ||
        (message.type === "step.progress" && (message.heartbeat === true || typeof message.reasoningDelta === "string")),
      request: message.type === "client_tool.request" ? trackToolRequest(message) : undefined };
  }

  function send(socket, sub, frame) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (frame.seq !== undefined && frame.seq <= sub.seq) return false;
    if (frame.request && !requestIsOutstanding(frame.request)) return false;
    if (frame.droppable && socket.bufferedAmount + frame.size > maxQueuedBytes / 2) return false;
    if (socket.bufferedAmount + frame.size > maxQueuedBytes) {
      socket.close(1009);
      return false;
    }
    socket.send(frame.text);
    if (frame.request) frame.request.recipients.add(sub);
    if (frame.seq !== undefined) sub.seq = frame.seq;
    return true;
  }

  // Reserve 25% of `maxQueuedBytes` (at least 256 KiB) for critical session events (`turn.end`,
  // `client_tool.request`, `artifact.changed`) so live `pptx.vibe_ops` previews NEVER cause `1009`.
  const previewSendLimit = Math.max(256 * 1024, Math.floor(maxQueuedBytes * 0.75));
  const previewEmptySocketLimit = Math.max(256 * 1024, maxQueuedBytes - 256 * 1024);

  function canFitLivePreview(socket, neededBytes) {
    return (
      socket.bufferedAmount + neededBytes <= previewSendLimit ||
      (socket.bufferedAmount === 0 && neededBytes <= previewEmptySocketLimit)
    );
  }

  function collectPreviewReplayEntries(deck, cursor) {
    const sameEpoch = cursor && cursor.taskId === deck.taskId && cursor.epoch === deck.epoch;
    const minRevision = sameEpoch ? cursor.revision : 0;
    const entries = [];
    if (deck.resetEntry && deck.resetEntry.revision > minRevision) {
      entries.push(deck.resetEntry);
    }
    for (const entry of deck.slides.values()) {
      if (entry.revision > minRevision) entries.push(entry);
    }
    entries.sort((a, b) => a.revision - b.revision);
    return entries;
  }

  function updateSubPreviewCursor(sub, outbound) {
    const cacheRevision = outbound?.cacheRevision ?? outbound?.revision;
    if (
      sub &&
      typeof outbound?.taskId === "string" &&
      typeof outbound?.epoch === "number" &&
      typeof cacheRevision === "number"
    ) {
      sub.previewCursor = { taskId: outbound.taskId, epoch: outbound.epoch, revision: cacheRevision };
    }
  }

  function hasEarlierUnsentPreview(sessionId, sub, outbound) {
    const deck = sessionPreviews.get(sessionId);
    if (!deck || deck.taskId !== outbound.taskId || deck.epoch !== outbound.epoch) return true;
    const entries = collectPreviewReplayEntries(deck, sub.previewCursor);
    return entries.length > 0 && entries[0].revision < (outbound.cacheRevision ?? outbound.revision);
  }

  function scheduleDeferredPreviewResume(socket, state, sessionId, sub) {
    sub.cancelPreviewResume?.();
    if (sub.cancelDeferredPreviewResume || sub.previewDraining) return;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      if (sub.cancelDeferredPreviewResume === cancel) {
        sub.cancelDeferredPreviewResume = undefined;
      }
    };
    sub.cancelDeferredPreviewResume = cancel;
    // Defer resume to a microtask and re-verify active turn/deck before sending so a
    // same-tick `turn.end` (`stopped` / `failed` / `cancelled`) is never preceded by stale previews.
    queueMicrotask(() => {
      if (cancelled) return;
      cancel();
      if (
        socket.readyState !== WebSocket.OPEN ||
        state.subscriptions.get(sessionId) !== sub ||
        sub.pending
      ) {
        return;
      }
      const currentDeck = sessionPreviews.get(sessionId);
      if (!currentDeck || presentationTurns.get(sessionId) !== currentDeck.taskId) return;
      void drainPreviews(socket, state, sessionId, sub, { resumed: true });
    });
  }

  function schedulePreviewResume(socket, state, sessionId, sub) {
    if (sub.cancelPreviewResume || sub.cancelDeferredPreviewResume) return;
    const isCurrent = () =>
      socket.readyState === WebSocket.OPEN &&
      state.subscriptions.get(sessionId) === sub &&
      !sub.pending;
    let done = false;
    const raw = socket._socket;
    const cleanup = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      socket.off("close", cleanup);
      raw?.off?.("drain", check);
      if (sub.cancelPreviewResume === cleanup) sub.cancelPreviewResume = undefined;
    };
    const check = () => {
      if (done) return;
      if (!isCurrent()) {
        cleanup();
        return;
      }
      const deck = sessionPreviews.get(sessionId);
      if (!deck || presentationTurns.get(sessionId) !== deck.taskId) {
        cleanup();
        return;
      }
      const entries = collectPreviewReplayEntries(deck, sub.previewCursor);
      if (!entries.length) {
        cleanup();
        return;
      }
      if (canFitLivePreview(socket, entries[0].bytes)) {
        scheduleDeferredPreviewResume(socket, state, sessionId, sub);
      }
    };
    sub.cancelPreviewResume = cleanup;
    socket.once("close", cleanup);
    raw?.on?.("drain", check);
    const timer = setInterval(check, Math.max(backpressurePollMs, 25));
    timer.unref?.();
  }

  async function drainPreviews(socket, state, sessionId, sub, { resumed = false } = {}) {
    sub.cancelPreviewResume?.();
    sub.cancelDeferredPreviewResume?.();
    if (sub.previewDraining) return;
    sub.previewDraining = true;
    const isCurrent = () =>
      socket.readyState === WebSocket.OPEN &&
      state.subscriptions.get(sessionId) === sub &&
      !sub.pending;
    let resumeOnRecover = false;
    let fastSend = resumed;
    try {
      while (isCurrent()) {
        const deck = sessionPreviews.get(sessionId);
        if (!deck || presentationTurns.get(sessionId) !== deck.taskId) break;
        const entries = collectPreviewReplayEntries(deck, sub.previewCursor);
        if (!entries.length) break;
        for (const entry of entries) {
          if (!isCurrent()) return;
          if (sessionPreviews.get(sessionId) !== deck || presentationTurns.get(sessionId) !== deck.taskId) break;
          const isSlideEntry = entry !== deck.resetEntry;
          if (isSlideEntry && deck.slides.get(entry.frame.slideIndex) !== entry) break;
          const encoded = encode(entry.frame);
          if (fastSend && canFitLivePreview(socket, encoded.size)) {
            socket.send(encoded.text);
            updateSubPreviewCursor(sub, entry.frame);
            continue;
          }
          fastSend = false;
          const hasRoom = await waitForSocketCapacity(
            socket,
            sub,
            encoded.size,
            () =>
              isCurrent() &&
              sessionPreviews.get(sessionId) === deck &&
              presentationTurns.get(sessionId) === deck.taskId &&
              (!isSlideEntry || deck.slides.get(entry.frame.slideIndex) === entry),
            { maxBudget: previewSendLimit, emptySocketLimit: previewEmptySocketLimit },
          );
          if (!isCurrent()) return;
          if (sessionPreviews.get(sessionId) !== deck || presentationTurns.get(sessionId) !== deck.taskId) break;
          if (isSlideEntry && deck.slides.get(entry.frame.slideIndex) !== entry) break;
          if (!hasRoom || !canFitLivePreview(socket, encoded.size)) {
            // Socket remained stalled without draining; yield without closing the WebSocket so
            // critical session events (`turn.end`, `client_tool.request`) keep flowing, and
            // auto-resume draining as soon as socket capacity recovers (even if no new slide arrives).
            resumeOnRecover = true;
            return;
          }
          socket.send(encoded.text);
          updateSubPreviewCursor(sub, entry.frame);
          // Once capacity is recovered after waiting, stay in resumed fast-send mode so any
          // additional queued frames that already fit `previewSendLimit` flush immediately in
          // revision order instead of incurring another full `stallTimeoutMs` wait.
          fastSend = true;
        }
      }
    } catch {
      if (socket.readyState === WebSocket.OPEN && state.subscriptions.get(sessionId) === sub) {
        socket.close(1011);
      }
    } finally {
      sub.previewDraining = false;
      if (resumeOnRecover && isCurrent()) {
        schedulePreviewResume(socket, state, sessionId, sub);
      }
    }
  }

  function sendLivePreview(socket, state, sessionId, sub, outbound, frame) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (sub.cancelPreviewResume || sub.cancelDeferredPreviewResume) {
      if (sub.cancelPreviewResume) {
        const deck = sessionPreviews.get(sessionId);
        const entries = deck && presentationTurns.get(sessionId) === deck.taskId
          ? collectPreviewReplayEntries(deck, sub.previewCursor)
          : [];
        if (entries.length > 0 && canFitLivePreview(socket, entries[0].bytes)) {
          scheduleDeferredPreviewResume(socket, state, sessionId, sub);
        }
      }
      // Keep the active recovery watcher or deferred resume armed without restarting a full
      // stall wait and without synchronously flushing before a same-tick `turn.end`.
      return;
    }
    if (
      sub.previewDraining ||
      hasEarlierUnsentPreview(sessionId, sub, outbound) ||
      !canFitLivePreview(socket, frame.size)
    ) {
      void drainPreviews(socket, state, sessionId, sub);
      return;
    }
    socket.send(frame.text);
    updateSubPreviewCursor(sub, outbound);
  }

  function unsubscribe(state, sessionId) {
    const sub = state.subscriptions.get(sessionId);
    if (!sub) return;
    sub.cancelBackpressure?.();
    sub.cancelPreviewResume?.();
    sub.cancelDeferredPreviewResume?.();
    sub.previewDraining = false;
    state.queuedBytes -= sub.queuedBytes;
    sub.pending = null;
    state.subscriptions.delete(sessionId);
  }

  /**
   * Cancelable, progress-driven backpressure wait. Continues waiting patiently
   * as long as `socket.bufferedAmount` decreases, wakes immediately on socket
   * close/unsubscribe, and refuses to blindly send over `maxQueuedBytes` when
   * a client is truly stalled.
   */
  async function waitForSocketCapacity(
    socket,
    sub,
    neededBytes,
    current,
    { maxBudget = maxQueuedBytes, emptySocketLimit = maxQueuedBytes } = {},
  ) {
    const fitsComfortably = () =>
      (socket.bufferedAmount + neededBytes <= maxBudget &&
        (socket.bufferedAmount === 0 || socket.bufferedAmount + neededBytes <= highWaterBytes)) ||
      (socket.bufferedAmount === 0 && neededBytes <= emptySocketLimit);
    if (fitsComfortably()) return true;

    let lastBuffered = socket.bufferedAmount;
    let lastProgressAt = performance.now();
    const raw = socket._socket;
    while (current()) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          socket.off("close", finish);
          raw?.off?.("drain", finish);
          if (sub.cancelBackpressure === finish) sub.cancelBackpressure = undefined;
          resolve();
        };
        sub.cancelBackpressure = finish;
        socket.once("close", finish);
        raw?.once?.("drain", finish);
        const timer = setTimeout(finish, backpressurePollMs);
      });
      if (!current()) return false;
      const nowBuffered = socket.bufferedAmount;
      if (fitsComfortably()) return true;
      if (nowBuffered < lastBuffered) {
        if (
          nowBuffered + neededBytes <= maxBudget ||
          (nowBuffered === 0 && neededBytes <= emptySocketLimit)
        ) {
          return true;
        }
        lastBuffered = nowBuffered;
        lastProgressAt = performance.now();
        continue;
      }
      if (performance.now() - lastProgressAt >= backpressureStallTimeoutMs) {
        return (
          nowBuffered + neededBytes <= maxBudget ||
          (nowBuffered === 0 && neededBytes <= emptySocketLimit)
        );
      }
    }
    return false;
  }

  async function subscribe(socket, state, sessionId, afterSeq, _afterPreviewRevision = 0, previewCursor = undefined) {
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

      // Re-read the active deck on every iteration via the shared preview drain pipeline so
      // reconnect replay enforces the exact same `previewSendLimit` (preserving 25% headroom
      // for `turn.end` / `client_tool.request`), resets cleanly on epoch switch, and aborts
      // immediately if the presentation turn ends while waiting for socket capacity.
      if (previewCursor && !isLivePreviewCursor(previewCursor)) sub.previewCursor = previewCursor;
      const latest = officePreviews.latest(sessionId);
      const officeCursor = isLivePreviewCursor(previewCursor) && latest?.taskId === previewCursor.taskId &&
        latest?.attemptId === previewCursor.attemptId && latest?.suite === previewCursor.suite ? previewCursor : undefined;
      await replayOfficePreview(socket, sub, current, { sessionId }, officeCursor?.lastSeq ?? 0);
      await drainPreviews(socket, state, sessionId, sub);
    } catch {
      if (current()) socket.close(1011);
    }
  }

  async function replayOfficePreview(socket, sub, current, identity, after) {
    if (sub.officeReplay) return;
    sub.officeReplay = true;
    try {
      for (const message of officePreviews.replay(identity, after)) {
        if (!current()) return;
        const frame = encode(message);
        if (socket.bufferedAmount + frame.size > highWaterBytes &&
            !await waitForSocketCapacity(socket, sub, frame.size, current)) {
          if (current()) socket.close(1013);
          return;
        }
        if (!current() || !send(socket, sub, frame)) return;
      }
    } finally {
      sub.officeReplay = false;
    }
  }

  async function receive(socket, state, bytes, binary) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (binary) return socket.close(1003);
    let message;
    try { message = JSON.parse(bytes.toString()); } catch { return socket.close(1007); }
    if (!object(message)) return socket.close(1008);

    try {
      switch (message.type) {
        case "preview.replay": {
          if (!isValidPreviewReplayRequest(message)) return socket.close(1008);
          const { sessionId, fromSeq } = message;
          const sub = state.subscriptions.get(sessionId);
          if (!sub || sub.pending) return socket.close(1008);
          const current = () => socket.readyState === WebSocket.OPEN && state.subscriptions.get(sessionId) === sub;
          return await replayOfficePreview(socket, sub, current, message, fromSeq - 1);
        }
        case "session.subscribe":
        case "session.unsubscribe": {
          const { sessionId, afterSeq = 0, afterPreviewRevision = 0, previewCursor } = message;
          if (!sessionIdIsValid(sessionId)) return socket.close(1008);
          if (message.type === "session.unsubscribe") return unsubscribe(state, sessionId);
          if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return socket.close(1008);
          if (!Number.isSafeInteger(afterPreviewRevision) || afterPreviewRevision < 0) return socket.close(1008);
          if (previewCursor !== undefined && !isValidPreviewCursor(previewCursor)) return socket.close(1008);
          return await subscribe(socket, state, sessionId, afterSeq, afterPreviewRevision, previewCursor);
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
    if (req.url !== path) return rejectUpgrade(socket, 403);
    const offers = req.headersDistinct["sec-websocket-protocol"];
    if (!offers) return rejectUpgrade(socket, 401);
    if (offers.length !== 1) return rejectUpgrade(socket, 403);
    const names = offers[0].split(",").map(name => name.trim());
    if (names[0] !== hostStreamProtocol || names.length > 2) return rejectUpgrade(socket, 403);
    if (names.length === 1) return rejectUpgrade(socket, 401);
    if (!validToken(names[1])) return rejectUpgrade(socket, 403);
    wss.handleUpgrade(req, socket, head, client => {
      const state = { subscriptions: new Map(), queuedBytes: 0 };
      clients.set(client, state);
      client.on("error", () => {}); // ws closes the connection after transport errors.
      client.once("close", () => {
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
        if (message.event.type === "turn.start") officePreviews.forgetOtherTurns(sessionId, message.event.payload.turnId);
      }
      if (message.type === "client_tool.request") {
        let recipient;
        for (const [socket, state] of clients) {
          const sub = state.subscriptions.get(sessionId);
          if (!sub || socket.readyState !== WebSocket.OPEN) continue;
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
      if (message.liveProtocol === 2 && (message.type === "xlsx.region" || message.type === "docx.doc_block" || message.type === "preview.warning")) {
        if (!sessionIdIsValid(sessionId)) return;
        const recorded = officePreviews.record(message);
        if (!recorded) return;
        message = recorded;
      }
      let previewBatch;
      if (isPreview) {
        if (presentationTurns.get(sessionId) !== message.taskId) return;
        const normalized = normalizePreviewMessage(sessionId, message);
        if (!normalized) return;
        const result = recordPreviewSlide(sessionId, normalized);
        if (!result) return;
        const { stamped, evictedFrames } = result;
        previewBatch = [...evictedFrames, stamped];
      }
      const messagesToSend = previewBatch ?? [message];
      for (const outbound of messagesToSend) {
        let frame;
        for (const [socket, state] of clients) {
          if (socket.readyState !== WebSocket.OPEN) continue;
          // Artifact invalidations are workspace-wide and have no sessionId on the wire.
          const sub = global ? undefined : state.subscriptions.get(sessionId);
          if (global ? !state.subscriptions.size : !sub) continue;
          // Catching up subscribers get the current preview via the unified drain loop.
          if (isPreview && (sub?.pending || sub?.previewDraining)) continue;
          frame ??= encode(outbound);
          if (sub?.pending) {
            if (frame.seq !== undefined && frame.seq <= sub.seq) continue;
            if (frame.droppable && state.queuedBytes + frame.size > maxQueuedBytes / 2) continue;
            if (state.queuedBytes + frame.size > maxQueuedBytes) {
              socket.close(1009);
              continue;
            }
            sub.pending.push(frame);
            sub.queuedBytes += frame.size;
            state.queuedBytes += frame.size;
          } else if (isPreview && sub) {
            if (outbound.phase === "draft" || outbound.phase === "repairing") {
              if (canFitLivePreview(socket, frame.size)) socket.send(frame.text);
            } else {
              sendLivePreview(socket, state, sessionId, sub, outbound, frame);
            }
          } else {
            send(socket, sub, frame);
          }
        }
      }
    },
    close() {
      if (closing) return closing;
      server.off("upgrade", upgrade);
      closing = new Promise(resolve => wss.close(resolve));
      presentationTurns.clear();
      sessionPreviews.clear();
      officePreviews.clear();
      for (const request of toolRequests.values()) forgetToolRequest(request);
      for (const [socket, state] of clients) {
        for (const sub of state.subscriptions.values()) {
          sub.cancelBackpressure?.();
          sub.cancelPreviewResume?.();
        }
        socket.terminate();
      }
      return closing;
    },
  };
}
