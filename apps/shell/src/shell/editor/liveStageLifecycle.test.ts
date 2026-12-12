import { describe, expect, it } from "vitest";
import { initialLiveStage, liveStageLifecycle } from "./liveStageLifecycle";

describe("live stage lifecycle", () => {
  it("never returns a task to research after receiving real content", () => {
    const research = initialLiveStage("turn-a");
    const draft = liveStageLifecycle(research, { kind: "content", taskId: "turn-a" });
    expect(draft.phase).toBe("draft");
    const native = liveStageLifecycle(draft, { kind: "nativeFrame", taskId: "turn-a" });
    expect(native.phase).toBe("native");
    const frozen = liveStageLifecycle(native, { kind: "sessionLost", taskId: "turn-a" });
    expect(frozen.phase).toBe("frozen");
    expect(liveStageLifecycle(frozen, { kind: "content", taskId: "turn-a" })).toBe(frozen);
    expect(liveStageLifecycle(frozen, { kind: "nativeFrame", taskId: "stale" })).toBe(frozen);
    expect(liveStageLifecycle(frozen, { kind: "nativeFrame", taskId: "turn-a" }).phase).toBe("native");
  });

  it("waits for the final frame after completion and preserves content on failure", () => {
    const native = liveStageLifecycle(initialLiveStage("turn-a"), { kind: "nativeFrame", taskId: "turn-a" });
    const waiting = liveStageLifecycle(native, { kind: "completed", taskId: "turn-a" });
    expect(waiting.phase).toBe("awaitingArtifact");
    const handoff = liveStageLifecycle(waiting, { kind: "artifactOpening", taskId: "turn-a" });
    expect(handoff.phase).toBe("handoff");
    expect(liveStageLifecycle(handoff, { kind: "finalFrame", taskId: "turn-a" }).phase).toBe("final");
    expect(liveStageLifecycle(waiting, { kind: "failed", taskId: "turn-a" })).toEqual({
      taskId: "turn-a", phase: "failed", hasContent: true,
    });
  });
});
