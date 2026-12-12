import { liveContentFrameBytes, maxPresentationPreviewTaskBytes, parseLiveFrameEnvelope } from "../../../packages/contracts/src/stream-protocol.ts";

const maxAttempts = 32;
const maxGapFrames = 4096;
const sizeOf = frame => Buffer.byteLength(JSON.stringify(frame));
const identityKey = ({ sessionId, taskId, attemptId }) => JSON.stringify([sessionId, taskId, attemptId]);

export function createLivePreviewCache() {
  const attempts = new Map();

  function record(message) {
    const suite = message.type === "xlsx.region" ? "sheet" : message.type === "docx.doc_block" ? "doc" : message.suite;
    const envelope = parseLiveFrameEnvelope(message);
    if (!envelope || (suite !== "sheet" && suite !== "doc")) return;
    const key = identityKey(message);
    let attempt = attempts.get(key);
    if (!attempt) {
      attempt = { sessionId: message.sessionId, taskId: envelope.taskId, attemptId: envelope.attemptId,
        suite, lastSeq: 0, maxSeq: 0, ahead: new Set(), entries: new Map(), bytes: 0, resetSeq: 0, lostSeq: 0 };
    }
    if (attempt.suite !== suite || message.seq <= attempt.lastSeq || attempt.ahead.has(message.seq)) return;
    attempts.delete(key);
    attempts.set(key, attempt);
    if (attempts.size > maxAttempts) attempts.delete(attempts.keys().next().value);
    attempt.maxSeq = Math.max(attempt.maxSeq, message.seq);
    if (message.seq === attempt.lastSeq + 1) {
      attempt.lastSeq += 1;
      while (attempt.ahead.delete(attempt.lastSeq + 1)) attempt.lastSeq += 1;
    } else if (attempt.ahead.size < maxGapFrames) attempt.ahead.add(message.seq);

    let content = message.region ?? message.op;
    let ref = suite;
    if (content?.kind === "block") ref = content.blockId;
    else if (typeof content?.index === "number") ref = `${suite}:${content.index}:${content.start ?? 0}`;
    if (sizeOf(message) > liveContentFrameBytes || (!content && message.type !== "preview.warning")) {
      message = { type: "preview.warning", sessionId: message.sessionId, ...envelope, suite, kind: "oversize", ref };
      content = undefined;
    }
    if (message.seq < attempt.resetSeq) return;
    if (content?.kind === "reset") {
      attempt.resetSeq = message.seq;
      if (attempt.lostSeq < message.seq) attempt.lostSeq = 0;
      for (const [key, entry] of attempt.entries) {
        if (entry.frame.seq < message.seq) remove(key, entry);
      }
    }

    function remove(key, entry) {
      attempt.bytes -= entry.bytes;
      attempt.entries.delete(key);
    }
    if (content?.kind === "block" && (content.fragment === undefined || content.fragment === 0)) {
      const prefix = `block:${content.blockId}:`;
      for (const [key, value] of attempt.entries) {
        if (key.startsWith(prefix) && value.frame.seq < message.seq) remove(key, value);
      }
    }
    const entryKey = message.type === "preview.warning" ? `warning:${message.ref}` :
      suite === "sheet" ? `${content.kind}:${content.index ?? ""}:${content.kind === "rows" ? content.start : ""}` :
        content.kind === "block" ? `block:${content.blockId}:${content.fragment ?? ""}` : content.kind;
    const previous = attempt.entries.get(entryKey);
    if (!previous || previous.frame.seq < message.seq) {
      if (content?.kind === "workbook_meta" && previous) {
        const sheetNames = [...new Set([...previous.frame.region.sheetNames, ...content.sheetNames])];
        message = { ...message, region: { ...content, sheetNames } };
      }
      if (previous) remove(entryKey, previous);
      const bytes = sizeOf(message);
      attempt.entries.set(entryKey, { frame: message, bytes });
      attempt.bytes += bytes;
    }
    // Protect reconstruction data; discard the oldest rendered body content first.
    for (const protectedEntries of [false, true]) {
      for (const [key, entry] of attempt.entries) {
        if (attempt.bytes <= maxPresentationPreviewTaskBytes) break;
        const required = /^(reset|meta|workbook_meta|header):/.test(`${key}:`);
        if (!protectedEntries && required) continue;
        attempt.lostSeq = Math.max(attempt.lostSeq, entry.frame.seq);
        remove(key, entry);
      }
    }
    return message;
  }

  function latest(sessionId) {
    return [...attempts.values()].reverse().find(attempt => attempt.sessionId === sessionId);
  }

  function replay(identity, after) {
    const attempt = identity.taskId ? attempts.get(identityKey(identity)) : latest(identity.sessionId);
    if (!attempt) return [];
    const { lastSeq, maxSeq, lostSeq, sessionId, taskId, attemptId, suite } = attempt;
    const frames = [...attempt.entries.values()]
      .map(entry => entry.frame)
      .filter(frame => frame.seq > after && frame.seq <= lastSeq)
      .sort((a, b) => a.seq - b.seq)
      .map(frame => ({ ...frame, replayed: true }));
    return [...frames, { type: "preview.replayed", sessionId, taskId, attemptId, suite, lastSeq,
      complete: lastSeq === maxSeq, ...(lostSeq > after && { evictedFromCache: true }) }];
  }

  function forgetOtherTurns(sessionId, taskId) {
    for (const [key, attempt] of attempts) {
      if (attempt.sessionId === sessionId && attempt.taskId !== taskId) attempts.delete(key);
    }
  }

  return { record, replay, latest, forgetOtherTurns, clear: () => attempts.clear() };
}
