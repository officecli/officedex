import { attachmentEditTimeoutMs, isAttachmentEditId, isEditorClientToolName, parseEditorClientTool, type EditorClientTool } from "@officedex/contracts/editor-bridge";
import {
  hostStreamProtocol,
  isLivePreviewCursor,
  isValidPreviewSlideIndex,
  liveContentFrameBytes,
  maxPresentationPreviewFrameChars,
  maxPresentationPreviewSvgBytes,
  parseDocStreamBlock,
  parseLiveFrameEnvelope,
  parseLivePresentationFrameHeader,
  parseSheetRegionV2,
  validateSlidePreviewImages,
  type ClientStreamMsg,
  type ClientToolResult,
  type DocStreamBlock,
  type PresentationPreviewFrame,
  type PresentationPreviewResetFrame,
  type LegacyPreviewReplayCursor,
  type SheetRegionV2,
} from "@officedex/contracts/stream-protocol";
import type { FileMeta } from "../shared/uiPort";
import { createLivePreviewReplay, type PreviewIssue } from "./livePreviewReplay";
import { beginHostConnectionLookup, checkedHostOrigin, currentHostGeneration, observeHostConnection, onHostConnectionChange, type HostConnection } from "./hostHttp";
import {
  clearHostSessionReasoning,
  markHostStepEnded,
  markHostTurnEnded,
  markHostTurnPaused,
  markHostTurnResumed,
  registerHostSessionScope,
  reportHostSessionDisconnected,
  reportHostSessionEvent,
  reportHostSessionReasoningDelta,
  reportHostSessionStepProgress,
  reportHostSessionSubscribed,
} from "./hostSessions";

type ExecuteClientTool = (targetFileId: string, callId: string, operation: EditorClientTool) => Promise<unknown>;
export type ActiveClientEditor = Pick<FileMeta, "id" | "type"> & { execute: ExecuteClientTool };
export type HostSlide = PresentationPreviewFrame;
export type HostSlideReset = PresentationPreviewResetFrame;
export type SheetRegion = Exclude<SheetRegionV2, { kind: "reset" }>;
export type WorkbookFrame = { sessionId: string; taskId: string; attemptId: string; seq: number; region: SheetRegionV2 };
export type DocumentBlockFrame = { sessionId: string; taskId: string; attemptId: string; seq: number; op: DocStreamBlock };

function sheetRegion(value: unknown): SheetRegionV2 | null {
  return parseSheetRegionV2(value);
}

const reconnectMinMs = 250;
const reconnectMaxMs = 4_000;
const maxCallIds = 4_096;
const maxResultBytes = 1024 * 1024;
const maxTimeoutMs = 2 ** 31 - 1;
const recentCallMs = 60_000;
// The gateway delivers global artifact notifications to authenticated subscribers.
const workspaceSubscription = "workspace-artifacts";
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
  sessionId: string | null;
  activeEditor: () => ActiveClientEditor | null;
  attachmentEditor?: (id: string, callId: string, operation: EditorClientTool, stillCurrent: () => boolean) => Promise<unknown>;
  seenCalls: Map<string, number>;
  onSlide?: (slide: HostSlide) => void;
  onSheetRegion?: (frame: WorkbookFrame) => void;
  onDocBlock?: (frame: DocumentBlockFrame) => void;
  onPreviewIssue?: (issue: PreviewIssue) => void;
  onSlideReset?: (reset: HostSlideReset) => void;
  onSlideArtifact?: (taskId: string) => void;
  onSlideEnd?: (taskId: string, completed: boolean) => void;
  onArtifact?: (fileId: string) => void;
  onAttachmentChange?: (fileId: string) => void;
}

/** On navigation, finish acknowledged work on its original socket before unsubscribing. */
export function subscribeHostEditorTools({ connection, sessionId: conversationId, activeEditor, attachmentEditor, seenCalls,
  onSlide, onSheetRegion, onDocBlock, onPreviewIssue, onSlideReset, onSlideArtifact, onSlideEnd, onArtifact, onAttachmentChange }: SubscribeOptions): () => void {
  if (conversationId === workspaceSubscription || (conversationId !== null && !validSessionId(conversationId))) return () => {};
  const sessionId = conversationId ?? workspaceSubscription;
  let disposed = false;
  let socket: WebSocket | undefined;
  let socketClosure: Promise<void> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let retryMs = reconnectMinMs;
  let afterSeq = 0;
  let previewCursor: LegacyPreviewReplayCursor | undefined;
  let previousHost: HostConnection | undefined;
  const running = new Map<string, number>();
  let retireTimer: ReturnType<typeof setTimeout> | undefined;

  const current = (stream: WebSocket) => socket === stream && stream.readyState === WebSocket.OPEN;
  function send(stream: WebSocket, message: ClientStreamMsg) {
    if (current(stream)) stream.send(JSON.stringify(message));
  }
  const replay = createLivePreviewReplay({
    request(cursor) {
      const stream = socket;
      if (!stream || !current(stream) || disposed) return false;
      try {
        send(stream, { type: "preview.replay", sessionId, taskId: cursor.taskId, attemptId: cursor.attemptId, fromSeq: cursor.lastSeq + 1 });
        return true;
      } catch {
        stream.close();
        return false;
      }
    },
    onIssue: issue => onPreviewIssue?.(issue),
  });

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
    const { attachmentEditId } = msg;
    if (attachmentEditId !== undefined && (!isAttachmentEditId(attachmentEditId) || attachmentEditId !== callId ||
        timeoutMs !== attachmentEditTimeoutMs || operation.tool !== "word.replaceExact")) {
      respond(failure(callId, "invalid-request", "Invalid attachment editor request."));
      return;
    }
    const stillCurrent = () => !disposed && current(stream) && performance.now() < deadline;
    const editor = activeEditor();
    const execute = typeof attachmentEditId === "string" && operation.tool === "word.replaceExact" && attachmentEditor
      ? () => attachmentEditor(attachmentEditId, callId, operation, stillCurrent)
      : attachmentEditId === undefined && editor?.id === targetFileId && editor.type !== "image" &&
        suitePrefixes[editor.type].some(prefix => operation.tool.startsWith(prefix))
        ? () => editor.execute(targetFileId, callId, operation) : undefined;
    if (!execute) {
      respond(failure(callId, "editor-unavailable", "The requested editor is not active."));
      return;
    }
    running.set(callId, deadline);
    try {
      const result = await execute();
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
      const lookupSeq = beginHostConnectionLookup();
      const credentials = await connection();
      if (disposed) return;
      const url = checkedHostOrigin(credentials);
      // Share Host identity across HTTP & WebSocket so Host switches are detected even across subscription recreation.
      const socketHostGen = observeHostConnection(credentials, lookupSeq);
      const activeHostGen = () => socketHostGen === currentHostGeneration();
      url.protocol = "ws:";
      url.pathname = "/v1/stream";
      if (previousHost?.origin !== credentials.origin || previousHost.token !== credentials.token) {
        afterSeq = 0;
        previewCursor = undefined;
        replay.reset();
      }
      previousHost = credentials;
      const stream = socket = new WebSocket(url, [hostStreamProtocol, credentials.token]);
      const offHostChange = onHostConnectionChange(() => {
        if (!activeHostGen()) {
          offHostChange();
          stream.close();
        }
      });
      let closed!: () => void;
      const closure = new Promise<void>(resolve => { closed = resolve; });
      socketClosure = closure;
      let subscribed = false;
      let confirmed = false;
      stream.onopen = () => {
        if (disposed || !current(stream) || !activeHostGen() || subscribed) {
          if (!activeHostGen()) stream.close();
          return;
        }
        try {
          // Replay the last known frame on reconnect, even when nothing new happened.
          const cursor = replay.cursor() ?? previewCursor;
          send(stream, {
            type: "session.subscribe",
            sessionId,
            ...(afterSeq > 1 && { afterSeq: afterSeq - 1 }),
            ...(cursor && { previewCursor: cursor }),
          });
          subscribed = true;
        } catch {
          stream.close();
        }
      };
      stream.onmessage = event => {
        if (disposed || !subscribed || !current(stream) || !activeHostGen() || typeof event.data !== "string") {
          if (!activeHostGen()) stream.close();
          return;
        }
        if (event.data.length > maxPresentationPreviewFrameChars) return;
        let msg: unknown;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!object(msg)) return;
        if (msg.type === "artifact.changed") {
          // The installed editor resolves its own registered path. Never open
          // or import the path included in a notification.
          if (typeof msg.fileId === "string" && msg.fileId.trim() && msg.fileId.length <= 256 &&
              typeof msg.filePath === "string" && msg.filePath.length > 0 &&
              typeof msg.sha256 === "string" && /^[a-f\d]{64}$/i.test(msg.sha256) &&
              (msg.source === "harness" || msg.source === "officecli" || msg.source === "sandbox")) onArtifact?.(msg.fileId);
          return;
        }
        if (!conversationId || msg.sessionId !== conversationId) return;
        if (msg.type === "preview.replayed") {
          const { complete, evictedFromCache } = msg;
          if (isLivePreviewCursor(msg) && typeof complete === "boolean") {
            replay.receipt({ ...msg, type: "preview.replayed", sessionId: conversationId, complete,
              ...(evictedFromCache === true && { evictedFromCache: true }) });
          }
          return;
        }
        if (msg.type === "xlsx.region" || msg.type === "docx.doc_block" || msg.type === "preview.warning") {
          const envelope = parseLiveFrameEnvelope(msg);
          if (!envelope) return;
          const suite = msg.type === "xlsx.region" ? "sheet" : msg.type === "docx.doc_block" ? "doc" : msg.suite;
          if (suite !== "sheet" && suite !== "doc") return;
          const ref = typeof msg.ref === "string" && msg.ref.length <= 128 ? msg.ref : `frame:${envelope.seq}`;
          const bytes = event.data.length > liveContentFrameBytes ? event.data.length : encoder.encode(event.data).byteLength;
          const tooLarge = bytes > liveContentFrameBytes;
          const region = suite === "sheet" && !tooLarge ? sheetRegion(msg.region) : null;
          const op = suite === "doc" && !tooLarge ? parseDocStreamBlock(msg.op) : null;
          const issueKind = tooLarge || msg.kind === "oversize" ? "oversize" : "gap";
          replay.accept(envelope, suite, msg.replayed === true, () => {
            if (region) onSheetRegion?.({ sessionId: conversationId, ...envelope, region });
            else if (op) onDocBlock?.({ sessionId: conversationId, ...envelope, op });
            else onPreviewIssue?.({ taskId: envelope.taskId, key: ref, kind: issueKind });
          }, region || op ? bytes : 0);
          return;
        }
        if (msg.type === "assistant.delta") {
          const { turnId, stepId, attemptId, reasoningOffset, reasoningDelta } = msg;
          const validOffset = reasoningOffset === undefined ||
            (typeof reasoningOffset === "number" && Number.isInteger(reasoningOffset) && reasoningOffset >= 0 && reasoningOffset <= 16_384);
          if (validOffset && typeof turnId === "string" && turnId.trim() && turnId.length <= 128 &&
              typeof reasoningDelta === "string" && reasoningDelta.length > 0 && reasoningDelta.length <= 16_384) {
            retryMs = reconnectMinMs;
            reportHostSessionReasoningDelta(sessionId, stream, {
              turnId,
              ...(typeof stepId === "string" && stepId.trim() && stepId.length <= 160 ? { stepId } : {}),
              ...(typeof attemptId === "string" && attemptId.trim() && attemptId.length <= 128 ? { attemptId } : {}),
              ...(typeof reasoningOffset === "number" ? { offset: reasoningOffset } : {}),
              delta: reasoningDelta,
            });
          }
          return;
        }
        if (msg.type === "step.progress") {
          const { turnId, stepId, statusText, outline, outlineTheme } = msg;
          if (typeof turnId === "string" && turnId.trim() && turnId.length <= 128) {
            const validStatus = typeof statusText === "string" && statusText.trim().length > 0 && statusText.length <= 512
              ? statusText.trim()
              : undefined;
            const shortStr = (value: unknown, limit: number) =>
              typeof value === "string" && value.trim().length > 0 && value.length <= limit ? value.trim() : undefined;
            const validOutline = Array.isArray(outline) && outline.length > 0 && outline.length <= 100
              ? outline.filter(page =>
                page && typeof page === "object" &&
                typeof page.slide === "number" && Number.isSafeInteger(page.slide) && page.slide >= 1 &&
                typeof page.title === "string" && page.title.trim().length > 0 && page.title.length <= 256 &&
                (page.state === null || ["queued", "generating", "repairing", "ready", "failed", "canceled"].includes(page.state)))
                .map(({ slide, title, state, role, takeaway, form, image, bullets, sections, metrics, chartTitle, chartKind }) => {
                  const cleanRole = shortStr(role, 40);
                  const cleanTakeaway = shortStr(takeaway, 300);
                  const cleanForm = shortStr(form, 40);
                  const cleanImage = shortStr(image, 60);
                  const cleanChartTitle = shortStr(chartTitle, 160);
                  const cleanChartKind = shortStr(chartKind, 40);
                  const cleanBullets = Array.isArray(bullets)
                    ? bullets.slice(0, 7).filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 600)
                    : undefined;
                  const cleanSections = Array.isArray(sections)
                    ? sections
                        .slice(0, 4)
                        .map(sec => {
                          if (!sec || typeof sec !== "object") return null;
                          const heading = shortStr((sec as { heading?: unknown }).heading, 120);
                          const detail = shortStr((sec as { detail?: unknown }).detail, 260);
                          return heading ? { heading, ...(detail && { detail }) } : null;
                        })
                        .filter((sec): sec is { heading: string; detail?: string } => sec !== null)
                    : undefined;
                  const cleanMetrics = Array.isArray(metrics)
                    ? metrics
                        .slice(0, 4)
                        .map(metric => {
                          if (!metric || typeof metric !== "object") return null;
                          const label = shortStr((metric as { label?: unknown }).label, 80) ?? "";
                          const value = shortStr((metric as { value?: unknown }).value, 60) ?? "";
                          const note = shortStr((metric as { note?: unknown }).note, 120);
                          return label || value ? { label, value, ...(note && { note }) } : null;
                        })
                        .filter((metric): metric is { label: string; value: string; note?: string } => metric !== null)
                    : undefined;
                  return {
                    slide, title, state,
                    ...(cleanRole && { role: cleanRole }),
                    ...(cleanTakeaway && { takeaway: cleanTakeaway }),
                    ...(cleanForm && { form: cleanForm }),
                    ...(cleanImage && { image: cleanImage }),
                    ...(cleanBullets?.length && { bullets: cleanBullets }),
                    ...(cleanSections?.length && { sections: cleanSections }),
                    ...(cleanMetrics?.length && { metrics: cleanMetrics }),
                    ...(cleanChartTitle && { chartTitle: cleanChartTitle }),
                    ...(cleanChartKind && { chartKind: cleanChartKind }),
                  };
                })
              : undefined;
            const validOutlineTheme = outlineTheme && typeof outlineTheme === "object" && !Array.isArray(outlineTheme)
              ? (() => {
                  const hex = /^#[0-9a-fA-F]{6}$/;
                  const theme: Record<string, string> = {};
                  for (const key of ["background", "background2", "surface", "primary", "accent", "text", "muted", "divider"] as const) {
                    const value = (outlineTheme as Record<string, unknown>)[key];
                    if (typeof value === "string" && hex.test(value.trim())) theme[key] = value.trim().toUpperCase();
                  }
                  return Object.keys(theme).length > 0 ? theme : undefined;
                })()
              : undefined;
            if (validStatus || validOutline?.length || validOutlineTheme) {
              retryMs = reconnectMinMs;
              reportHostSessionStepProgress(sessionId, stream, {
                turnId,
                ...(typeof stepId === "string" && stepId.trim() && stepId.length <= 160 ? { stepId } : {}),
                ...(validStatus ? { statusText: validStatus } : {}),
                ...(validOutline?.length ? { outline: validOutline } : {}),
                ...(validOutlineTheme ? { outlineTheme: validOutlineTheme } : {}),
              });
            }
          }
          return;
        }
        if (msg.type === "pptx.vibe_ops") {
          const { taskId, attemptId, slideIndex, svg, phase, epoch, revision, reset } = msg;
          const validEpoch = epoch === undefined || (coordinate(epoch) && epoch > 0);
          const validRevision = revision === undefined || (coordinate(revision) && revision > 0);
          const validAttempt =
            attemptId === undefined || (typeof attemptId === "string" && attemptId.trim().length > 0 && attemptId.length <= 128);
          if (typeof taskId === "string" && taskId.trim() && taskId.length <= 128 && validEpoch && validRevision && validAttempt) {
            const liveHeader = reset === true ? undefined : parseLivePresentationFrameHeader(msg);
            if (reset !== true && !liveHeader) return;
            const cacheRevision = typeof msg.cacheRevision === "number" && coordinate(msg.cacheRevision) && liveHeader
              ? msg.cacheRevision : revision;
            const updateCursor = () => {
              if (typeof epoch === "number" && typeof cacheRevision === "number") {
                if (!previewCursor || previewCursor.taskId !== taskId || previewCursor.epoch !== epoch) {
                  previewCursor = { taskId, epoch, revision: cacheRevision };
                } else if (cacheRevision > previewCursor.revision) {
                  previewCursor = { taskId, epoch, revision: cacheRevision };
                }
              }
              retryMs = reconnectMinMs;
            };
            if (reset === true) {
              updateCursor();
              onSlideReset?.({
                type: "pptx.vibe_ops",
                sessionId,
                taskId,
                ...(typeof attemptId === "string" && { attemptId }),
                ...(typeof epoch === "number" && { epoch }),
                ...(typeof revision === "number" && { revision }),
                reset: true,
              });
              return;
            }
            if (isValidPreviewSlideIndex(slideIndex) && (phase === "draft" || phase === "ready" || phase === "repairing")) {
              if (msg.evictedFromCache === true && msg.reason === "preview-budget-exceeded" && svg === undefined) {
                updateCursor();
                return;
              }
              const slide = {
                type: "pptx.vibe_ops",
                sessionId,
                taskId,
                ...(typeof attemptId === "string" && { attemptId }),
                slideIndex,
                ...(typeof msg.totalSlides === "number" && isValidPreviewSlideIndex(msg.totalSlides - 1) && { totalSlides: msg.totalSlides }),
                phase,
                ...(typeof epoch === "number" && { epoch }),
                ...(typeof revision === "number" && { revision }),
                ...(liveHeader && { liveProtocol: liveHeader.liveProtocol, seq: liveHeader.seq }),
                ...(liveHeader?.round !== undefined && { round: liveHeader.round }),
              } as const;
              const acceptSlide = (frame: HostSlide) => {
                if (phase === "ready") updateCursor();
                onSlide?.(frame);
              };
              if (phase === "repairing") {
                if (liveHeader?.round !== undefined) acceptSlide({ ...slide, phase, round: liveHeader.round });
                return;
              }
              if (
                (msg.reason === "svg-too-large" || msg.reason === "preview-budget-exceeded" || msg.reason === "invalid-assets") &&
                svg === undefined
              ) {
                if (phase === "ready") acceptSlide({ ...slide, reason: msg.reason });
                return;
              }
              if (typeof svg !== "string") return;
              const oversized = svg.length > maxPresentationPreviewSvgBytes ||
                encoder.encode(svg).byteLength > maxPresentationPreviewSvgBytes;
              if (!oversized && !svg.trim()) return;
              if (oversized) {
                if (phase === "ready") acceptSlide({ ...slide, reason: "svg-too-large" });
                return;
              }
              const validatedImages = validateSlidePreviewImages(svg, phase === "draft" ? undefined : msg.assets);
              if (!validatedImages.ok) {
                if (phase === "ready") acceptSlide({
                  ...slide,
                  reason: validatedImages.reason === "asset-too-large" ? "svg-too-large" : "invalid-assets",
                });
                return;
              }
              const normalizedSvg = validatedImages.svg;
              if (
                normalizedSvg.length > maxPresentationPreviewSvgBytes ||
                encoder.encode(normalizedSvg).byteLength > maxPresentationPreviewSvgBytes
              ) {
                if (phase === "ready") acceptSlide({ ...slide, reason: "svg-too-large" });
                return;
              }
              acceptSlide({ ...slide, svg: normalizedSvg, ...(validatedImages.assets && { assets: validatedImages.assets }) });
            }
          }
          return;
        }
        if (msg.type === "session.event" && object(msg.event) && msg.event.schemaVersion === 1 && msg.event.sessionId === sessionId &&
            coordinate(msg.event.seq) && msg.event.seq > 0 &&
            (msg.event.seq > afterSeq || (!confirmed && msg.event.seq === afterSeq))) {
          afterSeq = msg.event.seq;
          retryMs = reconnectMinMs;
          const payload = msg.event.payload;
          if (object(payload) && typeof payload.turnId === "string") {
            if (msg.event.type === "artifact.changed" && typeof payload.fileId === "string" && payload.fileId.trim() &&
                typeof payload.name === "string" && /\.pptx$/i.test(payload.name)) {
              onSlideArtifact?.(payload.turnId);
            } else if (msg.event.type === "step.end" && typeof payload.stepId === "string") {
              markHostStepEnded(sessionId, payload.turnId, payload.stepId);
            } else if (msg.event.type === "turn.intervene") {
              clearHostSessionReasoning(sessionId, payload.turnId);
            } else if (msg.event.type === "turn.paused") {
              markHostTurnPaused(sessionId, payload.turnId, msg.event.seq);
            } else if (msg.event.type === "turn.resumed") {
              markHostTurnResumed(sessionId, payload.turnId, msg.event.seq);
            } else if (msg.event.type === "turn.end") {
              const outcome = payload.outcome === "completed" || payload.outcome === "failed" ||
                payload.outcome === "stopped" || payload.outcome === "rejected"
                ? payload.outcome
                : undefined;
              const at = typeof msg.event.at === "number" ? msg.event.at : undefined;
              markHostTurnEnded(sessionId, payload.turnId, msg.event.seq, outcome, at);
              if (previewCursor?.taskId === payload.turnId) previewCursor = undefined;
              onSlideEnd?.(payload.turnId, payload.outcome === "completed");
              if (object(payload.edit) && payload.edit.status === "saved" && object(payload.edit.suggestion) &&
                  payload.edit.suggestion.undoable === true && typeof payload.edit.suggestion.targetFileId === "string") {
                onAttachmentChange?.(payload.edit.suggestion.targetFileId);
              }
            } else if (msg.event.type === "edit.reviewed" && typeof payload.fileId === "string" &&
                (payload.action === "apply" || payload.action === "undo")) {
              onAttachmentChange?.(payload.fileId);
            }
          }
          if (confirmed) reportHostSessionEvent(sessionId, stream, msg.event.seq);
          else {
            confirmed = true;
            reportHostSessionSubscribed(sessionId, stream, socketHostGen, msg.event.seq);
          }
        } else if (msg.type === "client_tool.request") {
          retryMs = reconnectMinMs;
          void handleTool(stream, msg);
        }
      };
      stream.onclose = () => {
        offHostChange();
        reportHostSessionDisconnected(sessionId, stream);
        closed();
        if (socket !== stream) return;
        socket = undefined;
        replay.disconnect();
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
  const releaseScope = conversationId ? registerHostSessionScope(sessionId) : undefined;
  void connect();
  return () => {
    if (disposed) return;
    disposed = true;
    replay.reset();
    releaseScope?.();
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
