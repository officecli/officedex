type SheetActivity = { first: number; latest: number; done?: boolean };
export type LiveStageCamera = {
  mode: "following" | "paused" | "handoff";
  sheet?: number;
  inspectingSheet?: number;
  inspectingSlide?: number;
  inspectingSection?: number;
  switchedAt: number;
  activity: ReadonlyMap<number, SheetActivity>;
  visited: ReadonlySet<number>;
};
export type LiveStageCameraEvent =
  | { kind: "rows"; sheet: number; at: number }
  | { kind: "sheet_done"; sheet: number; at: number }
  | { kind: "reset" }
  | { kind: "tick"; at: number }
  | { kind: "inspect"; sheet?: number; slide?: number; section?: number; programmatic?: boolean }
  | { kind: "resume"; at: number }
  | { kind: "handoff" };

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
  if (event.kind === "reset") return { ...initialLiveStageCamera(), mode: state.mode, inspectingSheet: state.inspectingSheet };
  if (event.kind === "handoff") return { ...state, mode: "handoff" };
  if (event.kind === "inspect") return event.programmatic ? state : {
    ...state, mode: "paused", inspectingSheet: event.sheet ?? state.inspectingSheet,
    inspectingSlide: event.slide ?? state.inspectingSlide,
    inspectingSection: event.section ?? state.inspectingSection,
  };
  if (event.kind === "resume") {
    state = { ...state, mode: "following", inspectingSheet: undefined, inspectingSlide: undefined, inspectingSection: undefined };
  }
  const at = event.at;
  if (event.kind === "rows") {
    const activity = new Map(state.activity);
    const previous = activity.get(event.sheet);
    activity.set(event.sheet, { ...previous, first: previous?.first ?? at, latest: at });
    state = { ...state, activity };
  } else if (event.kind === "sheet_done") {
    const activity = new Map(state.activity);
    activity.set(event.sheet, { first: at, latest: at, ...activity.get(event.sheet), done: true });
    state = { ...state, activity };
  }
  const next = nextWritingSheet(state);
  if (!next) return state;
  if (at < next.at) return state;
  return { ...state, sheet: next.sheet, switchedAt: at, visited: new Set([...state.visited, next.sheet]) };
}

export function nextWritingSheet(state: LiveStageCamera) {
  // Keep recording activity during inspection, but don't schedule or consume unseen sheets.
  if (state.mode !== "following") return undefined;
  const next = [...state.activity].filter(([index, activity]) => !state.visited.has(index) && !activity.done)
    .sort((a, b) => a[1].first - b[1].first)[0];
  if (!next) return undefined;
  const focus = state.sheet === undefined ? undefined : state.activity.get(state.sheet);
  const at = focus ? Math.max(state.switchedAt, focus.done ? 0 : focus.latest) + 2000 : 0;
  return { sheet: next[0], at };
}
