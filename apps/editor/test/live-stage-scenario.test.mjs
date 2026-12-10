import assert from "node:assert/strict";
import test from "node:test";
import { playLiveStageScenario } from "../../../e2e/fixtures/live-stage-scenario.mjs";

test("live stage scenarios preserve v1 frame order and separate final output from completion", async () => {
  const events = [];
  let now = 0;
  await playLiveStageScenario({
    steps: [
      { kind: "vibe_outline", payload: { outline: { slides: [{ title: "Plan" }] } } },
      { kind: "slide.svg", delayMs: 3000, payload: { slide: 3, svg: "<svg/>" } },
      { kind: "slide.svg", payload: { slide: 1, svg: "<svg/>" } },
      { kind: "sheet_state", payload: [{ sheet: "Summary" }] },
      { kind: "sheet_region", payload: { kind: "rows", rows: [["A"]] } },
      { kind: "doc_block", payload: { kind: "meta", title: "Actual text" } },
      { kind: "reset", payload: { suite: "docx" } },
      { kind: "checkpoint", payload: { name: "crash" } },
      { kind: "output", delayMs: 12000 },
      { kind: "completed", delayMs: 300 },
    ],
  }, {
    async sleep(ms) { now += ms; },
    emit(type, payload) { events.push([now, type, payload]); },
    output() { return { file_path: "/isolated/sample.docx" }; },
    async checkpoint(name) { events.push([now, "checkpoint", name]); now += 100; },
  });

  assert.deepEqual(events.map(([time, type]) => [time, type]), [
    [0, "task.vibe_outline"],
    [3000, "task.vibe_ops"], [3000, "task.vibe_ops"],
    [3000, "task.progress"], [3000, "task.progress"], [3000, "task.progress"], [3000, "task.progress"],
    [3000, "checkpoint"], [15100, "task.output"], [15400, "task.completed"],
  ]);
  assert.equal(events[1][2].ops[0].slide, 3);
  assert.equal(events[2][2].ops[0].slide, 1);
  assert.deepEqual(events[3][2].sheet_state, [{ sheet: "Summary" }]);
  assert.deepEqual(events[4][2].sheet_region.rows, [["A"]]);
  assert.equal(events[5][2].doc_block.title, "Actual text");
  assert.deepEqual(events[6][2].doc_block, { kind: "reset" });
  assert.equal(events[7][2], "crash");
  assert.deepEqual(events[8][2], { file_path: "/isolated/sample.docx" });
});

test("live stage scenarios do not send an artifact after cancellation or accept invalid terminal ordering", async () => {
  const controller = new AbortController();
  const deps = {
    signal: controller.signal,
    async sleep() { controller.abort(); },
    emit() { assert.fail("must not emit after abort"); },
    output() { assert.fail("must not produce output after abort"); },
  };
  await assert.rejects(playLiveStageScenario({ steps: [{ kind: "completed" }] }, deps), /output before completed/);
  await assert.rejects(playLiveStageScenario({ steps: [
    { kind: "output", delayMs: 20 }, { kind: "completed" },
  ] }, deps), { name: "AbortError" });
});
