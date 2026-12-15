import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSessions } from "../src/sessions.mjs";
import { createGenerationProgressTracker } from "../src/generation-progress.mjs";
import { generationLanguage } from "../src/generation-language.mjs";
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
  tracker.onProgress({ step: "render", status: "running", activeContent: "Streaming 2 slides" });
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
    "Analyzing requirements",
    "Writing slide content",
  ]);
  const liveProgress = published.filter(m => m.type === "step.progress");
  assert.ok(liveProgress.some(m => m.statusText === "Rendering 2 slides" && m.stepId === `${turnId}:1:gen:2`));
  assert.ok(liveProgress.some(m => m.statusText === "Waiting for image (1/2 · 25s elapsed)"));
  assert.ok(liveProgress.some(m => m.outline?.length === 2 && m.outline[0].state === "ready"));

  // Projecting journal restores every stage, final label, outline, and grouped CoT cleanly.
  const task = projectUiTask(events);
  assert.equal(task.steps.length, 3);
  assert.equal(task.steps[1].label, "Analyzing requirements");
  assert.equal(task.steps[1].reasoning, "Choosing dark esports palette. Structuring 8 slides.");
  assert.equal(task.steps[2].label, "Writing slide content");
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
  assert.equal(stage.label, "Failed · Creating content");
  assert.equal(stage.reasoning, "[Sheet: Costs]\nChecking formulas.");
  assert.deepEqual(task.outline, [
    { slide: 1, title: "Revenue", state: "ready" },
    { slide: 2, title: "Costs", state: "queued" },
  ]);
});

test("aggregates concurrent SVG design progress and journals each visible phase once", () => {
  const { store, events } = createMemoryStore("s-ppt", "t-ppt");
  const published = [];
  const tracker = createGenerationProgressTracker({
    store, sessionId: "s-ppt", turnId: "t-ppt", baseStepId: "t-ppt:1",
    language: { chat: "zh", activity: "正在生成文件…" },
    publish: msg => published.push(msg),
  });
  tracker.onProgress({ step: "generate", status: "running" });
  tracker.onProgress({ step: "generate_llm", status: "running", content: "Writing the deck's design brief" });
  tracker.onOutline({ slides: Array.from({ length: 8 }, (_, i) => ({ slide: i + 1, title: `Page ${i + 1}` })) });
  const page = (slide, state, detail = state) => tracker.onProgress({
    step: "generate_llm", status: "running", content: `Slide ${slide}/8 ${detail}`, slideState: { slide, state },
  });
  page(1, "ready", "passed lint (1/8 done)");
  page(8, "ready", "accepted with typographic findings (2/8 done)");
  for (const n of [2, 3, 4]) page(n, "generating");
  page(3, "repairing");
  tracker.onProgress({ step: "render", status: "running" });
  tracker.onProgress({ step: "modify", status: "completed" });
  page(3, "ready", "fell back to a drawer (3/8 done)");
  for (const n of [2, 4, 5, 6, 7]) page(n, "ready", "passed lint");
  tracker.onProgress({ step: "assemble", status: "running", content: "Compiling SVG pages through the presentation Host" });
  for (let i = 0; i < 2; i++) tracker.onProgress({ step: "assemble", status: "completed", content: "SVG pages compiled and exported" });
  tracker.finish();
  assert.deepEqual(events.filter(e => e.type === "step.start").slice(1).map(e => e.payload.label), [
    "制定设计规范", "绘制演示页面", "编译并导出演示文稿",
  ]);
  const status = published.filter(msg => msg.type === "step.progress").map(msg => msg.statusText);
  assert.ok(status.includes("已完成 2/8 页 · 正在绘制第 2、3、4 页"));
  assert.ok(status.includes("已完成 2/8 页 · 正在校对第 3 页"));
  assert.ok(status.includes("已完成 8/8 页"));
  assert.ok(events.some(e => e.type === "step.end" && e.payload.label?.includes("演示文稿导出完成")));
});

test("keeps SVG presentation compile failure inside the compile phase without spawning a fallback assemble step", () => {
  const { store, events } = createMemoryStore("s-ppt-fail", "t-ppt-fail");
  const tracker = createGenerationProgressTracker({
    store, sessionId: "s-ppt-fail", turnId: "t-ppt-fail", baseStepId: "t-ppt-fail:1",
    language: { chat: "zh", activity: "正在生成文件…" },
    publish() {},
  });
  tracker.onProgress({ step: "generate", status: "running" });
  tracker.onProgress({ step: "generate_llm", status: "running", content: "Slide 1/2 passed lint (1/2 done)", slideState: { slide: 1, state: "ready" } });
  tracker.onProgress({ step: "assemble", status: "running", content: "Compiling SVG pages through the presentation Host" });
  tracker.onProgress({ step: "assemble", status: "failed", content: "svg-design: SVG Host: exit status 1: ERR_MODULE_NOT_FOUND" });
  tracker.finish({ failed: true });

  const startedLabels = events.filter(e => e.type === "step.start").slice(1).map(e => e.payload.label);
  assert.deepEqual(startedLabels, ["绘制演示页面", "编译并导出演示文稿"]);
  const endedSteps = events.filter(e => e.type === "step.end" && e.payload.stepId !== "t-ppt-fail:1");
  assert.equal(endedSteps.length, 2);
  assert.equal(endedSteps[1].payload.label, "失败 · 编译并导出演示文稿");
  assert.equal(endedSteps[1].payload.failed, true);
});

const activity = { en: "Creating", zh: "正在生成", ja: "作成しています", de: "wird erstellt", es: "Creando", fr: "Création" };
for (const [kind, documentType] of [["pptx", "pptx"], ["document", "xlsx"], ["document", "docx"], ["image", "img"]]) {
  test(`${documentType}: the editor agent forwards localized progress and engine deltas through a real session`, { timeout: 5000 }, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "od-gen-progress-"));
    const events = [];
    const published = [];
    const ended = Promise.withResolvers();
    const delta = "Model output in English. ".repeat(12);
    const sessions = createSessions(directory, {
      complete: async () => ({ text: "zh ja" }),
      generate: async ({ onProgress, outputLanguage }) => {
        assert.equal(outputLanguage, "Japanese");
        onProgress({ step: "brief", content: "Internal engine message" });
        onProgress({ reasoningScope: "Slide 1", reasoningDelta: delta });
        onProgress({ step: "write_file", status: "completed" });
        return { artifact: { id: "out", name: "result", path: "/result" }, announce() {} };
      },
      publish: e => published.push(e),
      onEvent(e) {
        events.push(e);
        if (e.type === "turn.end") ended.resolve(e.payload);
      },
    });
    t.after(async () => {
      await sessions.close();
      await rm(directory, { recursive: true, force: true });
    });
    const { body } = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { folderId: "local", title: "Test" } });
    await sessions.route({ method: "POST", pathname: `/v1/sessions/${body.id}/turns`, body: {
      messageId: "m1", text: "请生成文件", generation: { kind, documentType },
    } });
    const end = await ended.promise;
    assert.equal(end.outcome, "completed", end.error);
    const live = published.find(e => e.type === "assistant.delta" && e.reasoningDelta);
    assert.equal(live?.reasoningDelta, `[第 1 页]\n${delta}`);
    const step = projectUiTask(events).steps.find(s => s.id === live.stepId);
    assert.equal(step.label, "分析需求");
    assert.equal(step.reasoning, live.reasoningDelta.trim());
  });
}

for (const [locale, token] of Object.entries(activity)) {
  test(`${locale}: projected labels use chat language, ignore wrappers, and retain streamed text`, async () => {
    const { store, events } = createMemoryStore("s", "t");
    const language = await generationLanguage(async () => ({ text: `${locale} ja` }), [], "id", new AbortController().signal);
    assert.equal(language.document, "Japanese");
    const published = [];
    const tracker = createGenerationProgressTracker({ store, sessionId: "s", turnId: "t", baseStepId: "t:1", language, publish: e => published.push(e) });
    const emit = tracker.onProgress;
    const raw = "Unrecognized engine sentence";
    emit({ step: "generate", status: "running", content: raw });
    for (const step of ["license", "init", "plan.expand.trace", "skill.manifest"]) emit({ step, status: "running", content: raw });
    emit({ step: "generate_llm", status: "running", content: raw });
    const delta = "An English fragment. ".repeat(15);
    emit({ reasoningDelta: delta, reasoningScope: "Slide 1" });
    const live = published.find(e => e.type === "assistant.delta");
    assert.ok(live.reasoningDelta.includes(delta));
    assert.equal(live.stepId, "t:1:gen:1");
    emit({ step: "generate_llm", status: "completed", content: raw });
    for (const step of ["generate", "render", "modify", "execute", "publish", "finalize"]) emit({ step, status: "completed", content: raw });
    emit({ step: "future.private", content: raw });
    tracker.finish();
    const { steps } = projectUiTask(events);
    assert.equal(steps.length, 3);
    assert.ok(steps[1].label.includes(token));
    assert.ok(steps[1].reasoning.includes(delta.trim()));
    assert.ok(steps[2].label.includes(language.activity));
    assert.doesNotMatch(JSON.stringify([published, steps]), /Unrecognized engine sentence|future\.private/);
  });
}

test("a wrapper-only run shows a localized live fallback and one durable row", () => {
  const { store, events } = createMemoryStore("s", "t");
  const published = [];
  const tracker = createGenerationProgressTracker({ store, sessionId: "s", turnId: "t", baseStepId: "t:1",
    language: { chat: "zh", activity: "正在生成文件…" }, publish: e => published.push(e) });
  tracker.onProgress({ step: "generate" });
  assert.equal(published[0].statusText, "正在生成文件…");
  tracker.onProgress({ step: "generate", status: "completed" });
  tracker.finish();
  assert.deepEqual(projectUiTask(events).steps.map(s => s.label), ["正在生成文件…"]);
});

test("forwards rich slide outline fields and theme through step.progress and journal projection", () => {
  const { store, events } = createMemoryStore("s-rich", "t-rich");
  const published = [];
  const tracker = createGenerationProgressTracker({
    store,
    sessionId: "s-rich",
    turnId: "t-rich",
    baseStepId: "t-rich:1",
    publish: msg => published.push(msg),
  });

  tracker.onOutline({
    theme: { background: "#0f172a", primary: "#e63946", accent: "#f4a261", text: "#f8fafc", bogus: "nope" },
    slides: [
      { slide: 1, headline: "Dota 2 7.42a", role: "cover", takeaway: "40 英雄同步微调" },
      {
        slide: 2,
        headline: "核心改动",
        role: "metrics",
        form: "metrics",
        metrics: [{ label: "英雄", value: "40", note: "全面微调" }],
        sections: [{ heading: "矢量技能", detail: "反弹规则更新" }],
        bullets: ["狂海鸥爆炸变慢"],
        image: "evidence",
        chartTitle: "热门胜率",
        chartKind: "bar",
      },
    ],
  });
  tracker.finish({ failed: false });

  const progress = published.find(msg => msg.type === "step.progress");
  assert.deepEqual(progress.outlineTheme, {
    background: "#0F172A",
    primary: "#E63946",
    accent: "#F4A261",
    text: "#F8FAFC",
  });
  assert.equal(progress.outline[0].role, "cover");
  assert.equal(progress.outline[0].takeaway, "40 英雄同步微调");
  assert.equal(progress.outline[1].metrics[0].value, "40");
  assert.equal(progress.outline[1].sections[0].heading, "矢量技能");
  assert.equal(progress.outline[1].chartTitle, "热门胜率");

  const task = projectUiTask(events);
  assert.deepEqual(task.outlineTheme, progress.outlineTheme);
  assert.equal(task.outline[1].metrics[0].label, "英雄");
});
