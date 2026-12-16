import type { AgentEvent, AgentOutlinePage, AgentOutlineTheme, AgentPort, AgentTask, AgentTaskSummary, FileMeta, SendInput } from "../shared/uiPort";
import { agentErrorSummary } from "../renderer/agentError";
import {
  HostGenerationMismatchError,
  currentHostGeneration,
  hostRequestGeneration,
  hostResult,
  onHostConnectionChange,
  type HostRequest,
} from "./hostHttp";
import type { DocumentReview, DocumentReviewDecision } from "@officedex/contracts/document-review";

type LiveReasoningBuffer = {
  text: string;
  pendingHigh: string;
  capped: boolean;
  attemptId?: string;
  ended?: boolean;
  endedStepId?: string;
  nextOffset?: number;
  gapped?: boolean;
};

type LiveStepProgressState = {
  statusText?: string;
  outline?: AgentOutlinePage[];
  outlineTheme?: AgentOutlineTheme;
  ended?: boolean;
};

type TurnControlState = {
  kind: "paused" | "resumed" | "ended";
  outcome?: AgentTask["outcome"];
  at?: number;
  /** 0 = HTTP projection without journalSeq; >0 = Host journal event seq. */
  seq: number;
  /** True when recorded from a live WebSocket session.event rather than an HTTP projection. */
  fromStream: boolean;
};

const activeSessions = new Map<string, { stream: WebSocket; hostGen: number }>();
const mountedSubscriptions = new Map<string, number>();
const mountedFolderScopes = new Map<string, number>();
const listeners = new Set<(sessionId: string) => void>();
const reasoningListeners = new Set<(sessionId: string) => void>();
const lifecycleListeners = new Set<(sessionId: string) => void>();
const disconnectListeners = new Set<(sessionId: string) => void>();
const hostResetListeners = new Set<(sessionId: string, previouslySubscribed?: ReadonlySet<string>) => void>();
const scopeUnmountListeners = new Set<(sessionId: string) => void>();
const folderScopeUnmountListeners = new Set<(folderId: string) => void>();
const liveReasoning = new Map<string, Map<string, LiveReasoningBuffer>>();
const liveStepProgress = new Map<string, Map<string, LiveStepProgressState>>();
const turnControlStates = new Map<string, Map<string, TurnControlState>>();
const sessionJournalSeqs = new Map<string, number>();
const streamHighSeqs = new Map<string, number>();
let globalHostResetCounter = 0;
let lastGlobalHostChangeAt = 0;
const sessionHostResetAt = new Map<string, number>();
const maxLiveReasoningChars = 16_384;

class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

function activeStreamOf(sessionId: string): WebSocket | undefined {
  const entry = activeSessions.get(sessionId);
  if (!entry) return undefined;
  if (entry.hostGen !== currentHostGeneration()) {
    activeSessions.delete(sessionId);
    return undefined;
  }
  return entry.stream;
}

function isRetiredHostRead(sessionId: string, startHostReset: number, reqHostGen?: number): boolean {
  if ((sessionHostResetAt.get(sessionId) ?? 0) > startHostReset) return true;
  if (reqHostGen !== undefined) return reqHostGen !== currentHostGeneration();
  return lastGlobalHostChangeAt > startHostReset;
}

onHostConnectionChange(() => {
  globalHostResetCounter += 1;
  lastGlobalHostChangeAt = globalHostResetCounter;
  const visibleScopes = new Set([...activeSessions.keys(), ...mountedSubscriptions.keys()]);
  activeSessions.clear();
  turnControlStates.clear();
  sessionJournalSeqs.clear();
  streamHighSeqs.clear();
  liveReasoning.clear();
  liveStepProgress.clear();
  for (const listener of hostResetListeners) listener("*", visibleScopes);
});

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF;
}

function normalizeUtf16(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) {
        out += input.slice(i, i + 2);
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (isLowSurrogate(code)) {
      out += "\uFFFD";
    } else {
      out += input[i];
    }
  }
  return out;
}

export function appendBoundedReasoning(buffer: LiveReasoningBuffer, fragment: string): boolean {
  if (buffer.capped || !fragment) return false;
  const combined = buffer.pendingHigh + fragment;
  buffer.pendingHigh = "";
  let body = combined;
  if (isHighSurrogate(combined.charCodeAt(combined.length - 1))) {
    buffer.pendingHigh = combined.slice(-1);
    body = combined.slice(0, -1);
  }
  const clean = normalizeUtf16(body);
  if (!clean) return false;
  const remaining = maxLiveReasoningChars - buffer.text.length;
  if (remaining <= 0) {
    buffer.capped = true;
    buffer.pendingHigh = "";
    return false;
  }
  let accepted: string;
  if (clean.length > remaining) {
    buffer.capped = true;
    buffer.pendingHigh = "";
    accepted = clean.slice(0, remaining);
    if (accepted.length > 0 && isHighSurrogate(accepted.charCodeAt(accepted.length - 1))) {
      accepted = accepted.slice(0, -1);
    }
  } else {
    accepted = clean;
    if (buffer.text.length + accepted.length >= maxLiveReasoningChars) {
      buffer.capped = true;
      buffer.pendingHigh = "";
    }
  }
  if (!accepted) return false;
  buffer.text += accepted;
  return true;
}

function turnControlForSession(sessionId: string, turnId: string): TurnControlState | undefined {
  return turnControlStates.get(sessionId)?.get(turnId);
}

function isTurnBlockedForLiveDeltas(sessionId: string, turnId: string): boolean {
  const state = turnControlForSession(sessionId, turnId);
  return state?.kind === "paused" || state?.kind === "ended";
}

function shouldHideLiveOverlay(sessionId: string, turnId: string): boolean {
  const state = turnControlForSession(sessionId, turnId);
  if (!state) return false;
  if (state.kind === "paused") return true;
  // Preserve displayed thought on successful completion until the projection confirms durable reasoning/completion.
  return state.kind === "ended" && state.outcome !== "completed";
}

function recordSessionJournalSeq(sessionId: string, seq: number) {
  const prev = sessionJournalSeqs.get(sessionId) ?? 0;
  if (seq <= prev) return;
  sessionJournalSeqs.set(sessionId, seq);
  if (sessionJournalSeqs.size > 256) {
    const oldest = sessionJournalSeqs.keys().next().value;
    if (oldest !== undefined && oldest !== sessionId) sessionJournalSeqs.delete(oldest);
  }
}

function notifyLifecycle(sessionId: string) {
  for (const listener of lifecycleListeners) listener(sessionId);
}

function setTurnControlState(
  sessionId: string,
  turnId: string,
  kind: TurnControlState["kind"],
  seq: number,
  fromStream: boolean,
  outcome?: AgentTask["outcome"],
  at?: number,
) {
  // Ignore replayed WebSocket control events already covered by an accepted projection.
  const knownJournalSeq = sessionJournalSeqs.get(sessionId) ?? 0;
  if (fromStream && seq > 0 && seq <= knownJournalSeq) return;

  let map = turnControlStates.get(sessionId);
  if (!map) {
    map = new Map();
    turnControlStates.set(sessionId, map);
    if (turnControlStates.size > 256) {
      for (const candidate of turnControlStates.keys()) {
        if (candidate === sessionId) continue;
        if (activeStreamOf(candidate) || mountedSubscriptions.has(candidate)) continue;
        turnControlStates.delete(candidate);
        sessionJournalSeqs.delete(candidate);
        if (turnControlStates.size <= 256) break;
      }
    }
  }
  const existing = map.get(turnId);
  // Terminal turn.end from a sequenced stream event cannot be reopened by HTTP or older events.
  if (existing?.kind === "ended" && existing.fromStream && existing.seq > 0 && (!fromStream || seq <= existing.seq)) return;
  // Sequenced WebSocket control events are authoritative over HTTP snapshots lacking a newer journalSeq.
  if (existing && !fromStream && existing.fromStream && (seq === 0 || seq <= existing.seq)) return;
  if (existing && seq > 0 && existing.seq > 0 && seq < existing.seq) return;
  if (existing && fromStream && seq > 0 && existing.seq > 0 && seq === existing.seq && !existing.fromStream) return;
  const wasPaused = existing?.kind === "paused";
  const changed = !existing || existing.kind !== kind || existing.outcome !== outcome;
  map.set(turnId, { kind, ...(outcome ? { outcome } : {}), ...(at !== undefined ? { at } : {}), seq, fromStream });
  if (map.size > 64) {
    for (const [oldTurnId, entry] of map) {
      if (oldTurnId !== turnId && entry.kind === "ended") {
        map.delete(oldTurnId);
        if (map.size <= 64) break;
      }
    }
    if (map.size > 64) {
      for (const oldTurnId of map.keys()) {
        if (oldTurnId !== turnId) {
          map.delete(oldTurnId);
          if (map.size <= 64) break;
        }
      }
    }
  }
  const isCompletedEnd = kind === "ended" && outcome === "completed";
  const cleared = (kind === "paused" || (kind === "ended" && !isCompletedEnd))
    ? deleteReasoningEntries(sessionId, turnId)
    : false;
  // For successful `completed` turns, block new deltas immediately (via turnControlStates) but
  // preserve the displayed thought until the projection GET confirms persisted reasoning/completion.
  // Keep immediate clearing and synchronous emission for pause, cancellation, failure, and resume.
  const needsImmediateEmit = !isCompletedEnd || wasPaused;
  if (fromStream && seq > 0 && needsImmediateEmit && (changed || cleared)) notifyLifecycle(sessionId);
}

function recordStreamHighSeq(sessionId: string, seq?: number) {
  if (typeof seq !== "number" || !Number.isFinite(seq) || seq <= 0) return;
  const prev = streamHighSeqs.get(sessionId) ?? 0;
  if (seq <= prev) return;
  streamHighSeqs.set(sessionId, seq);
  if (streamHighSeqs.size > 256) {
    for (const candidate of streamHighSeqs.keys()) {
      if (candidate === sessionId) continue;
      if (activeStreamOf(candidate) || mountedSubscriptions.has(candidate)) continue;
      streamHighSeqs.delete(candidate);
      if (streamHighSeqs.size <= 256) break;
    }
  }
}

export function clearHostSessionControl(sessionId: string) {
  globalHostResetCounter += 1;
  sessionHostResetAt.set(sessionId, globalHostResetCounter);
  if (sessionHostResetAt.size > 256) {
    const oldest = sessionHostResetAt.keys().next().value;
    if (oldest !== undefined && oldest !== sessionId) sessionHostResetAt.delete(oldest);
  }
  turnControlStates.delete(sessionId);
  sessionJournalSeqs.delete(sessionId);
  streamHighSeqs.delete(sessionId);
  liveReasoning.delete(sessionId);
  liveStepProgress.delete(sessionId);
  for (const listener of hostResetListeners) listener(sessionId);
}

export function markHostTurnPaused(sessionId: string, turnId: string, seq = 0) {
  setTurnControlState(sessionId, turnId, "paused", seq, true);
}

export function markHostTurnResumed(sessionId: string, turnId: string, seq = 0) {
  setTurnControlState(sessionId, turnId, "resumed", seq, true);
}

export function markHostTurnEnded(sessionId: string, turnId: string, seq: number, outcome?: AgentTask["outcome"], at?: number) {
  setTurnControlState(sessionId, turnId, "ended", seq, true, outcome, at);
}

export function reportHostSessionEvent(sessionId: string, stream: WebSocket, seq?: number) {
  if (activeStreamOf(sessionId) !== stream) return;
  recordStreamHighSeq(sessionId, seq);
  for (const listener of listeners) listener(sessionId);
}

export function reportHostSessionReasoningDelta(
  sessionId: string,
  stream: WebSocket,
  update: { turnId: string; stepId?: string; attemptId?: string; offset?: number; delta: string },
) {
  if (activeStreamOf(sessionId) !== stream || !update.delta) return;
  if (isTurnBlockedForLiveDeltas(sessionId, update.turnId)) return;
  let sessionMap = liveReasoning.get(sessionId);
  if (!sessionMap) {
    sessionMap = new Map();
    liveReasoning.set(sessionId, sessionMap);
  }
  const key = update.stepId ? `${update.turnId}:${update.stepId}` : update.turnId;
  let buffer = sessionMap.get(key);
  // Ignore late out-of-order deltas for a step that already emitted step.end.
  if (buffer?.ended) return;
  const replaced = Boolean(
    buffer && (
      (update.attemptId && buffer.attemptId && buffer.attemptId !== update.attemptId)
      || (!update.stepId && buffer.endedStepId)
    ),
  );
  const isFreshBuffer = !buffer || replaced;
  if (!buffer || replaced) {
    buffer = { text: "", pendingHigh: "", capped: false, attemptId: update.attemptId };
    sessionMap.set(key, buffer);
  } else if (update.attemptId && !buffer.attemptId) {
    buffer.attemptId = update.attemptId;
  }
  if (buffer.gapped) return;
  if (update.offset !== undefined) {
    if (isFreshBuffer && update.offset > 0) {
      // Mid-step reconnect (or dropped leading frame): start an explicitly marked partial view
      // at the received offset while continuing to reject any subsequent gap within this view.
      buffer.text = "… ";
      buffer.nextOffset = update.offset + update.delta.length;
    } else {
      const expected = buffer.nextOffset ?? 0;
      if (update.offset !== expected) {
        // A middle frame was dropped under backpressure; stop appending rather than stitching unrelated text.
        buffer.gapped = true;
        return;
      }
      buffer.nextOffset = expected + update.delta.length;
    }
  }
  const changed = appendBoundedReasoning(buffer, update.delta);
  if (!changed && !replaced) return;
  for (const listener of reasoningListeners) listener(sessionId);
}

export function reportHostSessionStepProgress(
  sessionId: string,
  stream: WebSocket,
  update: { turnId: string; stepId?: string; statusText?: string; outline?: AgentOutlinePage[]; outlineTheme?: AgentOutlineTheme },
) {
  if (activeStreamOf(sessionId) !== stream) return;
  if (isTurnBlockedForLiveDeltas(sessionId, update.turnId)) return;
  const statusText = typeof update.statusText === "string" ? update.statusText.trim().slice(0, 240) : "";
  const outline = Array.isArray(update.outline) && update.outline.length > 0
    ? update.outline.map(page => ({ ...page }))
    : undefined;
  const outlineTheme = update.outlineTheme && typeof update.outlineTheme === "object"
    ? { ...update.outlineTheme }
    : undefined;
  if (!statusText && !outline && !outlineTheme) return;

  let sessionMap = liveStepProgress.get(sessionId);
  if (!sessionMap) {
    sessionMap = new Map();
    liveStepProgress.set(sessionId, sessionMap);
  }
  let changed = false;
  if (statusText) {
    const key = update.stepId ? `${update.turnId}:${update.stepId}` : update.turnId;
    const prev = sessionMap.get(key);
    if (!prev?.ended && prev?.statusText !== statusText) {
      sessionMap.set(key, { ...prev, statusText });
      changed = true;
    }
  }
  if (outline || outlineTheme) {
    const prevTurn = sessionMap.get(update.turnId);
    sessionMap.set(update.turnId, {
      ...prevTurn,
      ...(outline && { outline }),
      ...(outlineTheme && { outlineTheme }),
    });
    changed = true;
  }
  if (!changed) return;
  for (const listener of reasoningListeners) listener(sessionId);
}

function deleteReasoningEntries(sessionId: string, turnId?: string, stepId?: string): boolean {
  let removed = false;
  if (!turnId) {
    if (liveReasoning.delete(sessionId)) removed = true;
    if (liveStepProgress.delete(sessionId)) removed = true;
    return removed;
  }
  const sessionMap = liveReasoning.get(sessionId);
  if (sessionMap) {
    if (stepId) {
      if (sessionMap.delete(`${turnId}:${stepId}`)) removed = true;
      if (sessionMap.delete(turnId)) removed = true;
    } else {
      const prefix = `${turnId}:`;
      for (const key of [...sessionMap.keys()]) {
        if (key === turnId || key.startsWith(prefix)) {
          sessionMap.delete(key);
          removed = true;
        }
      }
    }
    if (!sessionMap.size) liveReasoning.delete(sessionId);
  }
  const progressMap = liveStepProgress.get(sessionId);
  if (progressMap) {
    if (stepId) {
      if (progressMap.delete(`${turnId}:${stepId}`)) removed = true;
    } else {
      const prefix = `${turnId}:`;
      for (const key of [...progressMap.keys()]) {
        if (key === turnId || key.startsWith(prefix)) {
          progressMap.delete(key);
          removed = true;
        }
      }
    }
    if (!progressMap.size) liveStepProgress.delete(sessionId);
  }
  return removed;
}

export function clearHostSessionReasoning(sessionId: string, turnId?: string, stepId?: string) {
  if (deleteReasoningEntries(sessionId, turnId, stepId)) {
    notifyLifecycle(sessionId);
  }
}

export function markHostStepEnded(sessionId: string, turnId: string, stepId: string) {
  const sessionMap = liveReasoning.get(sessionId);
  if (sessionMap) {
    const exact = sessionMap.get(`${turnId}:${stepId}`);
    if (exact) exact.ended = true;
    const fallback = sessionMap.get(turnId);
    if (fallback && !fallback.endedStepId) fallback.endedStepId = stepId;
  }
  const progressMap = liveStepProgress.get(sessionId);
  if (progressMap) {
    const exact = progressMap.get(`${turnId}:${stepId}`);
    if (exact) exact.ended = true;
  }
}

/** Tracks a mounted conversation subscription across transient socket disconnects until disposed. */
export function registerHostSessionScope(sessionId: string): () => void {
  mountedSubscriptions.set(sessionId, (mountedSubscriptions.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (mountedSubscriptions.get(sessionId) ?? 1) - 1;
    if (next <= 0) {
      mountedSubscriptions.delete(sessionId);
      for (const listener of scopeUnmountListeners) listener(sessionId);
    } else mountedSubscriptions.set(sessionId, next);
  };
}

/**
 * Tracks a mounted unaddressed folder scope in the UI so leaving that folder (to another folder,
 * an addressed conversation, or a local file) cancels its Host-switch recovery and prevents stale
 * background folders from being reloaded or broadcast over the current view.
 */
export function registerHostFolderScope(folderId: string): () => void {
  mountedFolderScopes.set(folderId, (mountedFolderScopes.get(folderId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (mountedFolderScopes.get(folderId) ?? 1) - 1;
    if (next <= 0) {
      mountedFolderScopes.delete(folderId);
      for (const listener of folderScopeUnmountListeners) listener(folderId);
    } else mountedFolderScopes.set(folderId, next);
  };
}

/** A validated replay frame confirms the Host registered the subscription. */
export function reportHostSessionSubscribed(
  sessionId: string,
  stream: WebSocket,
  hostGen = currentHostGeneration(),
  seq?: number,
) {
  if (hostGen !== currentHostGeneration()) return;
  const previous = activeStreamOf(sessionId);
  if (previous && previous !== stream) {
    liveReasoning.delete(sessionId);
  }
  activeSessions.set(sessionId, { stream, hostGen });
  reportHostSessionEvent(sessionId, stream, seq);
}

export function reportHostSessionDisconnected(sessionId: string, stream: WebSocket) {
  if (activeSessions.get(sessionId)?.stream === stream) {
    activeSessions.delete(sessionId);
    liveReasoning.delete(sessionId);
    // Retain sequenced control states (paused/resumed/ended) across same-Host disconnects
    // until a projection covers their seq; clear them only on an actual Host identity change.
    for (const listener of disconnectListeners) listener(sessionId);
  }
}

function isSubscribed(sessionId: string) {
  return activeStreamOf(sessionId)?.readyState === WebSocket.OPEN;
}

function waitForSession(sessionId: string) {
  if (isSubscribed(sessionId)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      listeners.delete(ready);
      reject(new Error("The document is waiting for its Host connection. Try sending again."));
    }, 10_000);
    function ready(id: string) {
      if (id !== sessionId || !isSubscribed(sessionId)) return;
      clearTimeout(timeout);
      listeners.delete(ready);
      resolve();
    }
    listeners.add(ready);
  });
}

function routeId(id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid Host session or turn ID");
  return encodeURIComponent(id);
}

function sessionPath(id: string) {
  return `/v1/sessions/${routeId(id)}`;
}

export function formatHostTaskErrors(task: AgentTask): AgentTask {
  function formatSingleTask(run: AgentTask): AgentTask {
    const raw = (run.errorDetail ?? run.error)?.trim();
    const resumable = (run.recovery?.readyPages ?? 0) > 0;
    const batch = run.batch?.some(item => item.errorDetail || item.error) ? run.batch.map(item => {
      const rawItem = (item.errorDetail ?? item.error)?.trim();
      return rawItem ? { ...item, error: agentErrorSummary(rawItem), errorDetail: rawItem } : item;
    }) : undefined;
    const image = run.image?.runs.some(item => item.error) ? {
      ...run.image,
      runs: run.image.runs.map(item => item.error ? { ...item, error: agentErrorSummary(item.error) } : item),
    } : undefined;
    if (!raw && !batch && !image) return run;
    return {
      ...run,
      ...(raw && { error: agentErrorSummary(raw, { resumable }), errorDetail: raw }),
      ...(batch && { batch }),
      ...(image && { image }),
    };
  }
  const formatted = formatSingleTask(task);
  return task.history ? { ...formatted, history: task.history.map(formatHostTaskErrors) } : formatted;
}

export function createHostSessionReader(request: HostRequest): Pick<AgentPort, "list" | "current" | "openConversation"> {
  function list(query: URLSearchParams) {
    const suffix = query.size ? `?${query}` : "";
    return hostResult(request<AgentTaskSummary[]>("GET", `/v1/sessions${suffix}`));
  }
  async function openConversation(folderId: string, sessionId: string) {
    const task = await hostResult(request<AgentTask | null>("GET", `${sessionPath(sessionId)}/projection`));
    if (task && (task.folderId !== folderId || (task.conversationId ?? task.id) !== sessionId)) {
      throw new Error("Host returned a task from another conversation");
    }
    return task ? formatHostTaskErrors(task) : null;
  }
  return {
    openConversation,
    list(options) {
      const query = new URLSearchParams();
      if (options?.limit !== undefined) query.set("limit", String(options.limit));
      if (options?.individualRuns) query.set("individualRuns", "true");
      return list(query);
    },
    async current(folderId) {
      const [latest] = await list(new URLSearchParams({ folderId, limit: "1" }));
      return latest ? openConversation(folderId, latest.conversationId ?? latest.id) : null;
    },
  };
}

type EditorDocument = "docx" | "xlsx" | "pptx";
type MediaDocument = "img" | "gif";
type GenerationMode = Pick<SendInput, "generationMode">;
type OfficeGeneration =
  | (GenerationMode & { kind: "pptx"; documentType: "pptx"; templateId?: string; includeImages: boolean; enableWebSearch?: true })
  | (GenerationMode & { kind: "document"; documentType: "docx" | "xlsx"; appendFileId?: string })
  | { kind: "image"; documentType: "img"; ratio?: "square" | "landscape" | "portrait"; size?: string; style?: string; baseFileId?: string }
  | { kind: "gif"; documentType: "gif"; fps?: number };
type SubmissionIdentity = Pick<SendInput, "messageId" | "inputIntent" | "approvalMode" | "skillNames" | "mcpServerIds"> & {
  modelId?: string;
  contextFiles?: Pick<FileMeta, "id" | "folderId">[];
};
type Turn = Pick<SendInput, "text" | "mentions" | "attachments" | "reference"> & SubmissionIdentity;
type Answer = Parameters<AgentPort["answer"]>[0];
type ProjectionListener = (event: AgentEvent) => void;

export const hostMediaTextOnly = "Remove the attachments and extra references to continue. To edit a picture, open a PNG, JPEG or WebP in the project.";
export function canUseImageBase(name: string | undefined) {
  return /\.(?:png|jpe?g|webp)$/i.test(name ?? "");
}

export function isWorkbookImageName(name: string) {
  return /\.(png|jpe?g|gif)$/i.test(name);
}

export function createHostSessions(request: HostRequest, legacy: AgentPort) {
  const reader = createHostSessionReader(request);
  const folders = new Map<string, string>();
  /** Remembers the requested folderId before the first projection succeeds so initial-open 503s can still catch up. */
  const knownFolders = new Map<string, string>();
  const reviewedEdits = new Map<string, string>();
  const creating = new Map<string, Promise<AgentTask>>();
  const projectionListeners = new Set<ProjectionListener>();
  type DeliveredProjection = {
    raw: AgentTask;
    rawSnapshot: string;
    overlaid: boolean;
    liveKey: string;
  };
  type BaselineEntry = {
    raw: AgentTask;
    /** Status reported directly by HTTP projection before stream control synthesis. */
    httpStatus: AgentTask["status"];
    journalSeq?: number;
    readSeq: number;
    hostResetAt: number;
    hostGen: number;
  };
  const pending = new Map<string, {
    stream: WebSocket;
    rerun: boolean;
    active?: { controller: AbortController; timer: ReturnType<typeof setTimeout> };
  }>();
  const refreshSlowRequests = new Map<string, Set<{ controller: AbortController; graceTimer: ReturnType<typeof setTimeout> }>>();
  /** Tracks consecutive refresh timeouts per session so events arriving before a scheduled retry preserve deadline escalation. */
  const refreshTimeoutStreaks = new Map<string, number>();
  const refreshDeadlineMs = 800;
  const refreshLateGraceMs = 1_000;
  const maxSlowRefreshesPerSession = 1;
  const baselines = new Map<string, BaselineEntry>();
  /** Tracks ONLY projections actually broadcast to projectionListeners (never mutated by direct reads). */
  const delivered = new Map<string, DeliveredProjection>();
  /** Tracks sessions where a direct read returned an overlaid live-reasoning view so disconnect/reset strips it. */
  const directOverlaid = new Set<string>();
  let activeCurrentFolder: string | undefined;
  /** Tracks only conversations confirmed as a folder's current() conversation on a Host generation. */
  const confirmedFolderCurrent = new Map<string, { id: string; hostGen: number; readSeq: number; epoch: number }>();
  /** Tracks active in-flight direct current(folder) calls so superseded callers immediately join the winning lookup. */
  const inflightFolderReads = new Map<string, {
    epoch: number;
    promise: Promise<AgentTask | null>;
    supersede: (next: Promise<AgentTask | null> | null) => void;
  }>();
  /** Tracks pending Host-switch folder reloads so direct current() reads also notify subscribers if they win the race. */
  const pendingFolderReloads = new Map<string, { hostGen: number; epoch: number; emitClearOnExhaust: boolean }>();
  /** Monotonic per-folder epoch so stale in-flight folder recoveries cannot overwrite newer current()/startConversation(). */
  const folderEpochs = new Map<string, number>();
  let nextFolderEpoch = 0;
  const folderEpochOf = (folder: string) => folderEpochs.get(folder) ?? 0;
  const bumpFolderEpoch = (folder: string) => {
    const next = ++nextFolderEpoch;
    folderEpochs.set(folder, next);
    return next;
  };
  const reasoningTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const completionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const completionRetryAttempts = new Map<string, { seq: number; attempts: number }>();
  const acceptedAtStreamSeq = new Map<string, number>();
  const hostReloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeHostReloads = new Map<string, { controller: AbortController; timer: ReturnType<typeof setTimeout> }>();
  const patientHostReloads = new Map<string, AbortController>();
  const pendingHostReloads = new Map<string, { hostGen: number; wasMounted: boolean }>();
  const folderReloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeFolderReloads = new Map<string, AbortController>();
  const patientFolderReloads = new Map<string, AbortController>();
  const patientRefreshes = new Map<string, AbortController>();
  const completionRetryDelaysMs = [150, 400, 1_000, 2_500];
  const hostReloadDelaysMs = [150, 400, 1_000];
  const hostRecoveryProbeMs = 1_500;
  /** Escalating per-GET deadline for bounded Host-switch recovery so consistently slow Hosts still recover cleanly. */
  const hostReloadDeadlineMs = (attempt: number) =>
    Math.min(refreshDeadlineMs * (2 ** Math.min(attempt, 3)), 6_400);
  let nextReadSeq = 0;

  function recordKnownFolder(sessionId: string, folderId: string) {
    knownFolders.delete(sessionId);
    knownFolders.set(sessionId, folderId);
    if (knownFolders.size > 256) {
      for (const candidate of knownFolders.keys()) {
        if (candidate === sessionId) continue;
        if (activeStreamOf(candidate) || mountedSubscriptions.has(candidate)) continue;
        knownFolders.delete(candidate);
        if (knownFolders.size <= 256) break;
      }
    }
  }

  async function fetchProjectionSettled(
    folderId: string,
    sessionId: string,
    options?: { expectedHostGen?: number; signal?: AbortSignal },
  ): Promise<
    | { ok: true; task: AgentTask | null; hostGen: number | undefined }
    | { ok: false; error: unknown; hostGen: number | undefined }
  > {
    const req = request<AgentTask | null>("GET", `${sessionPath(sessionId)}/projection`, undefined, options);
    try {
      const task = await hostResult(req);
      const hostGen = hostRequestGeneration(req);
      if (task && (task.folderId !== folderId || (task.conversationId ?? task.id) !== sessionId)) {
        return { ok: false, error: new Error("Host returned a task from another conversation"), hostGen };
      }
      return { ok: true, task, hostGen };
    } catch (error) {
      return { ok: false, error, hostGen: hostRequestGeneration(req) };
    }
  }

  function pruneSessionCaches(keepId: string) {
    const maxCachedSessions = 64;
    // Evict oldest inactive sessions from baselines, delivered, and turnControlStates together
    // so inactive projections and control metadata are reclaimed while active/visible guards stay intact.
    const evictFrom = (map: Map<string, unknown>) => {
      if (map.size <= maxCachedSessions) return;
      for (const candidate of map.keys()) {
        if (candidate === keepId) continue;
        if (activeStreamOf(candidate) || mountedSubscriptions.has(candidate)) continue;
        baselines.delete(candidate);
        delivered.delete(candidate);
        directOverlaid.delete(candidate);
        acceptedAtStreamSeq.delete(candidate);
        knownFolders.delete(candidate);
        refreshTimeoutStreaks.delete(candidate);
        turnControlStates.delete(candidate);
        sessionJournalSeqs.delete(candidate);
        streamHighSeqs.delete(candidate);
        if (map.size <= maxCachedSessions) break;
      }
    };
    evictFrom(baselines);
    evictFrom(delivered);
  }

  function setDelivered(id: string, entry: DeliveredProjection) {
    delivered.delete(id);
    delivered.set(id, entry);
    pruneSessionCaches(id);
  }

  function currentBaseline(id: string): BaselineEntry | undefined {
    const entry = baselines.get(id);
    if (!entry) return undefined;
    if (entry.hostGen !== currentHostGeneration() || entry.hostResetAt < (sessionHostResetAt.get(id) ?? 0)) {
      baselines.delete(id);
      delivered.delete(id);
      return undefined;
    }
    return entry;
  }

  function journalSeqOf(task: AgentTask): number | undefined {
    return typeof task.journalSeq === "number" && Number.isFinite(task.journalSeq) && task.journalSeq > 0
      ? task.journalSeq
      : undefined;
  }

  function isStaleProjection(existing: BaselineEntry | undefined, incoming: AgentTask, readSeq: number): boolean {
    if (!existing) return false;
    const incomingSeq = journalSeqOf(incoming);
    if (incomingSeq !== undefined && existing.journalSeq !== undefined) {
      if (incomingSeq < existing.journalSeq) return true;
      if (incomingSeq > existing.journalSeq) return false;
      return readSeq < existing.readSeq;
    }
    return readSeq < existing.readSeq;
  }

  function cancelReasoningTimer(id: string) {
    const timer = reasoningTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      reasoningTimers.delete(id);
    }
  }

  function cancelCompletionRetry(id: string) {
    const timer = completionRetryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      completionRetryTimers.delete(id);
    }
  }

  function cancelHostReloadTimer(id: string, keepPatient = false) {
    const timer = hostReloadTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      hostReloadTimers.delete(id);
    }
    const active = activeHostReloads.get(id);
    if (active) {
      clearTimeout(active.timer);
      activeHostReloads.delete(id);
      active.controller.abort();
    }
    if (!keepPatient) {
      const patient = patientHostReloads.get(id);
      if (patient) {
        patientHostReloads.delete(id);
        patient.abort();
      }
    }
  }

  function cancelFolderReloadTimer(folder: string, keepPatient = false) {
    const timer = folderReloadTimers.get(folder);
    if (timer !== undefined) {
      clearTimeout(timer);
      folderReloadTimers.delete(folder);
    }
    const controller = activeFolderReloads.get(folder);
    if (controller) {
      activeFolderReloads.delete(folder);
      controller.abort();
    }
    if (!keepPatient) {
      const patient = patientFolderReloads.get(folder);
      if (patient) {
        patientFolderReloads.delete(folder);
        patient.abort();
      }
    }
  }

  function abortPatientRefresh(id: string) {
    const patient = patientRefreshes.get(id);
    if (patient) {
      patientRefreshes.delete(id);
      patient.abort();
    }
  }

  function latestEndedStreamControl(id: string): { turnId: string; seq: number } | undefined {
    const controls = turnControlStates.get(id);
    if (!controls?.size) return undefined;
    let latest: { turnId: string; seq: number } | undefined;
    for (const [turnId, state] of controls) {
      if (state.kind === "ended" && state.fromStream && state.seq > 0) {
        if (!latest || state.seq > latest.seq) latest = { turnId, seq: state.seq };
      }
    }
    return latest;
  }

  function catchupTargetSeq(id: string): number {
    return Math.max(streamHighSeqs.get(id) ?? 0, latestEndedStreamControl(id)?.seq ?? 0);
  }

  function needsProjectionCatchup(id: string): boolean {
    const targetSeq = catchupTargetSeq(id);
    const latestEnded = latestEndedStreamControl(id);
    if (targetSeq <= 0 && !latestEnded) return false;
    const base = currentBaseline(id);
    if (!base) return true;
    const baseSeq = base.journalSeq ?? 0;
    if (baseSeq > 0) return baseSeq < targetSeq;
    // Unsequenced fallback (projections/mocks omitting journalSeq):
    if (targetSeq > (acceptedAtStreamSeq.get(id) ?? 0)) return true;
    if (!latestEnded) return false;
    const controls = turnControlStates.get(id)!;
    for (const [turnId, state] of controls) {
      if (state.kind !== "ended" || !state.fromStream || state.seq <= 0) continue;
      if (base.raw.id === turnId && base.httpStatus !== "done") return true;
      if (base.raw.image?.runs.some(run => run.taskId === turnId && run.status === "running")) return true;
    }
    if (base.raw.id === latestEnded.turnId) return false;
    if (base.raw.image?.runs.some(run => run.taskId === latestEnded.turnId)) return false;
    if (base.raw.history?.some(prior => prior.id === latestEnded.turnId && prior.status === "done")) return false;
    return true;
  }

  function scheduleCatchupRetry(id: string, minDeadlineAttempt = 0) {
    const targetSeq = catchupTargetSeq(id);
    if (!isSubscribed(id) || !projectionListeners.size || targetSeq <= 0 || !needsProjectionCatchup(id)) {
      cancelCompletionRetry(id);
      completionRetryAttempts.delete(id);
      return;
    }
    const prev = completionRetryAttempts.get(id);
    const attempt = prev && prev.seq === targetSeq ? prev.attempts : 0;
    if (completionRetryTimers.has(id)) {
      if (prev && prev.seq === targetSeq) return;
      cancelCompletionRetry(id);
    }
    if (attempt >= completionRetryDelaysMs.length && !mountedSubscriptions.has(id)) return;
    const delay = attempt < completionRetryDelaysMs.length ? completionRetryDelaysMs[attempt] : hostRecoveryProbeMs;
    const nextAttempt = attempt + 1;
    const deadlineAttempt = Math.max(nextAttempt, minDeadlineAttempt);
    completionRetryAttempts.set(id, { seq: targetSeq, attempts: nextAttempt });
    const timer = setTimeout(() => {
      completionRetryTimers.delete(id);
      if (isSubscribed(id) && projectionListeners.size && needsProjectionCatchup(id)) {
        void refresh(id, deadlineAttempt);
      }
    }, delay);
    completionRetryTimers.set(id, timer);
  }

  function abortSlowRefreshes(id: string) {
    const set = refreshSlowRequests.get(id);
    if (!set) return;
    for (const entry of set) {
      clearTimeout(entry.graceTimer);
      entry.controller.abort();
    }
    refreshSlowRequests.delete(id);
  }

  function parkSlowRefresh(id: string, controller: AbortController): () => void {
    let set = refreshSlowRequests.get(id);
    if (!set) {
      set = new Set();
      refreshSlowRequests.set(id, set);
    }
    while (set.size >= maxSlowRefreshesPerSession) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      clearTimeout(oldest.graceTimer);
      oldest.controller.abort();
      set.delete(oldest);
    }
    const entry = {
      controller,
      graceTimer: setTimeout(() => {
        set!.delete(entry);
        if (!set!.size && refreshSlowRequests.get(id) === set) refreshSlowRequests.delete(id);
        controller.abort();
      }, refreshLateGraceMs),
    };
    set.add(entry);
    return () => {
      clearTimeout(entry.graceTimer);
      set!.delete(entry);
      if (!set!.size && refreshSlowRequests.get(id) === set) refreshSlowRequests.delete(id);
    };
  }

  function clearPendingRefresh(id: string) {
    const inflight = pending.get(id);
    if (inflight?.active) {
      clearTimeout(inflight.active.timer);
      inflight.active.controller.abort();
      inflight.active = undefined;
    }
    pending.delete(id);
    refreshTimeoutStreaks.delete(id);
    abortSlowRefreshes(id);
    abortPatientRefresh(id);
  }

  function evictSessionCache(id: string) {
    cancelReasoningTimer(id);
    cancelCompletionRetry(id);
    cancelHostReloadTimer(id);
    pendingHostReloads.delete(id);
    completionRetryAttempts.delete(id);
    acceptedAtStreamSeq.delete(id);
    clearPendingRefresh(id);
    baselines.delete(id);
    delivered.delete(id);
    directOverlaid.delete(id);
  }

  function pruneConfirmedReasoning(sessionId: string, raw: AgentTask) {
    const sessionMap = liveReasoning.get(sessionId);
    if (!sessionMap?.size) return;
    if (raw.history?.length) {
      for (const prior of raw.history) {
        if (prior.status === "done") deleteReasoningEntries(sessionId, prior.id);
      }
      if (!liveReasoning.has(sessionId)) return;
    }
    const controls = turnControlStates.get(sessionId);
    if (controls?.size) {
      for (const [endedTurnId, state] of controls) {
        if (endedTurnId !== raw.id && state.kind === "ended") {
          deleteReasoningEntries(sessionId, endedTurnId);
        }
      }
      if (!liveReasoning.has(sessionId)) return;
    }
    if (raw.status === "done") {
      deleteReasoningEntries(sessionId, raw.id);
      return;
    }
    const fallback = sessionMap.get(raw.id);
    let anyActive = false;
    for (const step of raw.steps) {
      if (step.state === "active") anyActive = true;
      if (step.state !== "active" || step.reasoning) {
        sessionMap.delete(`${raw.id}:${step.id}`);
        if (fallback?.endedStepId === step.id) sessionMap.delete(raw.id);
      }
    }
    if (!anyActive) sessionMap.delete(raw.id);
    if (!sessionMap.size) liveReasoning.delete(sessionId);
  }

  function reconcileTurnControl(raw: AgentTask): AgentTask {
    const sessionId = raw.conversationId ?? raw.id;
    const controls = turnControlStates.get(sessionId);
    if (!controls?.size) return raw;
    const rawSeq = journalSeqOf(raw);
    const applies = (entry: TurnControlState | undefined): entry is TurnControlState =>
      Boolean(entry && entry.fromStream && entry.seq > 0 && (rawSeq === undefined || entry.seq > rawSeq));

    // Parallel image series stay active ("writing") as long as ANY image run is still running.
    if (raw.documentType === "img" && raw.image?.runs.length) {
      let runsChanged = false;
      const runs = raw.image.runs.map(run => {
        const runControl = controls.get(run.taskId);
        if (applies(runControl) && runControl.kind === "ended" && run.status === "running") {
          runsChanged = true;
          const nextStatus: "done" | "failed" | "cancelled" =
            runControl.outcome === "completed" ? "done"
              : runControl.outcome === "failed" ? "failed"
                : "cancelled";
          return { ...run, status: nextStatus };
        }
        return run;
      });
      const anyRunning = runs.some(run => run.status === "running");
      if (anyRunning) {
        return runsChanged ? { ...raw, status: "writing", image: { runs } } : raw;
      }
      const headControl = controls.get(raw.id);
      if (applies(headControl) && headControl.kind === "ended" && headControl.outcome !== "completed" && raw.status !== "done") {
        return {
          ...raw,
          status: "done",
          question: null,
          image: { runs },
          ...(headControl.outcome ? { outcome: headControl.outcome } : {}),
          ...(headControl.at !== undefined && raw.finishedAt === undefined ? { finishedAt: headControl.at } : {}),
        };
      }
      // If the newest run had already finished and the last older running image just ended,
      // end the overall busy state without replacing the newest run's own outcome.
      const headRun = runs.find(run => run.taskId === raw.id);
      const headCompletedFromStream = Boolean(applies(headControl) && headControl.kind === "ended" && headControl.outcome === "completed");
      if (runsChanged && raw.status !== "done" && headRun && headRun.status !== "running" && !headCompletedFromStream) {
        const headOutcome: AgentTask["outcome"] = raw.outcome
          ?? (headRun.status === "done" ? "completed" : headRun.status === "failed" ? "failed" : "stopped");
        return {
          ...raw,
          status: "done",
          question: null,
          outcome: headOutcome,
          image: { runs },
        };
      }
      return runsChanged ? { ...raw, image: { runs } } : raw;
    }

    const control = controls.get(raw.id);
    if (!applies(control)) return raw;
    if (control.kind === "ended") {
      // Never synthesize successful completion on a pre-completion projection; wait for the
      // authoritative completed projection carrying durable reasoning and final reply.
      if (raw.status === "done" || control.outcome === "completed") return raw;
      return {
        ...raw,
        status: "done",
        question: null,
        ...(control.outcome ? { outcome: control.outcome } : {}),
        ...(control.at !== undefined && raw.finishedAt === undefined ? { finishedAt: control.at } : {}),
      };
    }
    if (raw.status === "done") return raw;
    if (control.kind === "resumed" && raw.status === "paused") {
      return { ...raw, status: raw.question ? "awaiting-review" : "working" };
    }
    if (control.kind === "paused" && raw.status !== "paused") {
      return {
        ...raw,
        status: "paused",
        acceptsSteering: false,
        ...(raw.queued ? { queued: raw.queued.map(item => (item.canSteer ? { ...item, canSteer: false } : item)) } : {}),
      };
    }
    return raw;
  }

  function overlayLiveReasoning(raw: AgentTask): { task: AgentTask; overlaid: boolean; liveKey: string } {
    const sessionId = raw.conversationId ?? raw.id;
    if (raw.status === "done") {
      deleteReasoningEntries(sessionId, raw.id);
      return { task: raw, overlaid: false, liveKey: "" };
    }
    if (raw.status === "paused" || shouldHideLiveOverlay(sessionId, raw.id)) {
      return { task: raw, overlaid: false, liveKey: "" };
    }
    const sessionMap = liveReasoning.get(sessionId);
    const progressMap = liveStepProgress.get(sessionId);
    if (!sessionMap?.size && !progressMap?.size) return { task: raw, overlaid: false, liveKey: "" };
    let overlaid = false;
    const keyParts: string[] = [];
    const steps = raw.steps.map((step, index) => {
      if (step.state !== "active") return step;
      let nextStep = step;
      // Durable reasoning always takes precedence over ephemeral buffers.
      if (!step.reasoning && sessionMap?.size) {
        const exact = sessionMap.get(`${raw.id}:${step.id}`);
        const fallback = !exact && index === raw.steps.length - 1
          ? sessionMap.get(raw.id)
          : undefined;
        const live = (exact ?? fallback)?.text;
        if (live) {
          overlaid = true;
          keyParts.push(`r:${step.id}:${live}`);
          nextStep = { ...nextStep, reasoning: live };
        }
      }
      if (progressMap?.size) {
        const exactProg = progressMap.get(`${raw.id}:${step.id}`);
        const fallbackProg = !exactProg && index === raw.steps.length - 1
          ? progressMap.get(raw.id)
          : undefined;
        const statusText = (exactProg && !exactProg.ended ? exactProg.statusText : undefined)
          ?? (fallbackProg && !fallbackProg.ended ? fallbackProg.statusText : undefined);
        if (statusText && statusText !== nextStep.detail && statusText !== nextStep.label) {
          overlaid = true;
          keyParts.push(`d:${step.id}:${statusText}`);
          nextStep = { ...nextStep, detail: statusText };
        }
      }
      return nextStep;
    });
    let nextOutline = raw.outline;
    let nextOutlineTheme = raw.outlineTheme;
    const turnProgress = progressMap?.get(raw.id);
    const liveOutline = turnProgress?.outline;
    const liveOutlineTheme = turnProgress?.outlineTheme;
    if (liveOutline?.length) {
      overlaid = true;
      nextOutline = liveOutline.map(page => ({ ...page }));
      keyParts.push(`o:${liveOutline.map(p => `${p.slide}:${p.state ?? ""}:${p.title}:${p.takeaway ?? ""}:${p.bullets?.length ?? 0}:${p.sections?.length ?? 0}:${p.metrics?.length ?? 0}`).join("|")}`);
    }
    if (liveOutlineTheme) {
      overlaid = true;
      nextOutlineTheme = { ...liveOutlineTheme };
      keyParts.push(`ot:${Object.entries(liveOutlineTheme).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(",")}`);
    }
    return overlaid
      ? {
          task: {
            ...raw,
            steps,
            ...(nextOutline ? { outline: nextOutline } : {}),
            ...(nextOutlineTheme ? { outlineTheme: nextOutlineTheme } : {}),
          },
          overlaid: true,
          liveKey: keyParts.join("\0"),
        }
      : { task: raw, overlaid: false, liveKey: "" };
  }

  function acceptFetched(
    raw: AgentTask,
    readSeq: number,
    hostGen?: number,
    capturedStreamSeq = streamHighSeqs.get(raw.conversationId ?? raw.id) ?? 0,
  ): { task: AgentTask; accepted: boolean } {
    const sessionId = raw.conversationId ?? raw.id;
    folders.set(sessionId, raw.folderId);
    const existing = currentBaseline(sessionId);
    if (isStaleProjection(existing, raw, readSeq)) {
      return { task: reconcileTurnControl(existing!.raw), accepted: false };
    }
    const incomingSeq = journalSeqOf(raw);
    if (incomingSeq !== undefined) recordSessionJournalSeq(sessionId, incomingSeq);
    else if (capturedStreamSeq > (acceptedAtStreamSeq.get(sessionId) ?? 0)) {
      acceptedAtStreamSeq.set(sessionId, capturedStreamSeq);
    }
    // Initialize control state from HTTP using its journalSeq (or 0 if absent).
    const httpKind: TurnControlState["kind"] = raw.status === "done" ? "ended" : raw.status === "paused" ? "paused" : "resumed";
    setTurnControlState(sessionId, raw.id, httpKind, incomingSeq ?? 0, false, raw.outcome);
    const reconciled = formatHostTaskErrors(reconcileTurnControl(raw));
    for (const run of [reconciled, ...(reconciled.history ?? [])]) {
      if (run.suggestion?.undoable && !run.suggestion.granularReview) reviewedEdits.set(run.suggestion.id, sessionId);
    }
    pruneConfirmedReasoning(sessionId, reconciled);
    if (reconciled.status === "done") cancelReasoningTimer(sessionId);
    const pendingHostReload = pendingHostReloads.get(sessionId);
    const effectiveHostGen = hostGen ?? currentHostGeneration();
    if (pendingHostReload && pendingHostReload.hostGen === effectiveHostGen) {
      pendingHostReloads.delete(sessionId);
      cancelHostReloadTimer(sessionId);
    }
    baselines.delete(sessionId);
    baselines.set(sessionId, {
      raw: reconciled,
      httpStatus: raw.status,
      journalSeq: incomingSeq,
      readSeq,
      hostResetAt: sessionHostResetAt.get(sessionId) ?? 0,
      hostGen: effectiveHostGen,
    });
    let cancelledSubscriptionCatchup = false;
    if (!needsProjectionCatchup(sessionId)) {
      const activeRefresh = pending.get(sessionId);
      const canAbortActive = Boolean(activeRefresh?.active && !activeRefresh.rerun);
      cancelledSubscriptionCatchup = Boolean(
        completionRetryTimers.has(sessionId)
        || refreshSlowRequests.has(sessionId)
        || patientRefreshes.has(sessionId)
        || canAbortActive,
      );
      cancelCompletionRetry(sessionId);
      completionRetryAttempts.delete(sessionId);
      refreshTimeoutStreaks.delete(sessionId);
      abortSlowRefreshes(sessionId);
      abortPatientRefresh(sessionId);
      if (canAbortActive && activeRefresh?.active) {
        clearTimeout(activeRefresh.active.timer);
        activeRefresh.active.controller.abort();
        activeRefresh.active = undefined;
        pending.delete(sessionId);
      }
    }
    pruneSessionCaches(sessionId);
    // If a Host-switch reload or active subscription catch-up was superseded/cancelled by this
    // accepted baseline (e.g. from prepare() or openConversation()), publish it immediately so
    // subscribers never stay stuck on an older card after their refresh was cancelled.
    const shouldEmitForReload = Boolean(
      pendingHostReload
      && pendingHostReload.hostGen === effectiveHostGen
      && (!pendingHostReload.wasMounted || mountedSubscriptions.has(sessionId)),
    );
    if (
      projectionListeners.size
      && (shouldEmitForReload || (cancelledSubscriptionCatchup && isSubscribed(sessionId)))
    ) {
      emitFromRefresh(sessionId, reconciled);
    }
    if (
      pendingHostReload
      && pendingHostReload.hostGen === effectiveHostGen
      && needsProjectionCatchup(sessionId)
    ) {
      void refresh(sessionId);
    }
    return { task: reconciled, accepted: true };
  }

  function directViewFor(id: string, raw: AgentTask): AgentTask {
    if (!isSubscribed(id)) return raw;
    const { task: view, overlaid } = overlayLiveReasoning(raw);
    if (overlaid) directOverlaid.add(id);
    return view;
  }

  function emitFromRefresh(id: string, raw: AgentTask) {
    cancelReasoningTimer(id);
    const rawSnapshot = JSON.stringify(raw);
    const { task, overlaid, liveKey } = overlayLiveReasoning(raw);
    const hadDirectOverlay = !overlaid && directOverlaid.delete(id);
    const prev = delivered.get(id);
    if (!hadDirectOverlay && prev && prev.rawSnapshot === rawSnapshot && prev.overlaid === overlaid && prev.liveKey === liveKey) {
      return;
    }
    setDelivered(id, { raw, rawSnapshot, overlaid, liveKey });
    for (const listener of projectionListeners) listener({ kind: "task", task });
  }

  function flushReasoningOverlay(id: string) {
    cancelReasoningTimer(id);
    if (!isSubscribed(id) || !projectionListeners.size) return;
    const base = currentBaseline(id)?.raw;
    if (!base) return;
    const raw = reconcileTurnControl(base);
    if (raw.status === "done" || raw.status === "paused") return;
    const { task, overlaid, liveKey } = overlayLiveReasoning(raw);
    const hadDirectOverlay = !overlaid && directOverlaid.delete(id);
    const prev = delivered.get(id);
    if (!hadDirectOverlay && prev && prev.raw === raw && prev.overlaid === overlaid && prev.liveKey === liveKey) return;
    const rawSnapshot = prev?.raw === raw ? prev.rawSnapshot : JSON.stringify(raw);
    setDelivered(id, { raw, rawSnapshot, overlaid, liveKey });
    for (const listener of projectionListeners) listener({ kind: "task", task });
  }

  function startPatientRefresh(folder: string, id: string, stream: WebSocket, startHostReset: number, startStreamSeq: number) {
    if (patientRefreshes.has(id) || activeStreamOf(id) !== stream || !projectionListeners.size) return;
    const readSeq = ++nextReadSeq;
    const controller = new AbortController();
    patientRefreshes.set(id, controller);
    void fetchProjectionSettled(folder, id, { signal: controller.signal }).then(res => {
      if (patientRefreshes.get(id) === controller) patientRefreshes.delete(id);
      if (!res.ok || !res.task) return;
      if (
        isRetiredHostRead(id, startHostReset, res.hostGen)
        || activeStreamOf(id) !== stream
        || stream.readyState !== WebSocket.OPEN
        || !projectionListeners.size
      ) {
        return;
      }
      refreshTimeoutStreaks.delete(id);
      const { task: reconciled, accepted } = acceptFetched(res.task, readSeq, res.hostGen, startStreamSeq);
      if (accepted) {
        emitFromRefresh(id, reconciled);
        if (!needsProjectionCatchup(id)) {
          cancelCompletionRetry(id);
          completionRetryAttempts.delete(id);
        }
      }
    });
  }

  async function refresh(id: string, retryAttempt = 0) {
    const folder = folders.get(id) ?? knownFolders.get(id);
    const stream = activeStreamOf(id);
    if (!folder || !projectionListeners.size || !stream || stream.readyState !== WebSocket.OPEN) return;
    // Share a single per-session recovery budget (<= 2 concurrent GETs) with Host-switch recovery:
    // while reloadAfterHostChange is actively recovering this session on the current Host, let it
    // own the projection reads and hand off to refresh() if newer stream events remain once it settles.
    if (pendingHostReloads.get(id)?.hostGen === currentHostGeneration()) return;
    if (retryAttempt > (refreshTimeoutStreaks.get(id) ?? 0)) {
      refreshTimeoutStreaks.set(id, Math.min(retryAttempt, 3));
    }
    const inflight = pending.get(id);
    if (inflight && inflight.stream === stream) {
      inflight.rerun = true;
      return;
    }
    // Only clear/abort prior state if an older stream's refresh is still active; preserve any
    // parked slow GET in its bounded grace window across normal same-socket catch-up retries.
    if (inflight) clearPendingRefresh(id);
    const state: {
      stream: WebSocket;
      rerun: boolean;
      active?: { controller: AbortController; timer: ReturnType<typeof setTimeout> };
    } = { stream, rerun: false };
    pending.set(id, state);
    try {
      do {
        state.rerun = false;
        if (pending.get(id) !== state || activeStreamOf(id) !== stream || stream.readyState !== WebSocket.OPEN || !projectionListeners.size) {
          break;
        }
        const readSeq = ++nextReadSeq;
        const startHostReset = globalHostResetCounter;
        const startStreamSeq = streamHighSeqs.get(id) ?? 0;
        const effectiveAttempt = Math.max(retryAttempt, refreshTimeoutStreaks.get(id) ?? 0);
        retryAttempt = 0;
        const deadlineMs = hostReloadDeadlineMs(effectiveAttempt);
        const controller = new AbortController();
        const fetchPromise = fetchProjectionSettled(folder, id, { signal: controller.signal });
        let timedOut = false;
        let reqTimer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await new Promise<
          | { timedOut: true }
          | { timedOut: false; res: Awaited<ReturnType<typeof fetchProjectionSettled>> }
        >(resolve => {
          reqTimer = setTimeout(() => {
            if (state.active?.timer === reqTimer) state.active = undefined;
            timedOut = true;
            resolve({ timedOut: true });
          }, deadlineMs);
          state.active = { controller, timer: reqTimer };
          void fetchPromise.then(res => {
            // Only clear THIS request's own timer — never a subsequent request's timer.
            if (reqTimer !== undefined) {
              clearTimeout(reqTimer);
              if (state.active?.timer === reqTimer) state.active = undefined;
              reqTimer = undefined;
            }
            if (!timedOut) resolve({ timedOut: false, res });
          });
        });
        if (outcome.timedOut) {
          const validContext = !isRetiredHostRead(id, startHostReset, undefined)
            && pending.get(id) === state
            && activeStreamOf(id) === stream
            && projectionListeners.size > 0;
          if (!validContext) {
            controller.abort();
            break;
          }
          const nextStreak = Math.min(effectiveAttempt + 1, 3);
          refreshTimeoutStreaks.set(id, nextStreak);
          if (effectiveAttempt >= 2) {
            // Escalate from the parked grace slot to the single patient recovery slot:
            // abort this timed-out probe and any older parked grace request so total
            // concurrent projection GETs for this session strictly never exceed 2.
            controller.abort();
            abortSlowRefreshes(id);
            startPatientRefresh(folder, id, stream, startHostReset, startStreamSeq);
          } else if (patientRefreshes.has(id)) {
            // A patient read already occupies the slow slot; abort this probe to stay <= 2 concurrent GETs.
            controller.abort();
            abortSlowRefreshes(id);
          } else {
            // Keep a strictly bounded grace window for this slow request to deliver useful progress
            // on the same Host & open socket, then abort it so outstanding GETs never accumulate.
            const releaseSlow = parkSlowRefresh(id, controller);
            void fetchPromise.then(lateRes => {
              releaseSlow();
              if (!lateRes.ok || !lateRes.task) return;
              if (
                isRetiredHostRead(id, startHostReset, lateRes.hostGen)
                || activeStreamOf(id) !== stream
                || stream.readyState !== WebSocket.OPEN
                || !projectionListeners.size
              ) {
                return;
              }
              refreshTimeoutStreaks.delete(id);
              const { task: reconciled, accepted } = acceptFetched(lateRes.task, readSeq, lateRes.hostGen, startStreamSeq);
              if (accepted) {
                emitFromRefresh(id, reconciled);
                if (!needsProjectionCatchup(id)) {
                  cancelCompletionRetry(id);
                  completionRetryAttempts.delete(id);
                  abortPatientRefresh(id);
                }
              }
            });
          }
          const cached = currentBaseline(id);
          if (cached) emitFromRefresh(id, cached.raw);
          if (state.rerun) continue;
          if (needsProjectionCatchup(id)) scheduleCatchupRetry(id, nextStreak);
          break;
        }
        refreshTimeoutStreaks.delete(id);
        const { res } = outcome;
        // Reject ANY response (success or error) that settled after Host reset, socket
        // disconnect/retirement, superseding refresh, or unsubscribe.
        if (isRetiredHostRead(id, startHostReset, res.hostGen) || pending.get(id) !== state || activeStreamOf(id) !== stream || !projectionListeners.size) {
          break;
        }
        if (!res.ok) {
          // Publish any fresher accepted baseline (e.g. from a direct read that raced ahead)
          // that has not yet been broadcast to subscribers.
          const cached = currentBaseline(id);
          if (cached) emitFromRefresh(id, cached.raw);
          // If a newer event arrived while the failed request was in flight, retry once immediately;
          // otherwise if our projection is behind any streamed journal event (e.g. gate.requested,
          // turn.end, turn.paused), schedule bounded backoff retry.
          if (!state.rerun && needsProjectionCatchup(id)) scheduleCatchupRetry(id);
          continue;
        }
        if (!res.task) break;
        const { task: reconciled, accepted } = acceptFetched(res.task, readSeq, res.hostGen, startStreamSeq);
        if (!accepted) {
          // Ensure subscribers still receive the winning baseline if a direct read updated it first.
          emitFromRefresh(id, reconciled);
          if (!state.rerun && needsProjectionCatchup(id)) scheduleCatchupRetry(id);
          continue;
        }
        emitFromRefresh(id, reconciled);
        if (needsProjectionCatchup(id)) {
          if (!state.rerun) scheduleCatchupRetry(id);
        } else {
          cancelCompletionRetry(id);
          completionRetryAttempts.delete(id);
          abortPatientRefresh(id);
        }
      } while (state.rerun);
    } finally {
      if (state.active) {
        clearTimeout(state.active.timer);
        state.active = undefined;
      }
      if (pending.get(id) === state) pending.delete(id);
    }
  }

  const onEvent = (id: string) => { void refresh(id); };
  const onLifecycle = (id: string) => {
    cancelReasoningTimer(id);
    if (!projectionListeners.size) return;
    const entry = currentBaseline(id);
    const prev = delivered.get(id);
    const base = entry?.raw ?? prev?.raw;
    if (!base) return;
    const reconciled = reconcileTurnControl(base);
    if (entry) baselines.set(id, { ...entry, raw: reconciled });
    const { task, overlaid, liveKey } = overlayLiveReasoning(reconciled);
    const hadDirectOverlay = !overlaid && directOverlaid.delete(id);
    const rawSnapshot = JSON.stringify(reconciled);
    if (!hadDirectOverlay && prev && prev.rawSnapshot === rawSnapshot && prev.overlaid === overlaid && prev.liveKey === liveKey) return;
    setDelivered(id, { raw: reconciled, rawSnapshot, overlaid, liveKey });
    for (const listener of projectionListeners) listener({ kind: "task", task });
  };
  const onDisconnect = (id: string) => {
    // Clear dead-socket pending refresh and live overlay, while retaining the last accepted
    // baseline/revision for the same Host journal so stale in-flight direct reads cannot regress UI.
    cancelReasoningTimer(id);
    cancelCompletionRetry(id);
    completionRetryAttempts.delete(id);
    clearPendingRefresh(id);
    const prev = delivered.get(id);
    const hadOverlay = Boolean(prev?.overlaid || directOverlaid.delete(id));
    if (hadOverlay && projectionListeners.size) {
      const latest = currentBaseline(id)?.raw ?? prev?.raw;
      if (latest) {
        const clean = reconcileTurnControl(latest);
        const rawSnapshot = JSON.stringify(clean);
        setDelivered(id, { raw: clean, rawSnapshot, overlaid: false, liveKey: "" });
        for (const listener of projectionListeners) listener({ kind: "task", task: clean });
      }
    }
  };
  const onScopeUnmount = (id: string) => {
    cancelHostReloadTimer(id);
    pendingHostReloads.delete(id);
  };
  function leaveCurrentFolder(folder: string) {
    if (activeCurrentFolder === folder) activeCurrentFolder = undefined;
    cancelFolderReloadTimer(folder);
    pendingFolderReloads.delete(folder);
    bumpFolderEpoch(folder);
    const inflight = inflightFolderReads.get(folder);
    if (inflight) {
      inflightFolderReads.delete(folder);
      inflight.supersede(null);
    }
  }
  const onFolderScopeUnmount = (folder: string) => {
    leaveCurrentFolder(folder);
  };
  function startPatientHostReload(folder: string, id: string, hostGenAtStart: number, wasMounted: boolean) {
    if (patientHostReloads.has(id) || currentHostGeneration() !== hostGenAtStart || !projectionListeners.size) return;
    if (wasMounted && !mountedSubscriptions.has(id)) return;
    const readSeq = ++nextReadSeq;
    const startHostReset = globalHostResetCounter;
    const controller = new AbortController();
    patientHostReloads.set(id, controller);
    void fetchProjectionSettled(folder, id, { expectedHostGen: hostGenAtStart, signal: controller.signal }).then(res => {
      if (patientHostReloads.get(id) === controller) patientHostReloads.delete(id);
      if (
        controller.signal.aborted
        || pendingHostReloads.get(id)?.hostGen !== hostGenAtStart
        || currentHostGeneration() !== hostGenAtStart
        || isRetiredHostRead(id, startHostReset, res.hostGen)
        || !projectionListeners.size
      ) {
        return;
      }
      if (wasMounted && !mountedSubscriptions.has(id)) {
        pendingHostReloads.delete(id);
        return;
      }
      const existingAfter = currentBaseline(id);
      if (existingAfter) {
        cancelHostReloadTimer(id);
        pendingHostReloads.delete(id);
        emitFromRefresh(id, existingAfter.raw);
        return;
      }
      if (!res.ok) return;
      if (res.task) {
        cancelHostReloadTimer(id);
        pendingHostReloads.delete(id);
        const { task: reconciled, accepted } = acceptFetched(res.task, readSeq, res.hostGen);
        emitFromRefresh(id, accepted ? reconciled : (currentBaseline(id)?.raw ?? reconciled));
        if (needsProjectionCatchup(id)) void refresh(id);
        return;
      }
      if ((streamHighSeqs.get(id) ?? 0) > 0) {
        if (isSubscribed(id)) {
          cancelHostReloadTimer(id);
          pendingHostReloads.delete(id);
          void refresh(id);
          return;
        }
        cancelHostReloadTimer(id, true);
        const timer = setTimeout(() => {
          hostReloadTimers.delete(id);
          void reloadAfterHostChange(folder, id, hostGenAtStart, wasMounted, hostReloadDelaysMs.length);
        }, hostReloadDelaysMs[0]);
        hostReloadTimers.set(id, timer);
        return;
      }
      cancelHostReloadTimer(id);
      pendingHostReloads.delete(id);
      for (const listener of projectionListeners) {
        listener({ kind: "cleared", folderId: folder, conversationId: id });
      }
    });
  }

  async function reloadAfterHostChange(folder: string, id: string, hostGenAtStart: number, wasMounted: boolean, attempt = 0) {
    if (currentHostGeneration() !== hostGenAtStart || !projectionListeners.size) return;
    if (wasMounted && !mountedSubscriptions.has(id)) {
      pendingHostReloads.delete(id);
      return;
    }
    pendingHostReloads.set(id, { hostGen: hostGenAtStart, wasMounted });
    const existingBefore = currentBaseline(id);
    if (existingBefore) {
      cancelHostReloadTimer(id);
      pendingHostReloads.delete(id);
      emitFromRefresh(id, existingBefore.raw);
      return;
    }
    const readSeq = ++nextReadSeq;
    const startHostReset = globalHostResetCounter;
    const controller = new AbortController();
    const fetchPromise = fetchProjectionSettled(folder, id, { expectedHostGen: hostGenAtStart, signal: controller.signal });
    let reloadTimedOut = false;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    const res = await new Promise<Awaited<ReturnType<typeof fetchProjectionSettled>>>(resolve => {
      reloadTimer = setTimeout(() => {
        reloadTimedOut = true;
        if (activeHostReloads.get(id)?.controller === controller) activeHostReloads.delete(id);
        controller.abort();
        resolve({ ok: false, error: new RequestTimeoutError("Host reload timed out"), hostGen: hostGenAtStart });
      }, hostReloadDeadlineMs(attempt));
      activeHostReloads.set(id, { controller, timer: reloadTimer });
      void fetchPromise.then(settled => {
        if (reloadTimer !== undefined) {
          clearTimeout(reloadTimer);
          reloadTimer = undefined;
        }
        if (activeHostReloads.get(id)?.controller === controller) activeHostReloads.delete(id);
        if (!reloadTimedOut) resolve(settled);
      });
    });
    if (
      (!reloadTimedOut && controller.signal.aborted)
      || pendingHostReloads.get(id)?.hostGen !== hostGenAtStart
      || currentHostGeneration() !== hostGenAtStart
      || isRetiredHostRead(id, startHostReset, res.hostGen)
      || !projectionListeners.size
    ) {
      return;
    }
    if (wasMounted && !mountedSubscriptions.has(id)) {
      pendingHostReloads.delete(id);
      return;
    }
    const existingAfter = currentBaseline(id);
    if (existingAfter) {
      cancelHostReloadTimer(id);
      pendingHostReloads.delete(id);
      emitFromRefresh(id, existingAfter.raw);
      return;
    }
    if (!res.ok) {
      if (attempt === hostReloadDelaysMs.length) {
        // Initial fast retries exhausted on transient errors: clear the retired Host card from
        // view while keeping any local file session binding intact so recovery probes can restore it.
        for (const listener of projectionListeners) {
          listener({ kind: "cleared", folderId: folder, conversationId: id, keepBinding: true });
        }
      }
      const keepProbing = attempt < hostReloadDelaysMs.length
        || mountedSubscriptions.has(id)
        || (!wasMounted && isSubscribed(id));
      if (keepProbing) {
        if (reloadTimedOut && attempt >= hostReloadDelaysMs.length - 1) {
          startPatientHostReload(folder, id, hostGenAtStart, wasMounted);
        }
        cancelHostReloadTimer(id, true);
        const delay = attempt < hostReloadDelaysMs.length ? hostReloadDelaysMs[attempt] : hostRecoveryProbeMs;
        const timer = setTimeout(() => {
          hostReloadTimers.delete(id);
          void reloadAfterHostChange(folder, id, hostGenAtStart, wasMounted, attempt + 1);
        }, delay);
        hostReloadTimers.set(id, timer);
        return;
      }
      cancelHostReloadTimer(id);
      pendingHostReloads.delete(id);
      return;
    }
    if (res.task) {
      cancelHostReloadTimer(id);
      pendingHostReloads.delete(id);
      const { task: reconciled, accepted } = acceptFetched(res.task, readSeq, res.hostGen);
      emitFromRefresh(id, accepted ? reconciled : (currentBaseline(id)?.raw ?? reconciled));
      if (needsProjectionCatchup(id)) void refresh(id);
      return;
    }
    if ((streamHighSeqs.get(id) ?? 0) > 0) {
      if (isSubscribed(id)) {
        cancelHostReloadTimer(id);
        pendingHostReloads.delete(id);
        void refresh(id);
        return;
      }
      cancelHostReloadTimer(id, true);
      const timer = setTimeout(() => {
        hostReloadTimers.delete(id);
        void reloadAfterHostChange(folder, id, hostGenAtStart, wasMounted, Math.min(attempt + 1, hostReloadDelaysMs.length));
      }, hostReloadDelaysMs[0]);
      hostReloadTimers.set(id, timer);
      return;
    }
    cancelHostReloadTimer(id);
    pendingHostReloads.delete(id);
    // The replacement Host does not have this conversation: clear the addressed run.
    for (const listener of projectionListeners) {
      listener({ kind: "cleared", folderId: folder, conversationId: id });
    }
  }

  function startPatientFolderReload(
    folder: string,
    hostGenAtStart: number,
    folderEpochAtStart: number,
    emitClearOnExhaust: boolean,
  ) {
    if (
      patientFolderReloads.has(folder)
      || activeCurrentFolder !== folder
      || folderEpochOf(folder) !== folderEpochAtStart
      || currentHostGeneration() !== hostGenAtStart
      || !projectionListeners.size
    ) return;
    const startHostReset = globalHostResetCounter;
    const controller = new AbortController();
    patientFolderReloads.set(folder, controller);
    void readFolderCurrent(folder, folderEpochAtStart, false, hostGenAtStart, controller.signal, undefined).then(
      res => {
        if (patientFolderReloads.get(folder) === controller) patientFolderReloads.delete(folder);
        if (
          res.stale
          || controller.signal.aborted
          || pendingFolderReloads.get(folder)?.hostGen !== hostGenAtStart
          || pendingFolderReloads.get(folder)?.epoch !== folderEpochAtStart
          || activeCurrentFolder !== folder
          || folderEpochOf(folder) !== folderEpochAtStart
          || lastGlobalHostChangeAt > startHostReset
          || currentHostGeneration() !== hostGenAtStart
          || !projectionListeners.size
        ) return;
        cancelFolderReloadTimer(folder);
        pendingFolderReloads.delete(folder);
        if (res.task) {
          const latestId = res.task.conversationId ?? res.task.id;
          const base = currentBaseline(latestId)?.raw ?? res.task;
          emitFromRefresh(latestId, base);
          return;
        }
        const confirmed = confirmedFolderCurrent.get(folder);
        if (confirmed && confirmed.hostGen === hostGenAtStart && confirmed.epoch === folderEpochAtStart) {
          const entry = currentBaseline(confirmed.id);
          if (entry && entry.raw.folderId === folder) {
            emitFromRefresh(confirmed.id, entry.raw);
            return;
          }
        }
        if (emitClearOnExhaust) {
          for (const listener of projectionListeners) {
            listener({ kind: "cleared", folderId: folder });
          }
        }
      },
      () => {
        if (patientFolderReloads.get(folder) === controller) patientFolderReloads.delete(folder);
      },
    );
  }

  async function reloadFolderCurrentAfterHostChange(
    folder: string,
    hostGenAtStart: number,
    attempt = 0,
    emitClearOnExhaust = true,
    folderEpochAtStart = folderEpochOf(folder),
  ) {
    if (
      activeCurrentFolder !== folder
      || folderEpochOf(folder) !== folderEpochAtStart
      || currentHostGeneration() !== hostGenAtStart
      || !projectionListeners.size
    ) return;
    pendingFolderReloads.set(folder, { hostGen: hostGenAtStart, epoch: folderEpochAtStart, emitClearOnExhaust });
    const findConfirmedForThisEpoch = (): { id: string; raw: AgentTask } | undefined => {
      const confirmed = confirmedFolderCurrent.get(folder);
      if (
        !confirmed
        || confirmed.hostGen !== hostGenAtStart
        || confirmed.epoch !== folderEpochAtStart
      ) return undefined;
      const entry = currentBaseline(confirmed.id);
      return entry && entry.raw.folderId === folder ? { id: confirmed.id, raw: entry.raw } : undefined;
    };
    const startHostReset = globalHostResetCounter;
    let res: { stale: boolean; task: AgentTask | null };
    const folderController = new AbortController();
    activeFolderReloads.set(folder, folderController);
    try {
      // Give each sequential GET (list + projection) its own escalating deadline so hung requests
      // retry quickly while consistently slow replacement Hosts still complete cleanly.
      res = await readFolderCurrent(
        folder,
        folderEpochAtStart,
        false,
        hostGenAtStart,
        folderController.signal,
        hostReloadDeadlineMs(attempt),
      );
    } catch (error) {
      if (activeFolderReloads.get(folder) === folderController) activeFolderReloads.delete(folder);
      if (
        folderController.signal.aborted
        || pendingFolderReloads.get(folder)?.hostGen !== hostGenAtStart
        || pendingFolderReloads.get(folder)?.epoch !== folderEpochAtStart
        || activeCurrentFolder !== folder
        || folderEpochOf(folder) !== folderEpochAtStart
        || lastGlobalHostChangeAt > startHostReset
        || currentHostGeneration() !== hostGenAtStart
        || !projectionListeners.size
      ) return;
      const existing = findConfirmedForThisEpoch();
      if (existing) {
        cancelFolderReloadTimer(folder);
        pendingFolderReloads.delete(folder);
        emitFromRefresh(existing.id, existing.raw);
        return;
      }
      if (emitClearOnExhaust && attempt === hostReloadDelaysMs.length) {
        for (const listener of projectionListeners) {
          listener({ kind: "cleared", folderId: folder });
        }
      }
      if (activeCurrentFolder === folder) {
        if (error instanceof RequestTimeoutError && attempt >= hostReloadDelaysMs.length - 1) {
          startPatientFolderReload(folder, hostGenAtStart, folderEpochAtStart, emitClearOnExhaust);
        }
        cancelFolderReloadTimer(folder, true);
        const delay = attempt < hostReloadDelaysMs.length ? hostReloadDelaysMs[attempt] : hostRecoveryProbeMs;
        const timer = setTimeout(() => {
          folderReloadTimers.delete(folder);
          void reloadFolderCurrentAfterHostChange(folder, hostGenAtStart, attempt + 1, emitClearOnExhaust, folderEpochAtStart);
        }, delay);
        folderReloadTimers.set(folder, timer);
      } else {
        cancelFolderReloadTimer(folder);
        pendingFolderReloads.delete(folder);
      }
      return;
    }
    if (activeFolderReloads.get(folder) === folderController) activeFolderReloads.delete(folder);
    if (
      res.stale
      || folderController.signal.aborted
      || pendingFolderReloads.get(folder)?.hostGen !== hostGenAtStart
      || pendingFolderReloads.get(folder)?.epoch !== folderEpochAtStart
      || activeCurrentFolder !== folder
      || folderEpochOf(folder) !== folderEpochAtStart
      || lastGlobalHostChangeAt > startHostReset
      || currentHostGeneration() !== hostGenAtStart
      || !projectionListeners.size
    ) return;
    cancelFolderReloadTimer(folder);
    pendingFolderReloads.delete(folder);
    if (res.task) {
      const latestId = res.task.conversationId ?? res.task.id;
      const base = currentBaseline(latestId)?.raw ?? res.task;
      emitFromRefresh(latestId, base);
      return;
    }
    // Only skip clearing the unaddressed folder panel if a lookup for this exact Host generation
    // and folder epoch already confirmed a current conversation for this folder.
    const existing = findConfirmedForThisEpoch();
    if (existing) {
      emitFromRefresh(existing.id, existing.raw);
      return;
    }
    if (emitClearOnExhaust) {
      for (const listener of projectionListeners) {
        listener({ kind: "cleared", folderId: folder });
      }
    }
  }

  const onHostReset = (id: string, previouslySubscribed?: ReadonlySet<string>) => {
    const targetIds = id === "*"
      ? [...new Set([
        ...baselines.keys(),
        ...delivered.keys(),
        ...pending.keys(),
        ...reasoningTimers.keys(),
        ...completionRetryTimers.keys(),
        ...hostReloadTimers.keys(),
        ...activeHostReloads.keys(),
        ...patientHostReloads.keys(),
        ...pendingHostReloads.keys(),
        ...refreshSlowRequests.keys(),
        ...patientRefreshes.keys(),
        ...(previouslySubscribed ?? []),
      ])]
      : [id];
    const subscribedReloads: Array<{ folder: string; sessionId: string; wasMounted: boolean }> = [];
    const subscribedFolders = new Set<string>();
    for (const sessionId of targetIds) {
      const prev = delivered.get(sessionId);
      const base = baselines.get(sessionId)?.raw ?? prev?.raw;
      const folder = folders.get(sessionId) ?? knownFolders.get(sessionId) ?? base?.folderId;
      // Strip any live reasoning overlay already displayed before discarding the retired cache.
      if ((prev?.overlaid || directOverlaid.has(sessionId)) && projectionListeners.size) {
        const clean = base ?? prev?.raw;
        if (clean) {
          for (const listener of projectionListeners) listener({ kind: "task", task: clean });
        }
      }
      evictSessionCache(sessionId);
      if (id === "*" && folder && previouslySubscribed?.has(sessionId) && projectionListeners.size) {
        subscribedReloads.push({ folder, sessionId, wasMounted: mountedSubscriptions.has(sessionId) });
        subscribedFolders.add(folder);
      }
    }
    if (id !== "*" || !projectionListeners.size) return;
    confirmedFolderCurrent.clear();
    pendingFolderReloads.clear();
    for (const folder of new Set([...folderReloadTimers.keys(), ...activeFolderReloads.keys(), ...patientFolderReloads.keys()])) {
      cancelFolderReloadTimer(folder);
    }
    const hostGenNow = currentHostGeneration();
    // Publish reset results ONLY for the visible subscribed conversation/file; for an
    // unaddressed folder panel, reload once via current(folder) and keep background caches silent.
    for (const { folder, sessionId, wasMounted } of subscribedReloads) {
      void reloadAfterHostChange(folder, sessionId, hostGenNow, wasMounted);
    }
    if (activeCurrentFolder && !subscribedFolders.has(activeCurrentFolder)) {
      void reloadFolderCurrentAfterHostChange(activeCurrentFolder, hostGenNow, 0, true, folderEpochOf(activeCurrentFolder));
    }
  };
  const onReasoning = (id: string) => {
    if (!isSubscribed(id) || !projectionListeners.size) return;
    if (!currentBaseline(id)) return;
    if (reasoningTimers.has(id)) return;
    const timer = setTimeout(() => flushReasoningOverlay(id), 40);
    reasoningTimers.set(id, timer);
  };

  async function prepare({ key, sessionId, folderId, title, autoTitle, documentType, modelId }: {
    modelId?: string;
    key: string; sessionId?: string; folderId: string; title: string; autoTitle?: boolean; documentType?: EditorDocument | MediaDocument;
  }) {
    if (sessionId) recordKnownFolder(sessionId, folderId);
    let checkedHostGen: number | undefined;
    const checkExisting = async (): Promise<AgentTask | null> => {
      if (!sessionId) return null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const readSeq = ++nextReadSeq;
        const startHostReset = globalHostResetCounter;
        const res = await fetchProjectionSettled(folderId, sessionId);
        if (isRetiredHostRead(sessionId, startHostReset, res.hostGen)) {
          const latest = currentBaseline(sessionId)?.raw;
          if (latest) return reconcileTurnControl(latest);
          if (attempt === 0) continue;
          throw new Error("The Host connection changed. Try again.");
        }
        if (!res.ok) throw res.error;
        if (res.task) return acceptFetched(res.task, readSeq, res.hostGen).task;
        // Confirmed current-Host null; remember which Host generation confirmed absence.
        checkedHostGen = res.hostGen;
        return null;
      }
      throw new Error("The Host connection changed. Try again.");
    };
    const found = await checkExisting();
    if (found) return found;
    let draft = creating.get(key);
    if (!draft) {
      draft = (async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (sessionId && checkedHostGen !== undefined && checkedHostGen !== currentHostGeneration()) {
            const rechecked = await checkExisting();
            if (rechecked) return rechecked;
          }
          const readSeq = ++nextReadSeq;
          const startHostReset = globalHostResetCounter;
          const req = request<AgentTask>(
            "POST",
            "/v1/sessions",
            { ...(sessionId ? { id: sessionId } : {}), ...(modelId && { modelId }), title, folderId, documentType, titleMode: autoTitle ? "auto" : "fixed" },
            sessionId && checkedHostGen !== undefined ? { expectedHostGen: checkedHostGen } : undefined,
          );
          let created: AgentTask;
          try {
            created = await hostResult(req);
          } catch (error) {
            if (error instanceof HostGenerationMismatchError) {
              const rechecked = await checkExisting();
              if (rechecked) return rechecked;
              if (attempt === 0) continue;
              throw new Error("The Host connection changed. Try again.");
            }
            const hostGen = hostRequestGeneration(req);
            if ((sessionId && isRetiredHostRead(sessionId, startHostReset, hostGen))
                || (hostGen !== undefined && hostGen !== currentHostGeneration())
                || (hostGen === undefined && lastGlobalHostChangeAt > startHostReset)) {
              const latest = sessionId ? currentBaseline(sessionId)?.raw : undefined;
              if (latest) return reconcileTurnControl(latest);
              if (attempt === 0) {
                if (sessionId) {
                  const rechecked = await checkExisting();
                  if (rechecked) return rechecked;
                }
                continue;
              }
              throw new Error("The Host connection changed. Try again.");
            }
            throw error;
          }
          const hostGen = hostRequestGeneration(req);
          const id = created.conversationId ?? created.id;
          sessionPath(id);
          if (created.folderId !== folderId) throw new Error("Host created a session in another folder");
          if (isRetiredHostRead(id, startHostReset, hostGen)) {
            const latest = currentBaseline(id)?.raw;
            if (latest) return reconcileTurnControl(latest);
            if (attempt === 0) {
              if (sessionId) {
                const rechecked = await checkExisting();
                if (rechecked) return rechecked;
              }
              continue;
            }
            throw new Error("The Host connection changed. Try again.");
          }
          return acceptFetched(created, readSeq, hostGen).task;
        }
        throw new Error("The Host connection changed. Try again.");
      })();
      creating.set(key, draft);
      const clear = () => creating.delete(key);
      void draft.then(clear, clear);
    }
    return draft;
  }

  async function post(id: string, route: string, input: Record<string, unknown>, isVisible: () => boolean) {
    const assertVisible = () => {
      if (!isVisible()) throw new Error("The document or conversation changed. Reopen it and try again.");
    };
    const messageId = typeof input.messageId === "string" && input.messageId ? input.messageId : crypto.randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await waitForSession(id);
      } catch (error) {
        assertVisible();
        throw error;
      }
      assertVisible();
      const active = activeSessions.get(id);
      if (!active || active.stream.readyState !== WebSocket.OPEN || active.hostGen !== currentHostGeneration()) {
        if (attempt === 0) continue;
        throw new Error("The document's Host session disconnected.");
      }
      const expectedHostGen = active.hostGen;
      const startHostReset = globalHostResetCounter;
      try {
        const req = request<{ kind: string }>("POST", `${sessionPath(id)}/${route}`, {
          messageId, ...input,
        }, { expectedHostGen });
        const result = await hostResult(req);
        if (isRetiredHostRead(id, startHostReset, hostRequestGeneration(req))) {
          throw new Error("The Host connection changed while sending. Inspect the conversation before trying again.");
        }
        void refresh(id);
        if (result.kind !== "accepted") throw new Error("The Host needs a valid answer to the pending question.");
        return;
      } catch (error) {
        if (error instanceof HostGenerationMismatchError && attempt === 0) {
          assertVisible();
          continue;
        }
        throw error;
      }
    }
    throw new Error("The Host connection changed. Try again.");
  }

  async function send(id: string, fileId: string | undefined, turn: Turn, isVisible: () => boolean) {
    const mentions = [...new Set([...(fileId ? [fileId] : []), ...turn.mentions.filter(item => item.kind === "file").map(item => item.id)])];
    await post(id, "turns", {
      text: turn.text, mentions, ...inputFields(turn),
      ...(turn.attachments.length ? { attachments: turn.attachments.map(({ id, name }) => ({ fileId: id, name })) } : {}),
      ...(turn.reference ? { reference: turn.reference } : {}),
    }, isVisible);
  }

  function inputFields(turn: SubmissionIdentity) {
    return {
      ...(turn.contextFiles && { contextFiles: turn.contextFiles }),
      ...(turn.modelId && { modelId: turn.modelId }),
      ...(turn.messageId && { messageId: turn.messageId }),
      ...(turn.skillNames?.length && { skillNames: turn.skillNames }),
      ...(turn.mcpServerIds?.length && { mcpServerIds: turn.mcpServerIds }),
      ...(turn.inputIntent === "queue" && { intent: turn.inputIntent }),
      ...(turn.approvalMode && { approvalMode: turn.approvalMode }),
    };
  }

  async function answer(task: AgentTask, input: Answer & { messageId?: string }, isVisible: () => boolean) {
    const id = task.conversationId ?? task.id;
    const gate = task.question?.id;
    if (!gate || gate === "." || gate === ".." || /[/\\\x00-\x1f\x7f]/.test(gate)) throw new Error("No valid Host question is pending.");
    await post(id, `gates/${encodeURIComponent(gate)}/resolve`, {
      ...input,
      ...(input.outline && { outline: input.outline.map(({ slide, title }) => ({ slide, title })) }),
    }, isVisible);
  }

  async function importWorkbookImage(path: string, folderId: string) {
    const file = await hostResult(request<FileMeta>("POST", "/v1/files", { path, folderId }));
    if (file.type !== "image" || file.folderId !== folderId || !isWorkbookImageName(file.name)) {
      throw new Error("Choose a PNG, JPEG or GIF from this workbook's project.");
    }
    return file;
  }

  async function importAttachment(path: string, folderId: string) {
    const file = await hostResult(request<FileMeta>("POST", "/v1/files", { path, folderId }));
    if (file.folderId !== folderId) throw new Error("The attachment belongs to another project.");
    return file;
  }

  async function cancel(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    const result = await hostResult(request<{ kind: string }>("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/cancel`));
    if (result.kind === "edit-dispatched") {
      throw new Error("The edit was already sent to the editor. Wait for its result and inspect the document before trying again.");
    }
    if (result.kind !== "stopped") throw new Error("The Host did not confirm the turn stopped.");
    void refresh(id);
  }

  async function control(task: AgentTask, action: "pause" | "resume") {
    const id = task.conversationId ?? task.id;
    await hostResult(request("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/${action}`));
    void refresh(id);
  }

  async function intervene(task: AgentTask, text: string, messageId: string | undefined, isVisible: () => boolean) {
    const id = task.conversationId ?? task.id;
    await post(id, `turns/${routeId(task.id)}/intervene`, { text, ...(messageId && { messageId }) }, isVisible);
  }

  async function reviewParagraph(task: AgentTask, action: "edit" | "keep" | "accept" | "hold" | "release", body: { id: string; revision: number; text?: string; token?: string }) {
    const id = task.conversationId ?? task.id;
    await hostResult(request("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/draft/${action}`, body));
    if (action !== "hold" && action !== "release") await refresh(id);
  }

  async function exportWordDraft(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    return hostResult(request<{ id: string; name: string }>("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/draft/export`));
  }

  function documentReviewPath(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    return `${sessionPath(id)}/turns/${routeId(task.id)}/review`;
  }

  function documentReview(task: AgentTask) {
    return hostResult(request<DocumentReview | null>("GET", documentReviewPath(task)));
  }

  function decideDocumentReview(task: AgentTask, item: string, decision: DocumentReviewDecision) {
    return hostResult(request<DocumentReview>("POST", `${documentReviewPath(task)}/${routeId(item)}`, decision));
  }

  async function reviewEdit(id: string, action: "apply" | "undo" | "reject") {
    const sessionId = reviewedEdits.get(id);
    if (!sessionId) {
      if (action === "apply") return legacy.applySuggestion(id);
      if (action === "undo") return legacy.undoSuggestion(id);
      if (!legacy.rejectSuggestion) throw new Error("Review is unavailable.");
      return legacy.rejectSuggestion(id);
    }
    await hostResult(request("POST", `${sessionPath(sessionId)}/edits/${routeId(id)}/${action}`));
    void refresh(sessionId);
  }

  async function readFolderCurrent(
    folder: string,
    expectedFolderEpoch: number,
    markDelivered: boolean,
    pinnedHostGen?: number,
    parentSignal?: AbortSignal,
    perRequestDeadlineMs?: number,
  ): Promise<{ stale: boolean; task: AgentTask | null }> {
    const isPinnedRetired = () => pinnedHostGen !== undefined && currentHostGeneration() !== pinnedHostGen;
    const runGet = async <T>(path: string): Promise<
      | { ok: true; value: T; hostGen: number | undefined }
      | { ok: false; error: unknown; hostGen: number | undefined }
    > => {
      if (perRequestDeadlineMs === undefined) {
        const opts = (pinnedHostGen !== undefined || parentSignal)
          ? { ...(pinnedHostGen !== undefined ? { expectedHostGen: pinnedHostGen } : {}), ...(parentSignal ? { signal: parentSignal } : {}) }
          : undefined;
        const req = request<T>("GET", path, undefined, opts);
        try {
          const value = await hostResult(req);
          return { ok: true, value, hostGen: hostRequestGeneration(req) };
        } catch (error) {
          return { ok: false, error, hostGen: hostRequestGeneration(req) };
        }
      }
      if (parentSignal?.aborted) {
        return { ok: false, error: new DOMException("The operation was aborted.", "AbortError"), hostGen: pinnedHostGen };
      }
      const child = new AbortController();
      const opts = { ...(pinnedHostGen !== undefined ? { expectedHostGen: pinnedHostGen } : {}), signal: child.signal };
      const req = request<T>("GET", path, undefined, opts);
      const resultPromise = hostResult(req);
      void resultPromise.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onParentAbort: (() => void) | undefined;
      try {
        const value = await new Promise<T>((resolve, reject) => {
          let settled = false;
          const fail = (err: unknown) => {
            if (settled) return;
            settled = true;
            reject(err);
          };
          onParentAbort = () => {
            child.abort();
            fail(new DOMException("The operation was aborted.", "AbortError"));
          };
          parentSignal?.addEventListener("abort", onParentAbort, { once: true });
          timer = setTimeout(() => {
            child.abort();
            fail(new RequestTimeoutError("Folder reload request timed out"));
          }, perRequestDeadlineMs);
          resultPromise.then(
            val => {
              if (!settled) {
                settled = true;
                resolve(val);
              }
            },
            err => fail(err),
          );
        });
        return { ok: true, value, hostGen: hostRequestGeneration(req) };
      } catch (error) {
        return { ok: false, error, hostGen: hostRequestGeneration(req) };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onParentAbort) parentSignal?.removeEventListener("abort", onParentAbort);
      }
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired()) return { stale: true, task: null };
      const readSeq = ++nextReadSeq;
      const startHostReset = globalHostResetCounter;
      const listRes = await runGet<AgentTaskSummary[]>(`/v1/sessions?${new URLSearchParams({ folderId: folder, limit: "1" })}`);
      if (!listRes.ok) {
        if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired() || (pinnedHostGen !== undefined && listRes.error instanceof HostGenerationMismatchError)) {
          return { stale: true, task: null };
        }
        const listRetired = (listRes.hostGen !== undefined && listRes.hostGen !== currentHostGeneration())
          || (listRes.hostGen === undefined && lastGlobalHostChangeAt > startHostReset);
        if (listRetired) continue;
        throw listRes.error;
      }
      const list = listRes.value;
      const listHostGen = listRes.hostGen;
      if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired()) return { stale: true, task: null };
      const listRetired = (listHostGen !== undefined && listHostGen !== currentHostGeneration())
        || (listHostGen === undefined && lastGlobalHostChangeAt > startHostReset);
      if (listRetired) continue;
      const [latest] = list;
      const listEffectiveHostGen = listHostGen ?? currentHostGeneration();
      const prevConfirmedAtList = confirmedFolderCurrent.get(folder);
      if (prevConfirmedAtList && prevConfirmedAtList.hostGen === listEffectiveHostGen && readSeq < prevConfirmedAtList.readSeq) {
        return { stale: true, task: null };
      }
      if (!latest) {
        if (folderEpochOf(folder) === expectedFolderEpoch && !isPinnedRetired()) confirmedFolderCurrent.delete(folder);
        return { stale: false, task: null };
      }
      const id = latest.conversationId ?? latest.id;
      if (latest.folderId === folder) recordKnownFolder(id, folder);
      if ((sessionHostResetAt.get(id) ?? 0) > startHostReset) continue;
      const projRes = await runGet<AgentTask | null>(`${sessionPath(id)}/projection`);
      if (!projRes.ok) {
        if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired() || (pinnedHostGen !== undefined && projRes.error instanceof HostGenerationMismatchError)) {
          return { stale: true, task: null };
        }
        const projRetired = isRetiredHostRead(id, startHostReset, projRes.hostGen)
          || (listHostGen !== undefined && projRes.hostGen !== undefined && listHostGen !== projRes.hostGen);
        if (projRetired) continue;
        throw projRes.error;
      }
      const fetched = projRes.value;
      const projHostGen = projRes.hostGen;
      if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired()) return { stale: true, task: null };
      const projRetired = isRetiredHostRead(id, startHostReset, projHostGen)
        || (listHostGen !== undefined && projHostGen !== undefined && listHostGen !== projHostGen);
      if (projRetired) continue;
      if (fetched && (fetched.folderId !== folder || (fetched.conversationId ?? fetched.id) !== id)) {
        throw new Error("Host returned a task from another conversation");
      }
      const effectiveHostGen = projHostGen ?? currentHostGeneration();
      const prevConfirmed = confirmedFolderCurrent.get(folder);
      if (prevConfirmed && prevConfirmed.hostGen === effectiveHostGen && readSeq < prevConfirmed.readSeq) {
        return { stale: true, task: null };
      }
      if (!fetched) {
        if (folderEpochOf(folder) === expectedFolderEpoch && !isPinnedRetired()) confirmedFolderCurrent.delete(folder);
        return { stale: false, task: null };
      }
      const { task, accepted } = acceptFetched(fetched, readSeq, projHostGen);
      if (folderEpochOf(folder) !== expectedFolderEpoch || isPinnedRetired()) return { stale: true, task: null };
      const prevAfterAccept = confirmedFolderCurrent.get(folder);
      if (prevAfterAccept && prevAfterAccept.hostGen === effectiveHostGen && readSeq < prevAfterAccept.readSeq) {
        return { stale: true, task: null };
      }
      confirmedFolderCurrent.set(folder, { id, hostGen: effectiveHostGen, readSeq, epoch: expectedFolderEpoch });
      if (markDelivered) {
        const pendingReload = pendingFolderReloads.get(folder);
        if (
          pendingReload
          && pendingReload.hostGen === effectiveHostGen
          && pendingReload.epoch === expectedFolderEpoch
          && projectionListeners.size
        ) {
          pendingFolderReloads.delete(folder);
          emitFromRefresh(id, task);
        }
        if (isSubscribed(id)) {
          if (accepted && projectionListeners.size) emitFromRefresh(id, task);
          return { stale: false, task: directViewFor(id, task) };
        }
      }
      return { stale: false, task };
    }
    return { stale: true, task: null };
  }

  const agent: AgentPort = {
    ...legacy, ...reader,
    async revokeApprovalGrant(id, grantKey) {
      await hostResult(request("POST", `${sessionPath(id)}/approval-grants/revoke`,
        grantKey === undefined ? {} : { grantKey }));
      await refresh(id);
    },
    applySuggestion: id => reviewEdit(id, "apply"),
    undoSuggestion: id => reviewEdit(id, "undo"),
    rejectSuggestion: id => reviewEdit(id, "reject"),
    async suggestionChanges(id) {
      const sessionId = reviewedEdits.get(id);
      if (!sessionId) {
        if (!legacy.suggestionChanges) throw new Error("Review is unavailable.");
        return legacy.suggestionChanges(id);
      }
      return hostResult(request<Array<{ part: string; before: string; after: string }>>(
        "GET", `${sessionPath(sessionId)}/edits/${routeId(id)}`,
      ));
    },
    async openConversation(folder, id) {
      const priorFolder = activeCurrentFolder;
      const priorFolderEpoch = priorFolder ? folderEpochOf(priorFolder) : 0;
      const retirePriorFolder = () => {
        if (
          priorFolder
          && priorFolder !== folder
          && activeCurrentFolder === priorFolder
          && folderEpochOf(priorFolder) === priorFolderEpoch
          && !mountedFolderScopes.has(priorFolder)
        ) {
          leaveCurrentFolder(priorFolder);
        }
      };
      recordKnownFolder(id, folder);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const readSeq = ++nextReadSeq;
        const startHostReset = globalHostResetCounter;
        const res = await fetchProjectionSettled(folder, id);
        if (isRetiredHostRead(id, startHostReset, res.hostGen)) {
          const latest = currentBaseline(id)?.raw;
          if (latest) {
            retirePriorFolder();
            return directViewFor(id, reconcileTurnControl(latest));
          }
          continue;
        }
        if (!res.ok) throw res.error;
        if (!res.task) {
          if (!folders.has(id)) knownFolders.delete(id);
          return null;
        }
        const { task, accepted } = acceptFetched(res.task, readSeq, res.hostGen);
        retirePriorFolder();
        if (isSubscribed(id)) {
          // Broadcast the newly accepted baseline to subscribers on the active subscription
          // immediately without waiting for any stalled older refresh GET.
          if (accepted && projectionListeners.size) emitFromRefresh(id, task);
          if (accepted && needsProjectionCatchup(id)) void refresh(id);
          return directViewFor(id, task);
        }
        return task;
      }
      const latest = currentBaseline(id)?.raw;
      if (latest) {
        retirePriorFolder();
        return directViewFor(id, reconcileTurnControl(latest));
      }
      throw new Error("The Host connection changed. Try again.");
    },
    async current(folder) {
      if (activeCurrentFolder && activeCurrentFolder !== folder) {
        leaveCurrentFolder(activeCurrentFolder);
      }
      activeCurrentFolder = folder;
      const startHostGen = currentHostGeneration();
      const existingPending = pendingFolderReloads.get(folder);
      const preserveClearOnExhaust = Boolean(
        existingPending
        && existingPending.hostGen === startHostGen
        && existingPending.emitClearOnExhaust,
      );
      cancelFolderReloadTimer(folder);
      const previous = inflightFolderReads.get(folder);
      const opEpoch = bumpFolderEpoch(folder);
      if (existingPending && existingPending.hostGen === startHostGen) {
        pendingFolderReloads.set(folder, {
          hostGen: startHostGen,
          epoch: opEpoch,
          emitClearOnExhaust: preserveClearOnExhaust,
        });
      }
      const controller = new AbortController();
      let triggerSupersede!: (next: Promise<AgentTask | null> | null) => void;
      const superseded = new Promise<{ superseded: true; next: Promise<AgentTask | null> | null }>(resolve => {
        triggerSupersede = next => {
          controller.abort();
          resolve({ superseded: true, next });
        };
      });
      const run = (async (): Promise<AgentTask | null> => {
        // Bound each sequential GET (list + projection) with refreshDeadlineMs so a hung
        // reopen read aborts and falls back to bounded folder recovery instead of stalling forever.
        const readPromise = readFolderCurrent(folder, opEpoch, true, undefined, controller.signal, refreshDeadlineMs);
        // Prevent unhandledRejection if superseded while readPromise later rejects.
        void readPromise.catch(() => {});
        try {
          const outcome = await Promise.race([
            readPromise.then(res => ({ superseded: false as const, res })),
            superseded,
          ]);
          if (outcome.superseded) {
            return outcome.next ? await outcome.next : null;
          }
          const { res } = outcome;
          if (res.stale) {
            const winning = inflightFolderReads.get(folder);
            if (winning && winning.epoch > opEpoch) return await winning.promise;
            const confirmed = confirmedFolderCurrent.get(folder);
            if (confirmed && confirmed.hostGen === currentHostGeneration()) {
              const latest = currentBaseline(confirmed.id)?.raw;
              if (latest) return directViewFor(confirmed.id, latest);
            }
            if (pendingFolderReloads.get(folder)?.hostGen === currentHostGeneration() && folderEpochOf(folder) === opEpoch) {
              throw new Error("The Host connection changed. Try again.");
            }
            return null;
          }
          if (folderEpochOf(folder) === opEpoch) {
            cancelFolderReloadTimer(folder);
            const pendingAfter = pendingFolderReloads.get(folder);
            if (pendingAfter && pendingAfter.epoch === opEpoch) {
              pendingFolderReloads.delete(folder);
              if (!res.task && pendingAfter.emitClearOnExhaust && projectionListeners.size) {
                for (const listener of projectionListeners) {
                  listener({ kind: "cleared", folderId: folder });
                }
              }
            }
          }
          return res.task;
        } catch (error) {
          if (
            activeCurrentFolder === folder
            && folderEpochOf(folder) === opEpoch
            && projectionListeners.size
            && !folderReloadTimers.has(folder)
            && !activeFolderReloads.has(folder)
          ) {
            const hostGen = currentHostGeneration();
            const confirmed = confirmedFolderCurrent.get(folder);
            if (!confirmed || confirmed.hostGen !== hostGen || confirmed.epoch !== opEpoch) {
              const pendingForFolder = pendingFolderReloads.get(folder);
              const emitClear = Boolean(
                (pendingForFolder && pendingForFolder.hostGen === hostGen && pendingForFolder.epoch === opEpoch && pendingForFolder.emitClearOnExhaust)
                || (preserveClearOnExhaust && hostGen === startHostGen),
              );
              pendingFolderReloads.set(folder, { hostGen, epoch: opEpoch, emitClearOnExhaust: emitClear });
              const timer = setTimeout(() => {
                folderReloadTimers.delete(folder);
                void reloadFolderCurrentAfterHostChange(folder, hostGen, 1, emitClear, opEpoch);
              }, hostReloadDelaysMs[0]);
              folderReloadTimers.set(folder, timer);
            }
          }
          throw error;
        } finally {
          if (inflightFolderReads.get(folder)?.epoch === opEpoch) {
            inflightFolderReads.delete(folder);
          }
        }
      })();
      inflightFolderReads.set(folder, { epoch: opEpoch, promise: run, supersede: triggerSupersede });
      previous?.supersede(run);
      return run;
    },
    subscribe(listener) {
      projectionListeners.add(listener);
      listeners.add(onEvent);
      reasoningListeners.add(onReasoning);
      lifecycleListeners.add(onLifecycle);
      disconnectListeners.add(onDisconnect);
      hostResetListeners.add(onHostReset);
      scopeUnmountListeners.add(onScopeUnmount);
      folderScopeUnmountListeners.add(onFolderScopeUnmount);
      return () => {
        projectionListeners.delete(listener);
        if (!projectionListeners.size) {
          listeners.delete(onEvent);
          reasoningListeners.delete(onReasoning);
          lifecycleListeners.delete(onLifecycle);
          disconnectListeners.delete(onDisconnect);
          hostResetListeners.delete(onHostReset);
          scopeUnmountListeners.delete(onScopeUnmount);
          folderScopeUnmountListeners.delete(onFolderScopeUnmount);
          for (const id of [...baselines.keys(), ...delivered.keys(), ...reasoningTimers.keys(), ...completionRetryTimers.keys(), ...hostReloadTimers.keys(), ...activeHostReloads.keys(), ...patientHostReloads.keys(), ...pendingHostReloads.keys(), ...refreshSlowRequests.keys(), ...patientRefreshes.keys()]) {
            if (!activeStreamOf(id) && !mountedSubscriptions.has(id)) {
              turnControlStates.delete(id);
              sessionJournalSeqs.delete(id);
              streamHighSeqs.delete(id);
            }
            evictSessionCache(id);
          }
          for (const folder of new Set([...folderReloadTimers.keys(), ...activeFolderReloads.keys(), ...patientFolderReloads.keys()])) {
            cancelFolderReloadTimer(folder);
          }
          knownFolders.clear();
          confirmedFolderCurrent.clear();
          pendingFolderReloads.clear();
          folderEpochs.clear();
          activeCurrentFolder = undefined;
        }
      };
    },
    async startConversation(folderId) {
      cancelFolderReloadTimer(folderId);
      bumpFolderEpoch(folderId);
      confirmedFolderCurrent.delete(folderId);
      const inflight = inflightFolderReads.get(folderId);
      inflightFolderReads.delete(folderId);
      inflight?.supersede(null);
      pendingFolderReloads.delete(folderId);
      if (activeCurrentFolder === folderId) activeCurrentFolder = undefined;
      for (const listener of projectionListeners) listener({ kind: "cleared", folderId });
    },
    async moveConversation(conversationId, folderId) {
      const previousFolder = folders.get(conversationId) ?? knownFolders.get(conversationId) ?? baselines.get(conversationId)?.raw.folderId;
      const moved = await hostResult(request<AgentTask>("POST", `${sessionPath(conversationId)}/move`, { folderId }));
      folders.set(conversationId, folderId);
      recordKnownFolder(conversationId, folderId);
      evictSessionCache(conversationId);
      for (const folder of new Set([previousFolder, folderId].filter((value): value is string => Boolean(value)))) {
        cancelFolderReloadTimer(folder);
        bumpFolderEpoch(folder);
        confirmedFolderCurrent.delete(folder);
        const inflight = inflightFolderReads.get(folder);
        inflightFolderReads.delete(folder);
        inflight?.supersede(null);
        pendingFolderReloads.delete(folder);
        if (activeCurrentFolder === folder) activeCurrentFolder = undefined;
      }
      if (moved) {
        emitFromRefresh(conversationId, formatHostTaskErrors(moved));
      }
    },
  };
  async function queue(task: AgentTask, messageId?: string) {
    const id = task.conversationId ?? task.id;
    const base = `${sessionPath(id)}/queue`;
    if (messageId) await hostResult(request("DELETE", `${base}/messages/${routeId(messageId)}`));
    else await hostResult(request("POST", `${base}/continue`));
    await refresh(id);
  }
  async function changeQueued(task: AgentTask, messageId: string,
    command: { text: string; operationId: string } | { beforeId: string | null; operationId: string } | { send: true; turnId?: string }) {
    const id = task.conversationId ?? task.id;
    const base = `${sessionPath(id)}/queue/messages/${routeId(messageId)}`;
    if ("send" in command) await hostResult(request("POST", `${base}/send`, { turnId: command.turnId }));
    else await hostResult(request("PATCH", base, command));
    await refresh(id);
  }
  const generate = (id: string, text: string, generation: OfficeGeneration, isVisible: () => boolean, identity: SubmissionIdentity = {}) =>
    post(id, "turns", { text, generation, ...inputFields(identity) }, isVisible);
  return { agent, prepare, send, generate, answer, cancel, control, intervene, reviewParagraph, exportWordDraft, documentReview, decideDocumentReview, queue, changeQueued, importAttachment, importWorkbookImage,
    owns: (task: AgentTask) => folders.get(task.conversationId ?? task.id) === task.folderId };
}

const nativeSessions = new WeakMap<AgentPort, ReturnType<typeof createHostSessions>>();

export function withHostSessions(request: HostRequest, legacy: AgentPort): AgentPort {
  const sessions = createHostSessions(request, legacy);
  nativeSessions.set(sessions.agent, sessions);
  return sessions.agent;
}

export function hostEditorSessions(agent: AgentPort) {
  return nativeSessions.get(agent);
}
