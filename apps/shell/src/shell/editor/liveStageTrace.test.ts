import { afterEach, expect, it, vi } from "vitest";
import { createLiveStageTrace } from "./liveStageTrace";

afterEach(() => {
  delete document.documentElement.dataset.liveStageTrace;
});

it("records the first occurrence of each marker in order, relative to the task's monotonic start", () => {
  let now = 12;
  const trace = createLiveStageTrace(document, { clock: { now: () => now, timeOrigin: 1_000 } });
  trace.start("turn-1");
  now = 15;
  trace.mark("turn-1", "prewarm.requested");
  now = 21;
  trace.start("turn-1");
  trace.mark("turn-1", "prewarm.requested");
  trace.mark("turn-1", "prewarm.ready");
  now = 26;
  trace.mark("turn-1", "first_real_content");
  trace.mark("turn-1", "skeleton.hidden");
  now = 32;
  trace.mark("turn-1", "first_native_frame");

  expect(JSON.parse(document.documentElement.dataset.liveStageTrace!)).toEqual([{
    taskId: "turn-1",
    startedAt: 1_012,
    marks: [
      { name: "task.start", ms: 0 },
      { name: "prewarm.requested", ms: 3 },
      { name: "prewarm.ready", ms: 9 },
      { name: "first_real_content", ms: 14 },
      { name: "skeleton.hidden", ms: 14 },
      { name: "first_native_frame", ms: 20 },
    ],
  }]);
});

it("keeps independent task timelines and logs only when explicitly enabled", () => {
  let now = 10;
  const log = vi.fn();
  const clock = { now: () => now, timeOrigin: 500 };
  const disabled = createLiveStageTrace(document, { clock, log });
  disabled.mark("unobserved", "task.completed");
  disabled.start("turn-1");
  now = 20;
  disabled.start("turn-2");
  now = 25;
  disabled.mark("turn-1", "task.completed");
  expect(log).not.toHaveBeenCalled();
  expect(JSON.parse(document.documentElement.dataset.liveStageTrace!)).toMatchObject([
    { taskId: "turn-1", marks: [{ ms: 0 }, { name: "task.completed", ms: 15 }] },
    { taskId: "turn-2", marks: [{ ms: 0 }] },
  ]);

  const enabled = createLiveStageTrace(document, { clock, log, consoleEnabled: true });
  enabled.start("turn-3");
  enabled.start("turn-3");
  expect(log).toHaveBeenCalledExactlyOnceWith("[live-stage-trace]", JSON.stringify({
    taskId: "turn-3", startedAt: 525, marks: [{ name: "task.start", ms: 0 }],
  }));
});

it("bounds retained task traces and ignores late markers for an evicted task", () => {
  const trace = createLiveStageTrace(document);
  for (let i = 0; i < 40; i++) trace.start(`turn-${i}`);
  trace.mark("turn-0", "task.completed");
  const recorded = JSON.parse(document.documentElement.dataset.liveStageTrace!);
  expect(recorded).toHaveLength(16);
  expect(recorded[0].taskId).toBe("turn-24");
  expect(recorded.at(-1).taskId).toBe("turn-39");
});
