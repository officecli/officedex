import type { LiveFrameEnvelope, LivePreviewCursor, PreviewReplayReceipt, PreviewSuite } from "@officedex/contracts/stream-protocol";

export type PreviewIssue = { taskId: string; key: string; kind: "oversize" | "gap" | "cache" };

export function createLivePreviewReplay({
  request,
  onIssue,
}: {
  request: (cursor: LivePreviewCursor) => boolean;
  onIssue: (issue: PreviewIssue) => void;
}) {
  const pending = new Map<number, { deliver: () => void; bytes: number }>();
  let pendingBytes = 0;
  const retiredAttempts = new Set<string>();
  let cursor: LivePreviewCursor | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tries = 0;

  function cancelTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function initialize(taskId: string, attemptId: string, suite: PreviewSuite) {
    if (retiredAttempts.has(attemptId)) return false;
    if (cursor?.taskId === taskId && cursor.attemptId === attemptId) return cursor.suite === suite;
    if (cursor) {
      retiredAttempts.add(cursor.attemptId);
      if (retiredAttempts.size > 16) retiredAttempts.delete(retiredAttempts.values().next().value!);
    }
    pending.clear();
    pendingBytes = 0;
    cancelTimer();
    tries = 0;
    cursor = { taskId, attemptId, suite, lastSeq: 0 };
    return true;
  }

  function applyThrough(lastSeq: number) {
    if (!cursor || lastSeq <= cursor.lastSeq) return;
    for (const seq of [...pending.keys()].sort((a, b) => a - b)) {
      if (seq > lastSeq) break;
      const { deliver, bytes } = pending.get(seq)!;
      pending.delete(seq);
      pendingBytes -= bytes;
      deliver();
    }
    cursor.lastSeq = lastSeq;
    tries = 0;
    cancelTimer();
  }

  function drain() {
    if (!cursor) return;
    let next = pending.get(cursor.lastSeq + 1);
    while (next) {
      pending.delete(++cursor.lastSeq);
      pendingBytes -= next.bytes;
      next.deliver();
      next = pending.get(cursor.lastSeq + 1);
      tries = 0;
    }
    if (!pending.size) cancelTimer();
  }

  function retry() {
    if (!cursor || !pending.size || timer !== undefined) return;
    if (tries >= 3) {
      onIssue({ taskId: cursor.taskId, key: `gap:${cursor.lastSeq + 1}`, kind: "gap" });
      applyThrough(Math.max(...pending.keys()));
      return;
    }
    if (!request({ ...cursor })) return;
    tries += 1;
    timer = setTimeout(() => {
      timer = undefined;
      retry();
    }, 1_000);
  }

  return {
    cursor: () => cursor ? { ...cursor } : undefined,
    accept(frame: LiveFrameEnvelope, suite: PreviewSuite, replayed: boolean, deliver: () => void, bytes = 0) {
      if (!initialize(frame.taskId, frame.attemptId, suite) || frame.seq <= cursor!.lastSeq) return;
      const previous = pending.get(frame.seq);
      if (!previous && pending.size >= 4096 || pending.size && pendingBytes + bytes - (previous?.bytes ?? 0) > 16 * 1024 * 1024) {
        onIssue({ taskId: frame.taskId, key: `gap:${cursor!.lastSeq + 1}`, kind: "gap" });
        applyThrough(Math.max(...pending.keys()));
        if (frame.seq <= cursor!.lastSeq) return;
      }
      pendingBytes += bytes - (pending.get(frame.seq)?.bytes ?? 0);
      pending.set(frame.seq, { deliver, bytes });
      if (!replayed) {
        drain();
        retry();
      }
    },
    receipt(message: PreviewReplayReceipt) {
      if (!initialize(message.taskId, message.attemptId, message.suite)) return;
      if (message.evictedFromCache) onIssue({ taskId: message.taskId, key: "cache", kind: "cache" });
      applyThrough(message.lastSeq);
      drain();
      retry();
    },
    disconnect: cancelTimer,
    reset() {
      cancelTimer();
      pending.clear();
      pendingBytes = 0;
      retiredAttempts.clear();
      cursor = undefined;
      tries = 0;
    },
  };
}
