import assert from "node:assert/strict";
import test from "node:test";
import { createGenerationProgressTracker } from "../src/generation-progress.mjs";
import { projectUiTask } from "../../../packages/harness-core/src/projection.ts";

function createMemoryStore(sessionId, turnId) {
  let seq = 0;
  let at = 1_000;
  const events = [];
  const store = {
    append(id, event) {
      seq += 1;
      at += 100;
      const full = { schemaVersion: 1, sessionId: id, seq, at, ...event };
      events.push(full);
      return full;
    },
    read() { return events; },
  };
  store.append(sessionId, { type: "session.created", payload: { title: "Dota 2", folderId: "f1", documentType: "pptx" } });
  store.append(sessionId, { type: "user.message", payload: { messageId: "m1", text: "Make an 8-slide Dota 2 deck" } });
  store.append(sessionId, { type: "turn.start", payload: { turnId, messageId: "m1", documentType: "pptx" } });
  store.append(sessionId, { type: "step.start", payload: { turnId, stepId: `${turnId}:1`, label: "Model request" } });
  return { store, events };
}

test("tracks generation stages, fast-mode outline, slide state, heartbeats, and scoped CoT without polluting journal", async () => {
  const sessionId = "s-gen";
  const turnId = "t-gen";
  const { store, events } = createMemoryStore(sessionId, turnId);
  const published = [];

  const tracker = createGenerationProgressTracker({
    store,
    sessionId,
    turnId,
    baseStepId: `${turnId}:1`,
    publish: msg => published.push(msg),
    isTurnStoppedOrPaused: () => false,
  });

  // Bare wrapper start should not create a noisy stage.
  tracker.onProgress({ step: "generate", status: "running", content: "" });
  assert.equal(events.filter(e => e.type === "step.start").length, 1);

  // Stage 1: brief + sequential reasoning.
  tracker.onProgress({ step: "brief", status: "running", content: "Writing the deck's design brief" });
  tracker.onProgress({ step: "brief", status: "running", reasoningDelta: "Choosing dark esports palette. " });
  tracker.onProgress({ step: "brief", status: "running", reasoningDelta: "Structuring 8 slides." });

  // Outline arrives in fast mode.
  tracker.onOutline({
    slides: [
      { slide: 1, headline: "Patch 7.39 Overview" },
      { slide: 2, headline: "Hero Balance Shifts" },
    ],
  });

  // Stage 2: expand with concurrent multi-scope CoT + heartbeat + slide state.
  tracker.onProgress({ step: "expand", status: "running", content: "Expanding slides" });
  tracker.onProgress({ step: "expand", status: "running", reasoningDelta: "Slide 1 summary.", reasoningScope: "Slide 1" });
  tracker.onProgress({ step: "expand", status: "running", reasoningDelta: "Slide 2 metrics.", reasoningScope: "Slide 2" });
  tracker.onProgress({ step: "expand", status: "running", reasoningDelta: " Extra detail.", reasoningScope: "Slide 1" });
  tracker.onProgress({
    step: "expand",
    status: "running",
    heartbeat: true,
    content: "Still waiting on image provider (asset 1/2, elapsed 25s)",
  });
  tracker.onProgress({
    step: "expand",
    status: "running",
    content: "Slide 1 content ready",
    slideState: { slide: 1, state: "ready" },
  });
  tracker.onProgress({ step: "expand", status: "completed", content: "Wrote 2 validated slides" });

  tracker.finish({ failed: false });

  // Ephemeral heartbeat & slide progress go to WebSocket, not extra journal steps.
  const stepStarts = events.filter(e => e.type === "step.start");
  assert.deepEqual(stepStarts.map(e => e.payload.label), [
    "Model request",
    "Writing the deck's design brief",
    "Expanding slides",
  ]);
  const liveProgress = published.filter(m => m.type === "step.progress");
  assert.ok(liveProgress.some(m => m.statusText === "Still waiting on image provider (asset 1/2, elapsed 25s)"));
  assert.ok(liveProgress.some(m => m.outline?.length === 2 && m.outline[0].state === "ready"));

  // Projecting journal restores every stage, final label, outline, and grouped CoT cleanly.
  const task = projectUiTask(events);
  assert.equal(task.steps.length, 3);
  assert.equal(task.steps[1].label, "Writing the deck's design brief");
  assert.equal(task.steps[1].reasoning, "Choosing dark esports palette. Structuring 8 slides.");
  assert.equal(task.steps[2].label, "Wrote 2 validated slides");
  assert.equal(task.steps[2].reasoning, "[Slide 1]\nSlide 1 summary. Extra detail.\n\n[Slide 2]\nSlide 2 metrics.");
  assert.deepEqual(task.outline, [
    { slide: 1, title: "Patch 7.39 Overview", state: "ready" },
    { slide: 2, title: "Hero Balance Shifts", state: "queued" },
  ]);
});

test("maps XLSX sheetState and preserves partial reasoning/outline on failure", () => {
  const sessionId = "s-xlsx";
  const turnId = "t-xlsx";
  const { store, events } = createMemoryStore(sessionId, turnId);
  const published = [];

  const tracker = createGenerationProgressTracker({
    store,
    sessionId,
    turnId,
    baseStepId: `${turnId}:1`,
    publish: msg => published.push(msg),
  });

  tracker.onProgress({
    step: "generate_llm",
    status: "running",
    content: "XLSX structure planned: 2 sheets (Revenue, Costs)",
    sheetState: [
      { name: "Revenue", index: 1, total: 2, state: "written" },
      { name: "Costs", index: 2, total: 2, state: "pending" },
    ],
  });
  tracker.onProgress({ step: "generate_llm", status: "running", reasoningDelta: "Checking formulas.", reasoningScope: "Sheet: Costs" });
  tracker.finish({ failed: true });

  const task = projectUiTask(events);
  const stage = task.steps.at(-1);
  assert.equal(stage.state, "active");
  assert.equal(stage.reasoning, "[Sheet: Costs]\nChecking formulas.");
  assert.deepEqual(task.outline, [
    { slide: 1, title: "Revenue", state: "ready" },
    { slide: 2, title: "Costs", state: "queued" },
  ]);
});
