import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOfficecliGeneration } from "@officedex/harness-tools/officecli-generation";

async function setup(t, scenario = "success", options = {}) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "officedex-generation-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const outputDir = join(cwd, "output");
  const log = join(cwd, "rpc.jsonl");
  await Promise.all([
    mkdir(outputDir),
    copyFile(new URL("./fixtures/officecli-bridge.cjs", import.meta.url), join(cwd, "agent-bridge")),
  ]);
  const runner = createOfficecliGeneration({
    binary: process.execPath,
    cwd,
    env: {
      CLI_SCENARIO: scenario,
      CLI_TEST_LOG: log,
      OFFICECLI_AGENT_RUNTIME_DIR: join(cwd, "must-not-be-used"),
      ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
    },
    ...options,
  });
  const readLog = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { runner, input: { prompt: "Build a draft \u4e2d\u6587\nMore detail", outputDir }, cwd, log, readLog };
}

function notRunning(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("PPT streams accepted, correlated slides before returning a local artifact", async t => {
  const { runner, input, readLog } = await setup(t);
  const slides = [];
  const result = await runner.generatePptx({
    ...input, topic: "Quarterly report", outputFileName: "Quarterly draft.pptx", enableImages: false, enableWebSearch: true,
  }, { onSlide: frame => slides.push(frame) });
  assert.deepEqual(slides, [
    { taskId: result.taskId, slideIndex: 0, phase: "ready", svg: "<svg><text>\u4e2d\u6587</text></svg>" },
    { taskId: result.taskId, slideIndex: 2, phase: "ready", svg: "<svg/>" },
  ]);
  assert.deepEqual(result, {
    taskId: "17188d9d-5ce9-4b38-a50d-b969079523b1", documentType: "pptx", documentName: "result.pptx",
    filePath: join(input.outputDir, "result.pptx"), warnings: ["test warning"],
  });
  assert.equal(await readFile(result.filePath, "utf8"), "artifact");
  const calls = await readLog();
  assert.deepEqual(calls.map(item => item.request.method), ["capabilities/get", "session/open", "task/invoke"]);
  assert.equal(calls[2].request.params.interactive, false);
  assert.deepEqual(calls[2].request.params.args, {
    document_type: "pptx", prompt: input.prompt, topic: "Quarterly report", out: input.outputDir,
    output_file_name: "Quarterly draft.pptx", publish: false, mode: "fast", pptx_backend: "svg-design",
    enable_reference_scan: false, enable_images: false, enable_web_search: true,
  });
  notRunning(calls[0].pid);
  await assert.rejects(stat(calls[0].runtimeDir), { code: "ENOENT" });
});

test("image, GIF and document drafts pass only their specific OfficeCLI options", async t => {
  const cases = [
    ["generateImage", { ratio: "portrait", size: "256x4096", style: "ink", fps: 5 }, "img",
      { ratio: "portrait", size: "256x4096", style: "ink" }],
    ["generateGif", { fps: 12, ratio: "landscape" }, "gif", { fps: 12 }],
    ["generateDocument", {}, "docx", { mode: "fast" }],
    ["generateDocument", { documentType: "xlsx" }, "xlsx", { mode: "fast" }],
  ];
  for (const [method, args, type, expected] of cases) {
    await t.test(`${method} ${type}`, async t => {
      const { runner, input, readLog } = await setup(t);
      const result = await runner[method]({ ...input, ...args });
      assert.equal(result.documentType, type);
      assert.equal(result.documentName, `result.${type === "img" ? "webp" : type}`);
      const calls = await readLog();
      assert.deepEqual(calls.map(item => item.request.method), ["session/open", "task/invoke"]);
      assert.deepEqual(calls[1].request.params.args, {
        document_type: type, prompt: input.prompt, topic: "Build a draft \u4e2d\u6587", out: input.outputDir,
        publish: false, ...expected,
      });
    });
  }
});

test("PPT passes the selected template asset directory and explicit slide count", async t => {
  const { runner, input, cwd, readLog } = await setup(t);
  const templateAssetDir = join(cwd, "template");
  await mkdir(templateAssetDir);
  await runner.generatePptx({ ...input, slideCount: 3, templateAssetDir, generationMode: "fast" });
  const args = (await readLog()).at(-1).request.params.args;
  assert.equal(args.template_asset_dir, templateAssetDir);
  assert.equal(args.prompt, `Create exactly 3 slides.\n\n${input.prompt}`);
  assert.equal(args.topic, "Build a draft \u4e2d\u6587");
  assert.equal(args.enable_reference_scan, false);
  assert.equal(args.mode, "fast");
  assert.equal(args.generation_mode, undefined);
});

test("image edits forward one Host-approved reference to office.generate", async t => {
  const { runner, input, cwd, readLog } = await setup(t);
  for (const referenceImage of ["relative.png", "https://example.invalid/input.png", join(cwd, "original.gif")]) {
    await assert.rejects(runner.generateImage({ ...input, referenceImage }), /Host-approved/);
  }
  const referenceImage = join(cwd, "reference.jpg");
  await runner.generateImage({ ...input, referenceImage });
  const invokes = (await readLog()).filter(({ request }) => request.method === "task/invoke");
  assert.equal(invokes.length, 1);
  assert.equal(invokes[0].request.params.args.reference_image, referenceImage);
});

test("template failures report only known stages or counts and never restart a provider task", async t => {
  for (const [scenario, message] of [
    ["template-content-validation", "OfficeCLI template generation produced 1 slides, but the request specified 3."],
    ["template-export-failed", "OfficeCLI template generation failed during template export."],
  ]) {
    const { runner, input, cwd, readLog } = await setup(t, scenario);
    await assert.rejects(runner.generatePptx({ ...input, templateAssetDir: join(cwd, "template") }), { message });
    assert.equal((await readLog()).filter(({ request }) => request.method === "task/invoke").length, 1);
  }
});

test("Office plan mode maps to best and waits for correlated answers", async t => {
  for (const documentType of ["pptx", "docx", "xlsx"]) {
    await t.test(documentType, async t => {
      const { runner, input, readLog } = await setup(t, "review");
      const requests = [];
      const pptx = documentType === "pptx";
      const operation = pptx ? runner.generatePptx : runner.generateDocument;
      const edits = JSON.stringify({ slides: [{ slide: 1, title: "Quarterly financial results" }] });
      const output = await operation({ ...input, documentType, generationMode: " Plan " }, {
        async onInput(request) {
          requests.push(request);
          assert.equal(request.signal.aborted, false);
          await delay(20);
          if (request.payload.kind === "pptx_outline_gate") return { optionId: "approve", answer: edits };
          return request.type === "task.plan" ? { optionId: "approve" } : { answer: "Board members" };
        },
      });
      assert.equal(output.documentType, documentType);
      const calls = (await readLog()).map(({ request }) => request);
      const invoke = calls.find(call => call.method === "task/invoke");
      assert.equal(invoke.params.interactive, true);
      assert.equal(invoke.params.args.mode, "best");
      assert.equal(invoke.params.args.generation_mode, "plan");
      const finalInput = pptx ? "pptx-outline-gate" : "plan-draft-1";
      assert.deepEqual(requests.map(({ type, payload }) => [type, payload.id]), [
        ["task.question", "question-1"], [pptx ? "task.question" : "task.plan", finalInput],
      ]);
      assert.equal(requests[0].outline, undefined);
      assert.deepEqual(requests[1].outline, pptx ? { slides: [{ slide: 1, title: "Quarterly results" }] } : undefined);
      assert.ok(requests.every(request => request.taskId === output.taskId && request.signal.aborted));
      assert.deepEqual(calls.filter(call => call.method === "task/respond").map(call => call.params), [
        { task_id: output.taskId, question_id: "question-1", answer: "Board members" },
        { task_id: output.taskId, question_id: finalInput, option_id: "approve", ...(pptx && { answer: edits }) },
      ]);
    });
  }
});

test("an empty review response cancels the task without approving it", async t => {
  const { runner, input, readLog } = await setup(t, "review");
  await assert.rejects(runner.generateDocument({ ...input, generationMode: "plan" }, {
    onInput: () => ({ answer: "  " }),
  }), /review requires a response/);
  assert.deepEqual((await readLog()).map(item => item.request.method), ["session/open", "task/invoke", "task/cancel"]);
});

test("aborting plan mode closes the review and never sends a late answer", async t => {
  const { runner, input, readLog } = await setup(t, "review");
  const controller = new AbortController();
  let reviewSignal;
  await assert.rejects(runner.generateDocument({ ...input, generationMode: "plan" }, {
    signal: controller.signal,
    async onInput({ signal }) {
      reviewSignal = signal;
      const closed = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      controller.abort();
      await closed;
      return { answer: "Board members" };
    },
  }), { name: "AbortError" });
  assert.equal(reviewSignal?.aborted, true);
  const calls = await readLog();
  assert.deepEqual(calls.map(item => item.request.method), ["session/open", "task/invoke", "task/cancel"]);
  notRunning(calls[0].pid);
});

test("template learning uses facts and isolates concurrent one-shot bridges", async t => {
  const { runner, cwd, readLog } = await setup(t);
  const facts = [{ pages: [{ index: 1 }] }, { pages: [{ index: 2 }] }];
  assert.deepEqual(await Promise.all(facts.map(input => runner.learnTemplate({ facts: input }))),
    facts.map(item => ({ handbook: item })));
  const calls = await readLog();
  const runtimes = [...new Set(calls.map(item => item.runtimeDir))];
  assert.equal(runtimes.length, 2);
  for (const runtime of runtimes) {
    const invocation = calls.filter(item => item.runtimeDir === runtime);
    assert.notEqual(runtime, join(cwd, "must-not-be-used"));
    assert.deepEqual(invocation.map(item => item.request.method), ["capabilities/get", "pptx/analyze-template"]);
    assert.ok(facts.some(item => JSON.stringify({ facts: item }) === JSON.stringify(invocation[1].request.params)));
    await assert.rejects(stat(runtime), { code: "ENOENT" });
  }
});

test("missing specialist capabilities fail before dispatch", async t => {
  const { runner, input, readLog } = await setup(t, "unsupported");
  await assert.rejects(runner.generatePptx(input), /lacks svg-design\/v1/);
  await assert.rejects(runner.learnTemplate({ facts: {} }), /lacks template analysis/);
  assert.deepEqual((await readLog()).map(item => item.request.method), ["capabilities/get", "capabilities/get"]);
});

test("older OfficeCLI may send output and completion before acknowledging the task", async t => {
  const { runner, input } = await setup(t, "early-output");
  const result = await runner.generateDocument(input);
  assert.equal(result.filePath, join(input.outputDir, "result.docx"));
});

test("unexpected streams and failures produce bounded, sanitized errors", async t => {
  const cases = [
    ["header-limit", /frame header exceeds/],
    ["frame-limit", /oversized OfficeCLI frame/],
    ["duplicate-length", /Invalid or oversized/],
    ["invalid-json", /Invalid OfficeCLI message/],
    ["invalid-utf8", /Invalid OfficeCLI message/],
    ["rpc-error", /Check your OfficeCLI account or license/],
    ["stderr-limit", /diagnostic stream exceeds/],
    ["early-exit", /exited before/],
    ["early-limit", /too much output before acknowledging/],
    ["question", /requested input during noninteractive/],
    ["failed", /generation failed/],
    ["cancelled", /^OfficeCLI generation was cancelled\.$/],
    ["missing-output", /completed without an output/],
  ];
  for (const [scenario, pattern] of cases) {
    await t.test(scenario, async t => {
      const { runner, input, readLog } = await setup(t, scenario);
      await assert.rejects(runner.generateDocument(input), error => {
        assert.match(error.message, pattern);
        assert.doesNotMatch(error.message, /unexpected-provider-credential/);
        if (scenario === "cancelled") assert.equal(error.name, "AbortError");
        return true;
      });
      const calls = await readLog();
      if (scenario === "question") assert.equal(calls.at(-1).request.method, "task/cancel");
      notRunning(calls[0].pid);
    });
  }
});

test("only reports an existing artifact of the requested type inside the granted directory", async t => {
  const cases = [
    ["outside", /in the output directory/],
    ["wrong-extension", /in the output directory/],
    ["missing", /artifact is missing/],
    ...(process.platform === "win32" ? [] : [["symlink", /in the output directory/]]),
  ];
  for (const [scenario, pattern] of cases) {
    await t.test(scenario, async t => {
      const { runner, input } = await setup(t, scenario);
      await assert.rejects(runner.generateDocument(input), pattern);
    });
  }
});

test("abort and timeout send task/cancel and reap the owned process tree", async t => {
  for (const kind of ["abort", "timeout"]) {
    await t.test(kind, async t => {
      const { runner, input, readLog } = await setup(t, "hang", { timeoutMs: kind === "abort" ? 5000 : 1200 });
      const controller = new AbortController();
      let gotSlide = false;
      const operation = runner.generatePptx(input, {
        signal: controller.signal,
        onSlide() {
          gotSlide = true;
          if (kind === "abort") controller.abort();
        },
      });
      await assert.rejects(operation, kind === "abort" ? { name: "AbortError" } : /timed out/);
      assert.equal(gotSlide, true);
      const [first, , , descendant, cancel] = await readLog();
      assert.equal(cancel.request.method, "task/cancel");
      notRunning(first.pid);
      // A killed, reparented grandchild can briefly remain in the process table.
      for (let attempt = 0; attempt < 50; attempt++) {
        try { process.kill(descendant.descendant, 0); }
        catch (err) { if (err.code === "ESRCH") break; throw err; }
        await delay(20);
      }
      notRunning(descendant.descendant);
      await assert.rejects(stat(first.runtimeDir), { code: "ENOENT" });
    });
  }
});

test("invalid arguments and pre-aborted requests do not spawn the bridge", async t => {
  const { runner, input, log } = await setup(t);
  await assert.rejects(runner.generateImage({ ...input, size: "255x1024" }), /Image size/);
  await assert.rejects(runner.generateGif({ ...input, fps: 25 }), /frame rate/);
  await assert.rejects(runner.generatePptx({ ...input, slideCount: 0 }), /slide count/);
  await assert.rejects(runner.generatePptx({ ...input, slideCount: 31 }), /between 1 and 30/);
  await assert.rejects(runner.generatePptx({ ...input, templateAssetDir: "../template" }), /Host-approved/);
  await assert.rejects(runner.generateDocument({ ...input, documentType: "report" }), /docx or xlsx/);
  await assert.rejects(runner.generateDocument({ ...input, outputFileName: "../outside" }), /single file name/);
  await assert.rejects(runner.generateDocument({ ...input, outputFileName: "x".repeat(81) }), /at most 80/);
  await assert.rejects(runner.generateDocument({ ...input, generationMode: "best" }), /mode must be fast or plan/);
  await assert.rejects(runner.generateDocument({ ...input, generationMode: null }), /mode must be fast or plan/);
  await assert.rejects(runner.generatePptx({ ...input, generationMode: "plan" }), /requires an interactive review handler/);
  await assert.rejects(runner.generateDocument(input, { signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(stat(log), { code: "ENOENT" });
});
