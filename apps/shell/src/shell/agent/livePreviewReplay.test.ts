import { afterEach, expect, it, vi } from "vitest";
import { createLivePreviewReplay } from "../../services/livePreviewReplay";

afterEach(() => vi.useRealTimers());

const identity = { taskId: "turn", attemptId: "attempt", liveProtocol: 2 } as const;

it("replays a single missing sequence before later content", () => {
  vi.useFakeTimers();
  const request = vi.fn(() => true);
  const events: number[] = [];
  const replay = createLivePreviewReplay({ request, onIssue: vi.fn() });
  const accept = (seq: number, replayed = false) => replay.accept({ ...identity, seq }, "sheet", replayed,
    () => events.push(seq));
  accept(1);
  accept(3);
  expect(events).toEqual([1]);
  expect(request).toHaveBeenCalledExactlyOnceWith({ taskId: "turn", attemptId: "attempt", suite: "sheet", lastSeq: 1 });
  accept(2, true);
  replay.receipt({ type: "preview.replayed", sessionId: "session", suite: "sheet", ...identity, lastSeq: 3, complete: true });
  expect(events).toEqual([1, 2, 3]);
  vi.advanceTimersByTime(4_000);
  expect(request).toHaveBeenCalledTimes(1);
});

it("limits an unrecoverable gap to three requests and still delivers later content", () => {
  vi.useFakeTimers();
  const request = vi.fn(() => true);
  const onIssue = vi.fn();
  const deliver = vi.fn();
  const replay = createLivePreviewReplay({ request, onIssue });
  replay.accept({ ...identity, seq: 5 }, "doc", false, deliver);
  vi.advanceTimersByTime(2999);
  expect(request).toHaveBeenCalledTimes(3);
  expect(deliver).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onIssue).toHaveBeenCalledExactlyOnceWith({ taskId: "turn", key: "gap:1", kind: "gap" });
  expect(deliver).toHaveBeenCalledOnce();
  expect(replay.cursor()?.lastSeq).toBe(5);
});

it("applies a compact reconnect snapshot without requesting its superseded frames", () => {
  const request = vi.fn(() => true);
  const replay = createLivePreviewReplay({ request, onIssue: vi.fn() });
  const seen = vi.fn();
  replay.accept({ ...identity, seq: 8 }, "doc", true, seen);
  expect(seen).not.toHaveBeenCalled();
  replay.receipt({ type: "preview.replayed", sessionId: "session", suite: "doc", ...identity, lastSeq: 8, complete: true });
  expect(seen).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});
