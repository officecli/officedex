import type { SessionAttachment, SessionEvent, SessionInput } from "../../contracts/src/session-events";
import { deriveModelMessages, type ModelMessage } from "./projection.ts";

type CompactionInput = Extract<SessionInput, { type: "compaction.applied" }>;
type EstimateTokens = (message: ModelMessage) => number;

export interface CompactionOptions {
  /** Input budget after the caller reserves space for output and tool definitions. */
  tokenBudget: number;
  keepRecentTurns?: number;
  summaryTokenBudget?: number;
  protectActiveTurn?: boolean;
  estimateTokens?: EstimateTokens;
}

export interface CompactionResult {
  messages: ModelMessage[];
  beforeTokens: number;
  afterTokens: number;
  overBudget: boolean;
  offloadedImages: number;
  prunedToolResults: number;
  /** Append against the revision used to compute this result before using its messages. */
  event?: CompactionInput;
}

type Context = Pick<CompactionResult, "messages" | "offloadedImages" | "prunedToolResults" | "beforeTokens"> & { tokens: number };
const encoder = new TextEncoder();
const toolExcerptLength = 192;

function isImage(attachment: SessionAttachment) {
  return attachment.mimeType
    ? /^image\//i.test(attachment.mimeType)
    : /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i.test(attachment.name);
}

/** Approximate input cost. A provider can supply its own per-message estimator. */
export function estimateMessageTokens(message: ModelMessage): number {
  const images = message.role === "user" ? message.attachments?.filter(isImage).length ?? 0 : 0;
  return 4 + Math.ceil(encoder.encode(JSON.stringify(message)).length / 4) + images * 1024;
}

function excerpt(text: string, limit: number) {
  const end = text.length <= limit;
  const head = (end ? text : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")).trim();
  return head + (end ? "" : "...");
}

function fit(
  messages: ModelMessage[], tokenBudget: number, estimate: EstimateTokens,
  protectedAttachments: ReadonlySet<SessionAttachment[]>,
  protectActiveTurn = false,
): Context {
  const costs = messages.map(estimate);
  const beforeTokens = costs.reduce((sum, cost) => sum + cost, 0);
  let tokens = beforeTokens;
  let offloadedImages = 0;
  let prunedToolResults = 0;
  if (tokens <= tokenBudget) return { messages, beforeTokens, tokens, offloadedImages, prunedToolResults };

  messages = messages.slice();
  let latestUser = messages.length - 1;
  while (latestUser >= 0 && messages[latestUser].role !== "user") latestUser--;
  function replace(index: number, message: ModelMessage) {
    const cost = estimate(message);
    if (cost >= costs[index]) return false;
    tokens -= costs[index] - cost;
    messages[index] = message;
    return true;
  }
  for (let i = 0; i < latestUser && tokens > tokenBudget; i++) {
    const message = messages[i];
    if (message.role !== "user" || !message.attachments?.some(isImage) || protectedAttachments.has(message.attachments)) continue;
    const images = message.attachments.filter(isImage);
    const attachments = message.attachments.filter(attachment => !isImage(attachment));
    const references = images.map(({ fileId, name }) =>
      `[Earlier image available in session files: ${JSON.stringify({ fileId, name })}]`);
    const { attachments: _, ...textMessage } = message;
    if (replace(i, {
      ...textMessage, content: [message.content, ...references].join("\n"),
      ...(attachments.length ? { attachments } : {}),
    })) offloadedImages += images.length;
  }
  const pruneToolAt = (i: number) => {
    const message = messages[i];
    if (message.role !== "tool" || message.content.length <= toolExcerptLength) return;
    if (replace(i, { ...message,
      content: `${excerpt(message.content, toolExcerptLength)}\n[Tool output shortened. Full result recorded in the session.]`,
    })) prunedToolResults++;
  };
  if (protectActiveTurn && latestUser >= 0) {
    for (let i = 0; i < latestUser && tokens > tokenBudget; i++) pruneToolAt(i);
    for (let i = latestUser + 1; i < messages.length && tokens > tokenBudget; i++) pruneToolAt(i);
  } else {
    for (let i = 0; i < messages.length && tokens > tokenBudget; i++) pruneToolAt(i);
  }
  return { messages, beforeTokens, tokens, offloadedImages, prunedToolResults };
}

function activeAttachments(events: readonly SessionEvent[]): Set<SessionAttachment[]> {
  const active = new Map<string, string>();
  for (const event of events) {
    if (event.type === "turn.start") active.set(event.payload.turnId, event.payload.messageId);
    if (event.type === "turn.end") active.delete(event.payload.turnId);
  }
  const activeInputs = new Set(active.values());
  const attachments = new Set<SessionAttachment[]>();
  for (const event of events) {
    if (event.type === "user.message" && event.payload.attachments && activeInputs.has(event.payload.messageId)) {
      attachments.add(event.payload.attachments);
    }
  }
  return attachments;
}

function settledBoundary(events: readonly SessionEvent[], previous: number, keepRecentTurns: number): number {
  const starts = events.filter(event => event.type === "turn.start");
  const protectedStart = keepRecentTurns
    ? starts.at(-Math.min(keepRecentTurns, starts.length))?.seq ?? Infinity
    : Infinity;
  const lastTurnEvent = new Map<string, number>();
  for (const { seq, payload } of events) {
    if ("turnId" in payload) lastTurnEvent.set(payload.turnId, seq);
  }
  const active = new Set<string>();
  let latestRelatedSeq = 0;
  let boundary = previous;
  for (const event of events) {
    if (event.seq >= protectedStart) break;
    // A late result can still complete a projected tool exchange after turn.end.
    if ("turnId" in event.payload) {
      latestRelatedSeq = Math.max(latestRelatedSeq, lastTurnEvent.get(event.payload.turnId)!);
    }
    if (event.type === "turn.start") active.add(event.payload.turnId);
    if (event.type === "turn.end" && active.delete(event.payload.turnId) &&
        active.size === 0 && latestRelatedSeq <= event.seq) {
      boundary = Math.max(boundary, event.seq);
    }
  }
  return boundary;
}

function summarize(
  messages: ModelMessage[], priorSummary: string | undefined, budget: number, estimate: EstimateTokens,
): string | undefined {
  // Persisted summaries may contain facts that do not appear verbatim in the
  // journal. Keep them intact and spend the remaining budget on new excerpts.
  const header = priorSummary
    ? `${priorSummary}\nLater conversation (excerpts):`
    : "Earlier conversation (excerpts):";
  if (estimate({ role: "assistant", content: header }) > budget) return undefined;
  const firstUser = messages.findIndex(message => message.role === "user");
  const recentUsers: number[] = [];
  const recentReplies: number[] = [];
  for (let i = messages.length - 1; i >= 0 && (recentUsers.length < 4 || recentReplies.length < 4); i--) {
    const message = messages[i];
    if (i !== firstUser && message.role === "user" && recentUsers.length < 4) recentUsers.push(i);
    if (message.role === "assistant" && recentReplies.length < 4) recentReplies.push(i);
  }
  const priority = [firstUser, recentUsers.shift() ?? -1, ...[...recentUsers, ...recentReplies].sort((a, b) => b - a)];
  const picked: { index: number; line: string }[] = [];
  let summary: string | undefined;
  for (const index of priority) {
    const message = messages[index];
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    const details = [excerpt(message.content, 240).replace(/\s+/g, " ")];
    if (message.role === "assistant" && message.calls?.length) {
      details.push(`Tools: ${message.calls.map(call => call.name).join(", ")}`);
    }
    if (message.role === "user" && message.attachments?.length) {
      details.push(`Files: ${message.attachments.map(({ fileId, name }) => JSON.stringify({ fileId, name })).join(", ")}`);
    }
    const text = details.filter(Boolean).join(" ");
    if (!text) continue;
    for (const limit of [240, 120, 60, 24]) {
      const entry = { index, line: `${message.role}: ${excerpt(text, limit)}` };
      const ordered = [...picked, entry].sort((a, b) => a.index - b.index);
      const content = [header, ...ordered.map(({ line }) => line)].join("\n");
      if (estimate({ role: "assistant", content }) > budget) continue;
      picked.push(entry);
      summary = content;
      break;
    }
  }
  return summary;
}

/** Plan a compaction from a persisted log snapshot without writing to it. */
export function compactSession(events: readonly SessionEvent[], options: CompactionOptions): CompactionResult {
  const {
    tokenBudget,
    keepRecentTurns = 2,
    summaryTokenBudget = tokenBudget >= 8192 ? Math.min(2048, Math.max(512, Math.floor(tokenBudget * 0.08))) : 512,
    protectActiveTurn = false,
    estimateTokens = estimateMessageTokens,
  } = options;
  if (![tokenBudget, summaryTokenBudget, keepRecentTurns].every(Number.isSafeInteger) ||
      tokenBudget <= 0 || summaryTokenBudget <= 0 || keepRecentTurns < 0) {
    throw new RangeError("Invalid compaction budget or turn count");
  }
  const estimate: EstimateTokens = message => {
    const cost = estimateTokens(message);
    if (!Number.isFinite(cost) || cost < 0) throw new RangeError("Invalid message token estimate");
    return cost;
  };
  const messages = deriveModelMessages(events);
  const protectedAttachments = activeAttachments(events);
  const fitted = fit(messages, tokenBudget, estimate, protectedAttachments, protectActiveTurn);
  const result = ({ tokens, ...context }: Context, event?: CompactionInput): CompactionResult => ({
    ...context, beforeTokens: fitted.beforeTokens, afterTokens: tokens, overBudget: tokens > tokenBudget,
    ...(event ? { event } : {}),
  });
  if (fitted.tokens <= tokenBudget) return result(fitted);

  let previous: Extract<SessionEvent, { type: "compaction.applied" }> | undefined;
  for (const event of events) {
    if (event.type === "compaction.applied" && (!previous || event.payload.throughSeq >= previous.payload.throughSeq)) {
      previous = event;
    }
  }
  const previousThrough = previous?.payload.throughSeq ?? 0;
  const throughSeq = settledBoundary(events, previousThrough, keepRecentTurns);
  if (throughSeq <= previousThrough) return result(fitted);

  const prefix = events.filter(event => event.seq <= throughSeq && event.type !== "compaction.applied");
  let history = deriveModelMessages(previous ? [...prefix, previous] : prefix);
  if (previous) {
    const carriedSystems = prefix.filter(event => event.type === "system.message" && event.seq <= previousThrough).length;
    history = history.slice(carriedSystems + 1);
  }
  const priorSummary = previous?.payload.summary;
  const event: CompactionInput = { type: "compaction.applied", payload: { throughSeq, summary: "" } };
  const last = events.at(-1)!;
  function preview(summary: string) {
    event.payload.summary = summary;
    return fit(deriveModelMessages([...events, {
      ...event, sessionId: last.sessionId, schemaVersion: 1, seq: last.seq + 1, at: last.at,
    }]), tokenBudget, estimate, protectedAttachments, protectActiveTurn);
  }
  const summary = summarize(history, priorSummary, Math.min(summaryTokenBudget, tokenBudget), estimate);
  if (!summary) return result(fitted);
  let compacted = preview(summary);
  if (compacted.tokens > tokenBudget) {
    const remaining = estimate({ role: "assistant", content: summary }) - (compacted.tokens - tokenBudget);
    const shorter = summarize(history, priorSummary, remaining, estimate);
    if (shorter) compacted = preview(shorter);
  }
  return compacted.tokens < fitted.tokens ? result(compacted, event) : result(fitted);
}
