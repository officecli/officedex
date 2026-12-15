import { describe, expect, it } from "vitest";
import { initialLiveStageCamera, liveStageCamera, nextWritingSheet } from "./liveStageCamera";

describe("liveStageCamera", () => {
  it("remembers a section during inspection only", () => {
    const paused = liveStageCamera(initialLiveStageCamera(), { kind: "inspect", section: 0 });
    expect(paused.inspectingSection).toBe(0);
    expect(liveStageCamera(paused, { kind: "resume", at: 20 }).inspectingSection).toBeUndefined();
  });
  it("records explicit slide inspection and drops it on resume", () => {
    const initial = initialLiveStageCamera();
    expect(liveStageCamera(initial, { kind: "inspect", slide: 7, programmatic: true })).toBe(initial);
    const inspecting = liveStageCamera(initial, { kind: "inspect", slide: 7 });
    expect(inspecting).toMatchObject({ mode: "paused", inspectingSlide: 7 });
    const next = liveStageCamera(inspecting, { kind: "inspect", slide: 2 });
    expect(next.inspectingSlide).toBe(2);
    expect(liveStageCamera(next, { kind: "resume", at: 100 })).toEqual(initial);
  });
  it("follows the first writing sheet, waits for silence, and visits each sheet once", () => {
    let state = initialLiveStageCamera();
    const focus: Array<number | undefined> = [];
    for (const [sheet, at] of [[1, 100], [0, 200], [2, 300], [3, 400], [0, 2099], [3, 2100],
      [2, 4099], [3, 4100], [3, 6100], [1, 8100]] as const) {
      state = liveStageCamera(state, { kind: "rows", sheet, at });
      if (focus.at(-1) !== state.sheet) focus.push(state.sheet);
    }
    expect(focus).toEqual([1, 0, 2, 3]);
  });

  it("keeps manual control until explicitly resumed, ignoring programmatic scroll", () => {
    let state = initialLiveStageCamera();
    state = liveStageCamera(state, { kind: "inspect", programmatic: true });
    expect(state.mode).toBe("following");
    state = liveStageCamera(state, { kind: "inspect", sheet: 3 });
    expect(state).toMatchObject({ mode: "paused", inspectingSheet: 3 });
    state = liveStageCamera(state, { kind: "rows", at: 3200, sheet: 1 });
    expect(state).toMatchObject({ mode: "paused", inspectingSheet: 3 });
    expect(state.sheet).toBeUndefined();
    expect(state.activity.get(1)?.latest).toBe(3200);
    state = liveStageCamera(state, { kind: "resume", at: 3300 });
    expect(state).toMatchObject({ mode: "following", sheet: 1 });
    expect(state.inspectingSheet).toBeUndefined();
    state = liveStageCamera(state, { kind: "handoff" });
    expect(liveStageCamera(state, { kind: "inspect" })).toBe(state);
  });

  it("resumes at the first unseen sheet even after several dwell periods on a manual tab", () => {
    let state = initialLiveStageCamera();
    for (const sheet of [0, 1, 2, 3]) state = liveStageCamera(state, { kind: "rows", sheet, at: 100 + sheet });
    state = liveStageCamera(state, { kind: "inspect", sheet: 3 });
    expect(nextWritingSheet(state)).toBeUndefined();
    expect(liveStageCamera(state, { kind: "tick", at: 2100 })).toBe(state);
    state = liveStageCamera(state, { kind: "rows", sheet: 1, at: 4200 });
    state = liveStageCamera(state, { kind: "rows", sheet: 2, at: 6300 });
    expect(state.sheet).toBe(0);
    expect([...state.visited]).toEqual([0]);
    state = liveStageCamera(state, { kind: "resume", at: 8500 });
    expect(state).toMatchObject({ mode: "following", sheet: 1, switchedAt: 8500 });
    expect(nextWritingSheet(state)).toEqual({ sheet: 2, at: 10500 });
    expect(liveStageCamera(state, { kind: "tick", at: 10499 })).toBe(state);
    expect(liveStageCamera(state, { kind: "tick", at: 10500 }).sheet).toBe(2);
  });

  it("honors dwell on sheet_done, skips completed sheets, and clears activity on fallback", () => {
    let state = liveStageCamera(initialLiveStageCamera(), { kind: "rows", sheet: 0, at: 100 });
    state = liveStageCamera(state, { kind: "rows", sheet: 1, at: 400 });
    state = liveStageCamera(state, { kind: "rows", sheet: 2, at: 600 });
    state = liveStageCamera(state, { kind: "sheet_done", sheet: 1, at: 800 });
    state = liveStageCamera(state, { kind: "rows", sheet: 0, at: 1800 });
    state = liveStageCamera(state, { kind: "sheet_done", sheet: 0, at: 1900 });
    expect(state.sheet).toBe(0);
    state = liveStageCamera(state, { kind: "tick", at: 2100 });
    expect(state.sheet).toBe(2);
    expect(liveStageCamera(state, { kind: "reset" })).toEqual(initialLiveStageCamera());
  });
});
