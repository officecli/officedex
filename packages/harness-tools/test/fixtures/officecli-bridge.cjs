const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { appendFileSync, linkSync, mkdirSync, symlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const { CLI_SCENARIO: scenario, CLI_TEST_LOG: logPath, OFFICECLI_AGENT_RUNTIME_DIR: runtimeDir } = process.env;
const sessionId = "session-000001";
const taskId = "17188d9d-5ce9-4b38-a50d-b969079523b1";
const secret = "unexpected-provider-credential";
const question = { id: "question-1", question: "Who is this for?", allow_freeform: true };
const plan = { id: "plan-draft-1", plan_id: "draft", revision: 1, markdown: "# Proposed draft" };
const outline = { slides: [{ slide: 1, title: "Quarterly results" }] };
const outlineGate = { id: "pptx-outline-gate", kind: "pptx_outline_gate", options: [{ id: "approve" }] };
const outlineAnswer = JSON.stringify({ slides: [{ slide: 1, title: "Quarterly financial results" }] });
let input = Buffer.alloc(0);
let reviewing;
let liveAttempt;
let liveSeq = 0;

function frame(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

const reply = (id, result) => frame({ id, result });
const event = (id, type, payload, other) => {
  if (liveAttempt && type === "task.vibe_ops" && Array.isArray(payload.ops)) {
    payload = { ...payload, ops: payload.ops.map(op => op && ({
      ...op, taskId: liveAttempt.live_task_id, attemptId: liveAttempt.live_attempt_id,
      seq: ++liveSeq, liveProtocol: 2, ...(op.op === "slide.svg" && { revision: op.revision ?? 1 }),
    })) };
  }
  return frame({
    method: "event", params: { task_id: taskId, session_id: sessionId, request_id: id, type, payload, ...other },
  });
};

function handle(request) {
  appendFileSync(logPath, `${JSON.stringify({ request, runtimeDir, pid: process.pid, timeout: process.env.OFFICE_CLI_LLM_TIMEOUT_SEC })}\n`);
  const { id, method, params } = request;
  switch (method) {
    case "capabilities/get":
      process.stdout.write(reply(id, {
        ...(scenario !== "unsupported" && {
          methods: ["capabilities/get", "pptx/analyze-template"],
          live_stream: 2,
          pptx_svg_design: { v1: true, backend: "svg-design", contract: "svg-design/v1" },
          ...(scenario !== "legacy-svg" && { pptx_presentation_runtime: { ssr_bundle_v1: true, vite_free: true } }),
        }),
      }));
      return;
    case "pptx/analyze-template":
      process.stdout.write(reply(id, { handbook: { pages: params.facts.pages } }));
      return;
    case "session/open":
      if (scenario === "header-limit") process.stdout.write(Buffer.alloc(4096, "A"));
      else if (scenario === "frame-limit") process.stdout.write("Content-Length: 16777217\r\n\r\n");
      else if (scenario === "duplicate-length") process.stdout.write("Content-Length: 2\r\ncontent-length: 2\r\n\r\n{}");
      else if (scenario === "invalid-json") process.stdout.write("Content-Length: 3\r\n\r\nbad");
      else if (scenario === "invalid-utf8") {
        process.stdout.write(Buffer.concat([Buffer.from("Content-Length: 3\r\n\r\n\""), Buffer.from([0xff, 0x22])]));
      } else if (scenario === "rpc-error") {
        process.stderr.write(secret.repeat(1024));
        process.stdout.write(frame({ id, error: { code: -32000, message: secret, data: { code: "license_check_failed" } } }));
      } else if (scenario === "stderr-limit") {
        process.stderr.write(Buffer.alloc(16 * 1024 * 1024 + 1, "A"));
      } else if (scenario === "early-exit") {
        process.exit(7);
      } else process.stdout.write(reply(id, { id: sessionId }));
      return;
    case "task/cancel":
      assert.deepEqual(params, { task_id: taskId });
      process.stdout.write(reply(id, { status: "cancelled" }));
      return;
    case "task/respond": {
      assert.ok(reviewing);
      const { id: invokeId, type, out } = reviewing;
      const accepted = reply(id, { accepted: true, task_id: taskId });
      if (params.question_id === question.id) {
        assert.deepEqual(params, { task_id: taskId, question_id: question.id, answer: "Board members" });
        // A second gate can arrive before the first response is acknowledged.
        const review = type === "pptx" ? [
          event(invokeId, "task.vibe_outline", { outline }),
          event(invokeId, "task.question", outlineGate),
        ] : [event(invokeId, "task.plan", plan)];
        process.stdout.write(Buffer.concat([...review, accepted]));
      } else {
        assert.deepEqual(params, {
          task_id: taskId, question_id: type === "pptx" ? outlineGate.id : plan.id, option_id: "approve",
          ...(type === "pptx" && { answer: outlineAnswer }),
        });
        reviewing = undefined;
        process.stdout.write(accepted);
        complete(invokeId, type, out);
      }
      return;
    }
    case "task/invoke":
      break;
    default:
      throw new Error(`Unexpected RPC method ${method}`);
  }

  assert.equal(params.session_id, sessionId);
  liveAttempt = params.metadata?.live_task_id && params.metadata?.live_attempt_id ? params.metadata : undefined;
  liveSeq = 0;
  assert.equal(params.tool, "office.generate");
  assert.equal(params.interactive, scenario === "review" || params.args.generation_mode === "plan");
  assert.equal(params.output_format, "bundle");
  const { document_type: type, out } = params.args;
  assert.equal(params.args.publish, false);
  if (scenario === "review") {
    reviewing = { id, type, out };
    const prompt = { ...question, ...(type === "pptx" && { kind: "pptx_brief" }) };
    const wait = reply(id, { session_id: sessionId, task_id: taskId, status: "waiting_input" });
    process.stdout.write(Buffer.concat([
      event(id, "task.question", prompt, { session_id: "other-session" }),
      event(id, "task.question", prompt), wait, event(id, "task.question", prompt),
    ]));
    return;
  }
  const ack = reply(id, { session_id: sessionId, task_id: taskId, status: "running" });
  if (scenario === "early-limit") {
    const notification = event(id, "task.output", {});
    process.stdout.write(Buffer.concat(Array(65).fill(notification)));
    return;
  }
  if (scenario === "hang") {
    const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    appendFileSync(logPath, `${JSON.stringify({ descendant: descendant.pid })}\n`);
    process.stdout.write(Buffer.concat([ack, event(id, "task.vibe_ops", {
      ops: [{ op: "slide.svg", slide: 1, svg: "<svg/>" }],
    })]));
    return;
  }
  if (scenario === "template-content-validation") {
    process.stdout.write(Buffer.concat([ack, event(id, "task.failed", {
      code: "content_validation", retryable: true,
      message: `PPTX content validation: requested exactly 3 slides, exported 1 (${secret})`,
    })]));
    return;
  }
  if (scenario === "hosted-exhausted") {
    process.stdout.write(Buffer.concat([ack, event(id, "task.failed", {
      stage: "plan", code: "execution_failed", http_status: 402, message: `Anonymous credits exhausted. ${secret}`,
    })]));
    return;
  }
  if (["render-failed", "svg-host-failed", "unknown-failure", "provider-missing", "research-failed", "mid-generation-exhausted"].includes(scenario)) {
    const payload = {
      "research-failed": { stage: "transport", code: "research_failed" },
      "mid-generation-exhausted": { stage: "content", code: "llm_request_failed", message: `content generation failed: hosted_credit_exhausted ${secret}` },
      "render-failed": { stage: "render", code: "worker_died" },
      "svg-host-failed": { stage: "render", code: "svg_host_failed" },
      "unknown-failure": { stage: secret, code: secret },
      "provider-missing": { code: "configuration_missing" },
    }[scenario];
    process.stdout.write(Buffer.concat([ack, event(id, "task.failed", { message: secret, ...payload })]));
    return;
  }
  if (scenario === "template-export-failed") {
    process.stdout.write(Buffer.concat([ack,
      event(id, "task.progress", { content: "Writing text into cloned template pages", error: secret }),
      event(id, "task.progress", { content: secret, status: "failed" }),
      event(id, "task.failed", { code: secret, message: secret }),
    ]));
    return;
  }
  if (scenario === "question" || scenario === "failed" || scenario === "cancelled" || scenario === "missing-output") {
    const type = {
      question: "task.question", failed: "task.failed", cancelled: "task.cancelled", "missing-output": "task.completed",
    }[scenario];
    process.stdout.write(Buffer.concat([ack, event(id, type, { message: secret })]));
    return;
  }

  if (scenario === "image-history" && params.args.prompt === "Fail this edit") {
    process.stdout.write(Buffer.concat([ack, event(id, "task.failed", { message: "fixture failure" })]));
    return;
  }
  complete(id, type, out, ack);
}

function complete(id, type, out, ack) {
  const ext = type === "img" ? "webp" : type;
  const name = `result.${ext}`;
  let path = join(out, name);
  if (scenario === "outside" || scenario === "symlink") {
    const outside = join(out, "..", name);
    writeFileSync(outside, "artifact");
    if (scenario === "symlink") symlinkSync(outside, path);
    else path = outside;
  } else if (scenario === "wrong-extension") {
    path = join(out, "result.exe");
    writeFileSync(path, "artifact");
  } else if (scenario !== "missing") {
    writeFileSync(path, scenario === "image-history"
      ? Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64") : "artifact");
  }
  const svg = "<svg><text>\u4e2d\u6587</text></svg>";
  if (scenario === "early-preview-flood" && type === "pptx") {
    // Emit 70 malformed preview frames BEFORE task/invoke ack, followed by task.output + task.completed + ack!
    const badFrames = Array.from({ length: 70 }, () => event(id, "task.vibe_ops", { ops: "bad" }));
    const outEvent = event(id, "task.output", { document_type: "pptx", document_name: name, file_path: path });
    const doneEvent = event(id, "task.completed", {});
    process.stdout.write(Buffer.concat([...badFrames, outEvent, doneEvent, ack]));
    return;
  }
  if (scenario === "preview-stdout-flood" && type === "pptx") {
    // Emit > 128 MiB (20 x 7 MiB = 140 MiB) of advisory task.vibe_ops frames BEFORE ack,
    // followed by valid task.output + task.completed + ack. Preview budget MUST NOT abort PPTX delivery!
    const bigPad = "a".repeat(7 * 1024 * 1024);
    const bigPreview = event(id, "task.vibe_ops", { ops: [{ op: "slide.svg", slide: 1, svg: `<svg><!--${bigPad}--></svg>` }] });
    for (let i = 0; i < 20; i++) process.stdout.write(bigPreview);
    const outEvent = event(id, "task.output", { document_type: "pptx", document_name: name, file_path: path });
    const doneEvent = event(id, "task.completed", {});
    process.stdout.write(Buffer.concat([outEvent, doneEvent, ack]));
    return;
  }
  if (scenario === "rejected-asset-quota" && type === "pptx") {
    // Build a valid ~3.1 MiB PNG AND a valid ~300 KiB PNG (> 182 KiB remainder after 4 x 3.1 MiB)
    // so if 4 rejected slides erroneously charged `taskAssetBytes`, Slide 6's 300 KiB PNG would fail!
    const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const makeChunk = (chunkType, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const body = Buffer.concat([Buffer.from(chunkType, "ascii"), data]);
      let c = 0xffffffff;
      for (let i = 0; i < body.length; i++) {
        c ^= body[i];
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, body, crc]);
    };
    const makePaddedPng = padLen => {
      const textData = Buffer.concat([Buffer.from("Note\0", "latin1"), Buffer.alloc(padLen, 0x41)]);
      return Buffer.concat([tinyPng.subarray(0, -12), makeChunk("tEXt", textData), tinyPng.subarray(-12)]);
    };
    const bigValidPng = makePaddedPng(3_100_000);
    const mediumValidPng = makePaddedPng(300_000);
    const corruptBytes = Buffer.from("corrupt");
    const emptyBytes = Buffer.alloc(0);
    const bigDigest = createHash("sha256").update(bigValidPng).digest("hex");
    const mediumDigest = createHash("sha256").update(mediumValidPng).digest("hex");
    const corruptDigest = createHash("sha256").update(corruptBytes).digest("hex");
    const emptyDigest = createHash("sha256").update(emptyBytes).digest("hex");
    const assetsDir = join(out, ".mop-assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, `${bigDigest}.png`), bigValidPng);
    writeFileSync(join(assetsDir, `${mediumDigest}.png`), mediumValidPng);
    writeFileSync(join(assetsDir, `${corruptDigest}.png`), corruptBytes);
    writeFileSync(join(assetsDir, `${emptyDigest}.png`), emptyBytes);
    const ops = [
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir }] }),
      ...[1, 2, 3, 4].map(slideNum => event(id, "task.vibe_ops", {
        ops: [{
          op: "slide.svg",
          slide: slideNum,
          svg: '<svg><image href="big.png"/><image href="corrupt.png"/></svg>',
          assets: [
            { name: "big.png", digest: bigDigest, mimeType: "image/png" },
            { name: "corrupt.png", digest: corruptDigest, mimeType: "image/png" },
          ],
        }],
      })),
      event(id, "task.vibe_ops", {
        ops: [{
          op: "slide.svg",
          slide: 5,
          svg: '<svg><image href="empty.png"/></svg>',
          assets: [{ name: "empty.png", digest: emptyDigest, mimeType: "image/png" }],
        }],
      }),
      event(id, "task.vibe_ops", {
        ops: [{
          op: "slide.svg",
          slide: 6,
          svg: '<svg><image href="medium.png"/></svg>',
          assets: [{ name: "medium.png", digest: mediumDigest, mimeType: "image/png" }],
        }],
      }),
    ];
    const outEvent = event(id, "task.output", { document_type: "pptx", document_name: name, file_path: path });
    const doneEvent = event(id, "task.completed", {});
    process.stdout.write(Buffer.concat([ack, ...ops]));
    setTimeout(() => process.stdout.write(Buffer.concat([outEvent, doneEvent])), 600);
    return;
  }
  if ((scenario === "oversized-svg-quota" || scenario === "full-quota-empty-file") && type === "pptx") {
    const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const makeChunk = (chunkType, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const body = Buffer.concat([Buffer.from(chunkType, "ascii"), data]);
      let c = 0xffffffff;
      for (let i = 0; i < body.length; i++) {
        c ^= body[i];
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, body, crc]);
    };
    const makeExactSizePng = targetBytes => {
      const overhead = tinyPng.length + 12 + 5; // tEXt chunk header/crc + "Note\0"
      const textData = Buffer.concat([Buffer.from("Note\0", "latin1"), Buffer.alloc(targetBytes - overhead, 0x41)]);
      return Buffer.concat([tinyPng.subarray(0, -12), makeChunk("tEXt", textData), tinyPng.subarray(-12)]);
    };
    const exact3MiBPng = makeExactSizePng(3 * 1024 * 1024);
    const mediumPng = makeExactSizePng(300_000);
    const emptyBytes = Buffer.alloc(0);
    const bigDigest = createHash("sha256").update(exact3MiBPng).digest("hex");
    const mediumDigest = createHash("sha256").update(mediumPng).digest("hex");
    const emptyDigest = createHash("sha256").update(emptyBytes).digest("hex");
    const assetsDir = join(out, ".mop-assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, `${bigDigest}.png`), exact3MiBPng);
    writeFileSync(join(assetsDir, `${mediumDigest}.png`), mediumPng);
    writeFileSync(join(assetsDir, `${emptyDigest}.png`), emptyBytes);
    const oversizedSvg = `<svg><!--${"x".repeat(1024 * 1024 + 64)}--><image href="big.png"/></svg>`;
    const ops = [
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir }] }),
      ...[1, 2, 3, 4].map(slideNum => event(id, "task.vibe_ops", {
        ops: [{
          op: "slide.svg",
          slide: slideNum,
          svg: scenario === "oversized-svg-quota" ? oversizedSvg : '<svg><image href="big.png"/></svg>',
          assets: [{ name: "big.png", digest: bigDigest, mimeType: "image/png" }],
        }],
      })),
      event(id, "task.vibe_ops", {
        ops: [{
          op: "slide.svg",
          slide: 5,
          svg: scenario === "oversized-svg-quota" ? '<svg><image href="medium.png"/></svg>' : '<svg><image href="empty.png"/></svg>',
          assets: [{
            name: scenario === "oversized-svg-quota" ? "medium.png" : "empty.png",
            digest: scenario === "oversized-svg-quota" ? mediumDigest : emptyDigest,
            mimeType: "image/png",
          }],
        }],
      }),
    ];
    const outEvent = event(id, "task.output", { document_type: "pptx", document_name: name, file_path: path });
    const doneEvent = event(id, "task.completed", {});
    process.stdout.write(Buffer.concat([ack, ...ops]));
    setTimeout(() => process.stdout.write(Buffer.concat([outEvent, doneEvent])), 600);
    return;
  }
  let slideEvents;
  if (scenario === "malformed-preview" && type === "pptx") {
    // Emit malformed preview frames (non-array ops, empty svg, slide 0, and out-of-range slide 201)
    // in the SAME stdout chunk right before valid slides 2 and 3, task.output, and task.completed.
    slideEvents = [
      event(id, "task.vibe_ops", { ops: "not-an-array" }),
      event(id, "task.vibe_ops", { ops: [null, { op: "slide.svg", slide: 1, svg: "" }, { op: "slide.svg", slide: 0, svg: "<svg/>" }, { op: "slide.svg", slide: 201, svg: "<svg/>" }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "slide.svg", slide: 2, svg }, { op: "slide.svg", slide: 3, svg: "<svg/>" }] }),
    ];
  } else if ((scenario === "slide-assets" || scenario === "completed-immediate-eof" || scenario === "completed-then-cancelled") && type === "pptx") {
    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const pngDigest = createHash("sha256").update(pngBytes).digest("hex");
    const fakeBytes = Buffer.from("not-a-real-png");
    const fakeDigest = createHash("sha256").update(fakeBytes).digest("hex");
    const outsideBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])]);
    const outsideDigest = createHash("sha256").update(outsideBytes).digest("hex");
    // Distinct valid 2x1 PNG for hardlink rejection test (nlink === 2).
    const hardlinkBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAABeK7cBAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=", "base64");
    const hardlinkDigest = createHash("sha256").update(hardlinkBytes).digest("hex");
    const assetsDir = join(out, ".mop-assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, `${pngDigest}.png`), pngBytes);
    writeFileSync(join(assetsDir, `${fakeDigest}.png`), fakeBytes);
    const outsideDir = join(out, "..", "outside-assets");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, `${outsideDigest}.png`);
    writeFileSync(outsideFile, outsideBytes);
    const hardlinkOutside = join(outsideDir, `${hardlinkDigest}.png`);
    writeFileSync(hardlinkOutside, hardlinkBytes);
    if (process.platform !== "win32") {
      try { linkSync(hardlinkOutside, join(assetsDir, `${hardlinkDigest}.png`)); } catch {}
    }
    symlinkSync(outsideFile, join(assetsDir, "symlink.png"));
    symlinkSync(outsideFile, join(assetsDir, `${outsideDigest}.jpg`));
    const symlinkDir = join(out, ".mop-assets-link");
    symlinkSync(outsideDir, symlinkDir);
    const fifoDigest = "b".repeat(64);
    if (process.platform !== "win32") {
      try {
        require("node:child_process").execFileSync("mkfifo", [join(assetsDir, `${fifoDigest}.png`)]);
      } catch {}
    }
    slideEvents = [
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir }] }),
      event(id, "task.vibe_ops", { ops: [{
        op: "slide.svg", slide: 1, svg: '<svg><image href="good.png"/><image href="link.jpg"/><image href="hardlink.png"/><image href="fifo.png"/></svg>',
        assets: [
          { name: "good.png", digest: pngDigest, mimeType: "image/png" },
          { name: "link.jpg", digest: outsideDigest, mimeType: "image/jpeg" },
          { name: "hardlink.png", digest: hardlinkDigest, mimeType: "image/png" },
          { name: "fifo.png", digest: fifoDigest, mimeType: "image/png" },
        ],
      }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir: outsideDir }] }),
      event(id, "task.vibe_ops", { ops: [{
        op: "slide.svg", slide: 2, svg: '<svg><image href="escaped.png"/></svg>',
        assets: [{ name: "escaped.png", digest: outsideDigest, mimeType: "image/png" }],
      }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir: symlinkDir }] }),
      event(id, "task.vibe_ops", { ops: [{
        op: "slide.svg", slide: 3, svg: '<svg><image href="symdir.png"/></svg>',
        assets: [{ name: "symdir.png", digest: outsideDigest, mimeType: "image/png" }],
      }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir }] }),
      event(id, "task.vibe_ops", { ops: [{
        op: "slide.svg", slide: 4, svg: '<svg><text>Keep</text><image href="fake.png"/></svg>',
        assets: [{ name: "fake.png", digest: fakeDigest, mimeType: "image/png" }],
      }] }),
      // R49 P2-1: Stripped inert `<image>` referencing corrupt `fake.png` MUST NOT read/fail the slide!
      event(id, "task.vibe_ops", { ops: [{
        op: "slide.svg", slide: 5,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata"><rect x="10" y="10" width="100" height="100"/><image xlink:href="fake.png" x="10" y="10" width="50" height="50"/></svg>',
        assets: [{ name: "fake.png", digest: fakeDigest, mimeType: "image/png" }],
      }] }),
    ];
  } else if (type === "pptx" && scenario === "oversized-vibe-ops") {
    // Pack 18 valid slides (~0.95 MiB each -> ~17.1 MiB single task.vibe_ops frame > 16 MiB MAX_FRAME)
    // with 4 KiB leading whitespace and `payload` serialized BEFORE `type` & `method` (proving layout
    // independence), followed by a normal lightweight slide + task.output + task.completed.
    const bigSlideSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>${"A".repeat(950_000)}</text></svg>`;
    const ops = Array.from({ length: 18 }, (_, i) => ({ op: "slide.svg", slide: i + 1, svg: bigSlideSvg }));
    const body = Buffer.from(
      `${" ".repeat(4096)}${JSON.stringify({
        params: {
          payload: { ops },
          task_id: taskId,
          session_id: sessionId,
          request_id: id,
          type: "task.vibe_ops",
        },
        method: "event",
        jsonrpc: "2.0",
      })}`,
      "utf8",
    );
    const oversizedPreview = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
    slideEvents = [
      oversizedPreview,
      event(id, "task.vibe_ops", { ops: [{ op: "slide.svg", slide: 19, svg: "<svg><text>After Oversized Batch</text></svg>" }] }),
    ];
  } else if (type === "pptx" && scenario === "oversized-dup-params") {
    // Duplicate `params` where the 2nd object omits `type` MUST be rejected as fatal.
    const filler = "A".repeat(16 * 1024 * 1024 + 4096);
    const body = Buffer.from(
      `{"jsonrpc":"2.0","method":"event","params":{"type":"task.vibe_ops","payload":{"ops":[]}},"params":{"payload":{"blob":"${filler}"}}}`,
      "utf8",
    );
    process.stdout.write(Buffer.concat([ack, Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    return;
  } else if (type === "pptx" && scenario === "oversized-bad-brackets") {
    // Mismatched nested brackets `[}` inside an oversized >16 MiB frame MUST be rejected as fatal.
    const filler = "A".repeat(16 * 1024 * 1024 + 4096);
    const body = Buffer.from(
      `{"jsonrpc":"2.0","method":"event","params":{"type":"task.vibe_ops","payload":{"ops":["${filler}"}}}}`,
      "utf8",
    );
    process.stdout.write(Buffer.concat([ack, Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    return;
  } else if (type === "pptx" && scenario === "oversized-output") {
    // Oversized non-preview control frame (> 16 MiB task.output) MUST still be rejected as fatal,
    // even if its payload embeds a decoy `"type":"task.vibe_ops"` string.
    const hugeOutput = event(id, "task.output", {
      file_path: path,
      document_type: type,
      document_name: name,
      warnings: [`${"X".repeat(16 * 1024 * 1024 + 4096)} "type":"task.vibe_ops"`],
    });
    process.stdout.write(Buffer.concat([ack, hugeOutput, event(id, "task.completed", {})]));
    return;
  } else if (type === "pptx") {
    const payload = { ops: [{ op: "slide.svg", slide: 1, svg }] };
    slideEvents = [
      event(id, "task.vibe_ops", payload),
      event(id, "task.vibe_ops", { ops: [...payload.ops, { op: "slide.end", slide: 1 }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "slide.svg", slide: 3, svg: "<svg/>" }] }),
    ];
  } else {
    slideEvents = [];
  }
  const early = scenario === "early-output";
  const progressEvents = scenario === "progress-reasoning" ? [
    event(id, "task.progress", {
      step: "brief",
      status: "running",
      content: "Writing the deck's design brief",
    }),
    event(id, "task.progress", {
      step: "brief",
      status: "running",
      reasoning_delta: "Picking dark esports theme.",
    }),
    event(id, "task.vibe_outline", {
      outline: {
        slides: [
          { slide: 1, headline: "Patch 7.39 Overview" },
          { slide: 2, headline: "Hero Changes" },
        ],
      },
    }),
    event(id, "task.progress", {
      step: "expand",
      status: "running",
      content: "Slide 1 content ready",
      slide_state: { slide: 1, state: "ready" },
      reasoning_delta: "Drafting hero deltas.",
      reasoning_scope: "Slide 1",
    }),
    event(id, "task.progress", {
      step: "expand",
      status: "running",
      heartbeat: true,
      elapsed_ms: 25000,
      content: "Still waiting on image provider (asset 1/2, elapsed 25s)",
    }),
  ] : [];
  const success = Buffer.concat([
    ...(early || !ack ? [] : [ack]),
    event(id, "task.failed", {}, { task_id: "other-task" }),
    event(id, "task.failed", {}, { session_id: "other-session" }),
    event(id, "task.completed", {}, { request_id: "other-request" }),
    ...progressEvents,
    ...slideEvents,
    event(id, "task.output", {
      file_path: path, document_type: type, document_name: name, warnings: ["test warning", null],
      result: { password: secret, access_url: "https://example.invalid" },
    }),
    event(id, "task.completed", {}),
    ...(scenario === "completed-then-cancelled" ? [event(id, "task.cancelled", {})] : []),
    ...(early ? [reply(id, { session_id: sessionId, task_id: taskId, status: "completed" })] : []),
  ]);
  if (scenario === "completed-immediate-eof") {
    process.stdout.write(success, () => process.exit(0));
    return;
  }
  const utf8Split = success.indexOf(Buffer.from("\u4e2d\u6587"));
  const middle = type === "pptx" && utf8Split > 0 ? utf8Split + 1 : 1;
  process.stdout.write(success.subarray(0, 1));
  setTimeout(() => {
    process.stdout.write(success.subarray(1, middle));
    setTimeout(() => process.stdout.write(success.subarray(middle)), 10);
  }, 10);
}

process.stdin.on("data", chunk => {
  input = Buffer.concat([input, chunk]);
  while (true) {
    const end = input.indexOf("\r\n\r\n");
    if (end < 0) return;
    const size = Number(input.toString("ascii", 0, end).split(":")[1]);
    if (input.length < end + 4 + size) return;
    const request = JSON.parse(input.toString("utf8", end + 4, end + 4 + size));
    input = input.subarray(end + 4 + size);
    handle(request);
  }
});
