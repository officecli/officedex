type SheetActivity = { first: number; latest: number };
export type LiveStageCamera = {
  mode: "following" | "paused" | "handoff";
  sheet?: number;
  inspectingSheet?: number;
  switchedAt: number;
  activity: ReadonlyMap<number, SheetActivity>;
  visited: ReadonlySet<number>;
};
export type LiveStageCameraEvent =
  | { kind: "rows"; sheet: number; at: number }
  | { kind: "tick"; at: number }
  | { kind: "inspect"; sheet?: number; programmatic?: boolean }
  | { kind: "resume" | "handoff" };

export function initialLiveStageCamera(): LiveStageCamera {
  return { mode: "following", switchedAt: 0, activity: new Map(), visited: new Set() };
}

export function nextLiveSlide(ready: Iterable<number>, visited: ReadonlySet<number>, selectedAt: number, now: number) {
  let target = Infinity;
  for (const slide of ready) if (!visited.has(slide) && slide < target) target = slide;
  return Number.isFinite(target) ? { target, wait: Math.max(0, selectedAt + 1_200 - now) } : undefined;
}

export function liveStageCamera(state: LiveStageCamera, event: LiveStageCameraEvent): LiveStageCamera {
  if (state.mode === "handoff") return state;
  if (event.kind === "handoff") return { ...state, mode: "handoff" };
  if (event.kind === "inspect") return event.programmatic ? state : {
    ...state, mode: "paused", inspectingSheet: event.sheet ?? state.inspectingSheet,
  };
  if (event.kind === "resume") return { ...state, mode: "following", inspectingSheet: undefined };
  if (event.kind !== "rows" && event.kind !== "tick") return state;
  const at = event.at;
  if (event.kind === "rows") {
    const activity = new Map(state.activity);
    activity.set(event.sheet, { first: activity.get(event.sheet)?.first ?? at, latest: at });
    state = { ...state, activity };
  }
  const focus = state.sheet === undefined ? undefined : state.activity.get(state.sheet);
  if (focus && (at - state.switchedAt < 2000 || at - focus.latest < 2000)) return state;
  const next = [...state.activity].filter(([index]) => !state.visited.has(index))
    .sort((a, b) => a[1].first - b[1].first)[0];
  if (!next) return state;
  return { ...state, sheet: next[0], switchedAt: at, visited: new Set([...state.visited, next[0]]) };
}
