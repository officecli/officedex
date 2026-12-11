export type LiveStagePhase =
  | "research" | "draft" | "native" | "frozen" | "awaitingArtifact" | "handoff" | "final" | "failed";

export type LiveStageLifecycle = { taskId: string; phase: LiveStagePhase; hasContent: boolean };
export type LiveStageEvent = {
  taskId: string;
  kind: "content" | "nativeFrame" | "sessionLost" | "completed" | "artifactOpening" | "finalFrame" | "failed";
};

export function initialLiveStage(taskId: string): LiveStageLifecycle {
  return { taskId, phase: "research", hasContent: false };
}

export function liveStageLifecycle(state: LiveStageLifecycle, event: LiveStageEvent): LiveStageLifecycle {
  if (state.taskId !== event.taskId || state.phase === "final") return state;
  const { phase } = state;
  switch (event.kind) {
    case "content":
      if (state.hasContent) return state;
      return { ...state, hasContent: true, phase: phase === "research" ? "draft" : phase };
    case "nativeFrame":
      if (phase !== "research" && phase !== "draft" && phase !== "frozen") return state;
      return { ...state, phase: "native", hasContent: true };
    case "sessionLost":
      return phase === "native" || phase === "draft" ? { ...state, phase: "frozen" } : state;
    case "completed":
      return phase === "research" || phase === "draft" || phase === "native" || phase === "frozen"
        ? { ...state, phase: "awaitingArtifact" } : state;
    case "artifactOpening":
      return phase === "awaitingArtifact" || phase === "native" || phase === "draft" || phase === "frozen"
        ? { ...state, phase: "handoff" } : state;
    case "finalFrame":
      return phase === "handoff" ? { ...state, phase: "final" } : state;
    case "failed":
      return phase !== "failed" ? { ...state, phase: "failed" } : state;
  }
}
