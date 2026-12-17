import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOfficecliGeneration } from "@officedex/harness-tools/officecli-generation";
import { openTaskRootAnchor, readConfinedSlideAssets } from "../src/officecli-asset-reader.mjs";

async function setup(t, scenario = "success", options = {}) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "officedex-generation-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const outputDir = join(cwd, "output");
  const log = join(cwd, "rpc.jsonl");
  await Promise.all([
    mkdir(outputDir),
    copyFile(new URL("./fixtures/officecli-bridge.cjs", import.meta.url), join(cwd, "agent-bridge")),
  ]);
  const { env, ...settings } = options;
  const runner = createOfficecliGeneration({
    binary: process.execPath,
    cwd,
    env: {
      CLI_SCENARIO: scenario,
      CLI_TEST_LOG: log,
      OFFICECLI_AGENT_RUNTIME_DIR: join(cwd, "must-not-be-used"),
      ...env,
      ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
    },
    ...settings,
  });
  const readLog = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { runner, input: { prompt: "Build a draft \u4e2d\u6587\nMore detail", outputDir }, cwd, log, readLog };
}

function notRunning(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("OfficeCLI spawn failures report the system code without paths or arguments", async t => {
  const { runner, input } = await setup(t, "success", { binary: join(tmpdir(), "missing-private-name.exe") });
  await assert.rejects(runner.generateDocument(input), { message: "Could not start OfficeCLI (ENOENT). Check the installed binary." });
});

test("Windows launches Node fixtures with the script path as one argument", { skip: process.platform !== "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "bridge test "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const ext of ["mjs", "cjs", "JS"]) {
    const binary = join(dir, `fixture.${ext}`);
    await writeFile(binary, `process.exit(process.argv[2] === "agent-bridge" ? 17 : 1);`);
    const { runner, input } = await setup(t, "success", { binary });
    await assert.rejects(runner.generateDocument(input), /exited before.*exit 17/);
  }
});

test("PPT streams accepted, correlated slides before returning a local artifact", async t => {
  const { runner, input, readLog } = await setup(t, "success", { requireViteFreePresentation: true });
  const slides = [];
  const result = await runner.generatePptx({
    ...input, topic: "Quarterly report", outputFileName: "Quarterly draft.pptx", enableImages: false, enableWebSearch: true,
  }, { onSlide: frame => slides.push(frame) });
  assert.deepEqual(slides, [
    { taskId: result.taskId, slideIndex: 0, phase: "ready", svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>\u4e2d\u6587</text></svg>' },
    { taskId: result.taskId, slideIndex: 2, phase: "ready", svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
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

test("PPT slide assets are confined to outputDir, verified by magic bytes and sha256, and refuse symlinks and hardlinks", async t => {
  const { runner, input } = await setup(t, "slide-assets");
  const slides = [];
  const readSlideItems = [];
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const result = await runner.generatePptx(input, {
    onSlide: frame => slides.push(frame),
    readAssets: opts => {
      readSlideItems.push(opts.items.map(item => item.name));
      return readConfinedSlideAssets(opts);
    },
  });
  assert.equal(result.documentType, "pptx");
  assert.equal(slides.length, 5);
  assert.deepEqual(
    readSlideItems,
    [["good.png", "link.jpg", "hardlink.png", "fifo.png"], ["symdir.png"], ["fake.png"]],
    "readAssets must only be invoked for slides with kept referenced assets inside outputDir (never stripped Slide 5)",
  );
  assert.deepEqual(slides[0].assets, { "good.png": { data: pngBase64, mimeType: "image/png" } });
  assert.equal(slides[1].assets, undefined);
  assert.equal(slides[2].assets, undefined);
  // Slide 4 had a SHA-256-matched but confirmed-corrupt PNG on disk -> MUST emit explicit `invalid-assets`
  // status frame with NO `svg` and NO `assets` (distinguished from missing/confinement-skipped assets)!
  assert.deepEqual(slides[3], { taskId: result.taskId, slideIndex: 3, reason: "invalid-assets", phase: "ready" });
  // R49 P2-1: Slide 5 referenced corrupt `fake.png` ONLY on a stripped inert `<image>` (shadowed `xmlns:xlink`),
  // so `fake.png` MUST NOT be read from disk, charged to budget, or fail the slide!
  assert.deepEqual(slides[4], {
    taskId: result.taskId,
    slideIndex: 4,
    phase: "ready",
    svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata"><rect x="10" y="10" width="100" height="100"/></svg>',
  });

  // Also explicitly verify the Windows confinement mode (`mode: "win32"`) reads valid assets and rejects
  // symlinks, hardlinks (nlink !== 1), directory symlinks, DOS device names, and SHA-256 mismatches.
  const winRoot = await realpath(await mkdtemp(join(tmpdir(), "officedex-win-asset-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "officedex-win-outside-")));
  t.after(async () => {
    await rm(winRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const assetsSub = join(winRoot, ".mop-assets");
  await mkdir(assetsSub);
  const pngBytes = Buffer.from(pngBase64, "base64");
  const goodDigest = createHash("sha256").update(pngBytes).digest("hex");
  await writeFile(join(assetsSub, `${goodDigest}.png`), pngBytes);

  const symBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAABeK7cBAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=", "base64");
  const symDigest = createHash("sha256").update(symBytes).digest("hex");
  const outsideSym = join(outside, "sym.png");
  await writeFile(outsideSym, symBytes);
  await symlink(outsideSym, join(assetsSub, `${symDigest}.png`));

  const hardBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADElEQVR4nGNg+M8AAAEAAQEA8f1uAAAAAElFTkSuQmCC", "base64");
  const hardDigest = createHash("sha256").update(hardBytes).digest("hex");
  const outsideHard = join(outside, "hard.png");
  await writeFile(outsideHard, hardBytes);
  await link(outsideHard, join(assetsSub, `${hardDigest}.png`));

  await symlink(outside, join(winRoot, "linked-dir"));

  const winAnchor = await openTaskRootAnchor(winRoot, { mode: "win32" });
  assert.equal(winAnchor?.mode, "win32");
  try {
    const readWin = await readConfinedSlideAssets({
      anchor: winAnchor,
      relSegments: [".mop-assets"],
      items: [
        { name: "good.png", digest: goodDigest, exts: [".png"] },
        { name: "sym.png", digest: symDigest, exts: [".png"] },
        { name: "hard.png", digest: hardDigest, exts: [".png"] },
      ],
      maxSlideBytes: 1024 * 1024,
      maxAssets: 8,
      timeoutMs: 3_000,
    });
    assert.deepEqual(Object.keys(readWin ?? {}), ["good.png"]);
    assert.equal(readWin["good.png"].data, pngBase64);

    // Symlinked subdirectory & DOS device name must be rejected in win32 mode.
    const linkedRead = await readConfinedSlideAssets({
      anchor: winAnchor,
      relSegments: ["linked-dir"],
      items: [{ name: "sym.png", digest: symDigest, exts: [".png"] }],
      maxSlideBytes: 1024 * 1024,
      maxAssets: 8,
      timeoutMs: 3_000,
    });
    assert.deepEqual(linkedRead, {});
    const dosRead = await readConfinedSlideAssets({
      anchor: winAnchor,
      relSegments: ["CON"],
      items: [{ name: "good.png", digest: goodDigest, exts: [".png"] }],
      maxSlideBytes: 1024 * 1024,
      maxAssets: 8,
      timeoutMs: 3_000,
    });
    assert.deepEqual(dosRead, {});
  } finally {
    await winAnchor?.close();
  }
});

test("slow image read exceeding completion drain is aborted so queued lightweight slides still publish in page order", async t => {
  const { runner, input } = await setup(t, "slide-assets");
  const slides = [];
  let abortedReads = 0;
  let readCalls = 0;
  const startedAt = Date.now();
  const result = await runner.generatePptx(input, {
    onSlide: frame => slides.push(frame),
    readAssets: ({ signal }) => {
      readCalls += 1;
      if (readCalls === 1) {
        return new Promise(resolve => {
          const onAbort = () => {
            abortedReads += 1;
            resolve(undefined);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(undefined);
    },
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.documentType, "pptx");
  assert.equal(abortedReads, 1, "stalled asset reader must be aborted when completion drain expires");
  assert.equal(slides.length, 5, "all queued slides (degraded slide 1 + subsequent lightweight slides) must publish in order");
  assert.deepEqual(slides.map(s => s.slideIndex), [0, 1, 2, 3, 4]);
  assert.equal(slides[0].assets, undefined);
  assert.equal(slides[4].assets, undefined);
  assert.equal(readCalls, 1, "aborted completion drain skips remaining asset reads while publishing queued slides");
  assert.ok(elapsed < 1_200, `completion must stay bounded, took ${elapsed}ms`);
});

test("task.completed locks terminal success even if child closes immediately, sends late task.cancelled, or onSlide throws/rejects", async t => {
  {
    const { runner, input } = await setup(t, "completed-immediate-eof");
    const slides = [];
    const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
  }
  {
    const { runner, input } = await setup(t, "completed-then-cancelled");
    const result = await runner.generatePptx(input, { onSlide() {} });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
  }
  {
    const { runner, input } = await setup(t, "slide-assets");
    let threw = 0;
    const result = await runner.generatePptx(input, {
      onSlide() {
        threw += 1;
        throw new Error("preview UI threw");
      },
    });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
    assert.ok(threw >= 1);
  }
  {
    const { runner, input } = await setup(t, "slide-assets");
    let rejected = 0;
    const result = await runner.generatePptx(input, {
      async onSlide() {
        rejected += 1;
        throw new Error("async preview UI rejection");
      },
    });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
    assert.ok(rejected >= 1);
  }
  {
    // R18 P1 & R19 P2-1: Malformed preview frames (non-array ops, empty svg, slide 0, out-of-range slide 201)
    // in the same stdout chunk as valid slides 2 & 3 + task.output + task.completed MUST be skipped without
    // poisoning `lastSlide` or failing generation.
    const { runner, input } = await setup(t, "malformed-preview");
    const slides = [];
    const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
    assert.deepEqual(slides, [
      { taskId: result.taskId, slideIndex: 1, phase: "ready", svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>\u4e2d\u6587</text></svg>' },
      { taskId: result.taskId, slideIndex: 2, phase: "ready", svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    ]);
  }
  {
    // R19 P1: A flood of 70 pre-ack `task.vibe_ops` preview frames BEFORE `task/invoke` ack MUST NOT
    // overflow `earlyEvents` or discard `task.output` + `task.completed`!
    const { runner, input } = await setup(t, "early-preview-flood");
    const result = await runner.generatePptx(input, { onSlide: () => {} });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
  }
  {
    // R20 P1: > 128 MiB of advisory `task.vibe_ops` previews before ack MUST NOT exhaust the critical
    // protocol stdout budget or prevent valid `task.output` + `task.completed` from succeeding!
    const { runner, input } = await setup(t, "preview-stdout-flood");
    const result = await runner.generatePptx(input, { onSlide: () => {} });
    assert.equal(result.documentType, "pptx");
    assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
  }
  {
    // R20 P2-1 & P2-2 & R21 P3: Rejected slides (4 x 3.1 MiB PNG + corrupt PNG) MUST NOT charge
    // `taskAssetBytes`, a SHA-256-matched 0-byte PNG file MUST emit `invalid-assets`, AND Slide 6's
    // 300 KiB valid PNG (> 182 KiB remainder that 4 x 3.1 MiB would leave!) MUST still be delivered!
    const { runner, input } = await setup(t, "rejected-asset-quota");
    const slides = [];
    const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
    assert.equal(result.documentType, "pptx");
    assert.equal(slides.length, 6);
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(slides[i], { taskId: result.taskId, slideIndex: i, reason: "invalid-assets", phase: "ready" });
    }
    assert.equal(slides[5].slideIndex, 5);
    assert.equal(slides[5].assets?.["medium.png"]?.mimeType, "image/png");
    assert.ok((slides[5].assets?.["medium.png"]?.data.length ?? 0) > 350_000);
  }
  {
    // R21 P2-1: Slides whose SVG exceeds Host's 1 MiB cap MUST NOT spend `taskAssetBytes` on their
    // 3 MiB external PNGs; Slide 5's 300 KiB valid PNG MUST still be delivered!
    const { runner, input } = await setup(t, "oversized-svg-quota");
    const slides = [];
    const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
    assert.equal(result.documentType, "pptx");
    assert.equal(slides.length, 5);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(slides[i], { taskId: result.taskId, slideIndex: i, reason: "svg-too-large", phase: "ready" });
    }
    assert.equal(slides[4].slideIndex, 4);
    assert.equal(slides[4].assets?.["medium.png"]?.mimeType, "image/png");
    assert.ok((slides[4].assets?.["medium.png"]?.data.length ?? 0) > 350_000);
  }
  {
    // R21 P2-2: Even when 4 valid 3 MiB PNGs fill the EXACT 12 MiB `maxTaskAssetBytes` budget
    // (`remainingTaskBytes === 0`), Slide 5's SHA-256-matched 0-byte empty file MUST STILL emit
    // `invalid-assets` rather than degrading to a missing-image SVG!
    const { runner, input } = await setup(t, "full-quota-empty-file");
    const slides = [];
    const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
    assert.equal(result.documentType, "pptx");
    assert.equal(slides.length, 5);
    for (let i = 0; i < 4; i++) {
      assert.equal(slides[i].assets?.["big.png"]?.mimeType, "image/png");
    }
    assert.deepEqual(slides[4], { taskId: result.taskId, slideIndex: 4, reason: "invalid-assets", phase: "ready" });
  }
});

test("only BYOK image requests get a longer blocking timeout, without mutating the runner", async t => {
  const { runner, input, readLog } = await setup(t, "success", { env: { OFFICE_CLI_RUNTIME_MODE: "custom" } });
  await runner.generateImage(input);
  await runner.generateDocument(input);
  assert.deepEqual((await readLog()).map(call => call.timeout), ["300", "300", undefined, undefined]);
  for (const env of [{ OFFICE_CLI_RUNTIME_MODE: "hosted" },
    { OFFICE_CLI_RUNTIME_MODE: "custom", OFFICE_CLI_LLM_TIMEOUT_SEC: "90" }]) {
    const run = await setup(t, "success", { env });
    await run.runner.generateImage(run.input);
    assert.equal((await run.readLog())[0].timeout, env.OFFICE_CLI_LLM_TIMEOUT_SEC);
  }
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

test("packaged PPT rejects an SVG-only bridge before dispatch but development still supports it", async t => {
  const packaged = await setup(t, "legacy-svg", { requireViteFreePresentation: true });
  await assert.rejects(packaged.runner.generatePptx(packaged.input), /Vite-free/);
  assert.deepEqual((await packaged.readLog()).map(item => item.request.method), ["capabilities/get"]);
  const dev = await setup(t, "legacy-svg");
  await dev.runner.generatePptx(dev.input);
});

test("missing specialist capabilities fail before dispatch", async t => {
  const { runner, input, readLog } = await setup(t, "unsupported");
  await assert.rejects(runner.generatePptx(input), /lacks svg-design\/v1/);
  await assert.rejects(runner.learnTemplate({ facts: {} }), /lacks template analysis/);
  assert.deepEqual((await readLog()).map(item => item.request.method), ["capabilities/get", "capabilities/get"]);
});

test("oversized >16 MiB task.vibe_ops batch is discarded without failing PPTX while oversized control frames still fail", async t => {
  const { runner, input } = await setup(t, "oversized-vibe-ops");
  const slides = [];
  const result = await runner.generatePptx(input, { onSlide: frame => slides.push(frame) });
  assert.equal(result.filePath, join(input.outputDir, "result.pptx"));
  assert.ok(
    slides.some(frame => frame.slideIndex === 18 && frame.svg?.includes("After Oversized Batch")),
    "expected normal slide after discarded >16 MiB preview batch to still be delivered",
  );

  for (const badScenario of ["oversized-output", "oversized-dup-params", "oversized-bad-brackets"]) {
    const { runner: badRunner, input: badInput } = await setup(t, badScenario);
    await assert.rejects(badRunner.generatePptx(badInput), /oversized OfficeCLI frame/);
  }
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
    ["early-exit", /exited before.*exit 7/],
    ["early-limit", /too much output before acknowledging/],
    ["question", /requested input during noninteractive/],
    ["failed", /generation failed/],
    ["hosted-exhausted", /^OfficeCLI generation failed during plan\. Hosted credits exhausted\. \(execution_failed, HTTP 402\)$/],
    ["mid-generation-exhausted", /^OfficeCLI generation failed during content\. Hosted credits exhausted\. \(llm_request_failed\)$/],
    ["research-failed", /^OfficeCLI generation failed during transport\. \(research_failed\)$/],
    ["render-failed", /^OfficeCLI generation failed during render\. \(worker_died\)$/],
    ["svg-host-failed", /^OfficeCLI generation failed during render\. \(svg_host_failed\)$/],
    ["unknown-failure", /^OfficeCLI generation failed\.$/],
    ["provider-missing", /Check your provider settings\. \(configuration_missing\)$/],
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

test("R50 P2-4: preview asset root anchor skips when onSlide is absent, degrades on bounded timeout, and aborts immediately on signal", async t => {
  // 1. Without `onSlide`, `openAnchor` MUST NEVER be called at all.
  {
    const { runner, input } = await setup(t);
    let anchorCalls = 0;
    const result = await runner.generatePptx(input, {
      openAnchor: async () => {
        anchorCalls += 1;
        return { rootPath: input.outputDir, close: async () => {} };
      },
    });
    assert.equal(result.documentType, "pptx");
    assert.equal(anchorCalls, 0);
  }

  // 2. With `onSlide` and a stalled `openAnchor`, preview init times out at `anchorInitTimeoutMs`,
  // degrades preview gracefully, still completes PPTX generation, and closes the late-resolving anchor.
  {
    const { runner, input } = await setup(t, "slide-assets");
    let resolveLateAnchor;
    let lateClosed = 0;
    const startedAt = Date.now();
    const result = await runner.generatePptx(input, {
      onSlide: () => {},
      anchorInitTimeoutMs: 40,
      openAnchor: () => new Promise(resolve => { resolveLateAnchor = resolve; }),
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.documentType, "pptx");
    assert.ok(elapsed < 1_500, `stalled preview anchor init must not block PPTX generation (took ${elapsed}ms)`);
    resolveLateAnchor?.({
      rootPath: input.outputDir,
      close: async () => { lateClosed += 1; },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(lateClosed, 1, "late-resolving preview anchor must be closed without leaking handles");
  }

  // 3. With `onSlide`, stalled `openAnchor`, and caller `AbortSignal`, abort rejects immediately
  // without waiting for `anchorInitTimeoutMs` and closes any late-resolving anchor.
  {
    const { runner, input } = await setup(t);
    const controller = new AbortController();
    let resolveLateAnchor;
    let lateClosed = 0;
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      runner.generatePptx(input, {
        onSlide: () => {},
        signal: controller.signal,
        anchorInitTimeoutMs: 10_000,
        openAnchor: () => new Promise(resolve => { resolveLateAnchor = resolve; }),
      }),
      { name: "AbortError" },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1_000, `abort during stalled anchor init must reject immediately (took ${elapsed}ms)`);
    resolveLateAnchor?.({
      rootPath: input.outputDir,
      close: async () => { lateClosed += 1; },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(lateClosed, 1, "late-resolving anchor after abort must be closed");
  }

  // 4. R51 P3: Exact handoff race — `openAnchor` resolves and `controller.abort()` fires in the
  // microtask window between `work` returning the anchor and `work.then()` executing -> anchor MUST still close!
  {
    const { runner, input } = await setup(t);
    const controller = new AbortController();
    let handoffClosed = 0;
    await assert.rejects(
      runner.generatePptx(input, {
        onSlide: () => {},
        signal: controller.signal,
        anchorInitTimeoutMs: 10_000,
        openAnchor: () => {
          const anchor = {
            rootPath: input.outputDir,
            close: async () => { handoffClosed += 1; },
          };
          const resolved = Promise.resolve(anchor);
          // Schedule abort right after `openAnchor` fulfills so it races with `work`'s return handoff.
          queueMicrotask(() => queueMicrotask(() => controller.abort()));
          return resolved;
        },
      }),
      { name: "AbortError" },
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(handoffClosed, 1, "anchor acquired right as abort fires must still be closed");
  }
});

test("forwards task.progress, reasoning_delta/scope, slide_state, heartbeat, and fast-mode task.vibe_outline", async t => {
  const { runner, input } = await setup(t, "progress-reasoning");
  const progress = [];
  const outlines = [];
  const result = await runner.generatePptx(input, {
    onProgress: event => progress.push(event),
    onOutline: outline => outlines.push(outline),
  });
  assert.equal(result.documentType, "pptx");
  assert.equal(outlines.length, 1);
  assert.deepEqual(outlines[0].slides, [
    { slide: 1, headline: "Patch 7.39 Overview" },
    { slide: 2, headline: "Hero Changes" },
  ]);
  assert.equal(progress.length, 4);
  assert.equal(progress[0].step, "brief");
  assert.equal(progress[0].content, "Writing the deck's design brief");
  assert.equal(progress[1].reasoningDelta, "Picking dark esports theme.");
  assert.deepEqual(progress[2].slideState, { slide: 1, state: "ready" });
  assert.equal(progress[2].reasoningScope, "Slide 1");
  assert.equal(progress[2].reasoningDelta, "Drafting hero deltas.");
  assert.equal(progress[3].heartbeat, true);
  assert.equal(progress[3].elapsedMs, 25000);
});
