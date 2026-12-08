const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { appendFileSync, symlinkSync, writeFileSync } = require("node:fs");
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

function frame(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

const reply = (id, result) => frame({ id, result });
const event = (id, type, payload, other) => frame({
  method: "event", params: { task_id: taskId, session_id: sessionId, request_id: id, type, payload, ...other },
});

function handle(request) {
  appendFileSync(logPath, `${JSON.stringify({ request, runtimeDir, pid: process.pid })}\n`);
  const { id, method, params } = request;
  switch (method) {
    case "capabilities/get":
      process.stdout.write(reply(id, {
        ...(scenario !== "unsupported" && {
          methods: ["capabilities/get", "pptx/analyze-template"],
          pptx_svg_design: { v1: true, backend: "svg-design", contract: "svg-design/v1" },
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
  const payload = { ops: [{ op: "slide.svg", slide: 1, svg }] };
  const early = scenario === "early-output";
  const success = Buffer.concat([
    ...(early || !ack ? [] : [ack]),
    event(id, "task.failed", {}, { task_id: "other-task" }),
    event(id, "task.failed", {}, { session_id: "other-session" }),
    event(id, "task.completed", {}, { request_id: "other-request" }),
    ...(type === "pptx" ? [
      event(id, "task.vibe_ops", payload),
      event(id, "task.vibe_ops", { ops: [...payload.ops, { op: "slide.end", slide: 1 }] }),
      event(id, "task.vibe_ops", { ops: [{ op: "slide.svg", slide: 3, svg: "<svg/>" }] }),
    ] : []),
    event(id, "task.output", {
      file_path: path, document_type: type, document_name: name, warnings: ["test warning", null],
      result: { password: secret, access_url: "https://example.invalid" },
    }),
    event(id, "task.completed", {}),
    ...(early ? [reply(id, { session_id: sessionId, task_id: taskId, status: "completed" })] : []),
  ]);
  const middle = type === "pptx" ? success.indexOf(Buffer.from("\u4e2d\u6587")) + 1 : 1;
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
