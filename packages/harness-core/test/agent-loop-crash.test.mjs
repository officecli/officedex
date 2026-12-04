import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as spillFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deriveModelMessages, projectUiTask } from "../src/projection.ts";
import { createSessionDisk } from "../src/session-disk.ts";
import { submitSessionInput } from "../src/session-input.ts";
import { SessionStore } from "../src/session-store.ts";
import { createSpillStore } from "../src/spill.ts";

const program = new URL("./fixtures/loop-process.mjs", import.meta.url);
const user = { role: "user", content: "Update the document." };

function fixture(t, sessionId) {
  const root = fs.mkdtempSync(join(tmpdir(), "officedex-v2-dev-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  store.append(sessionId, { type: "session.created", payload: { title: "Crash replay", folderId: "local" } });
  return {
    root, store, sessionDir: join(root, sessionId),
    read: () => store.read(sessionId),
    dispatches: () => fs.readFileSync(join(root, "dispatch.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)),
  };
}

async function withProcess(root, sessionId, run) {
  const child = fork(program, [root, sessionId], {
    execArgv: ["--experimental-strip-types"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(child, "close");
  async function receive(command) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error(`Timed out waiting for ${command ?? "opened"}`)), 10_000);
    try {
      const reply = Promise.race([
        once(child, "message", { signal: controller.signal }),
        closed.then(([code, signal]) => assert.fail(`Child exited before ${command ?? "opened"}: ${code ?? signal}`)),
      ]);
      if (command) child.send(command);
      const [message] = await reply;
      return message;
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
  async function kill() {
    assert.equal(child.kill("SIGKILL"), true);
    assert.deepEqual(await closed, [null, "SIGKILL"]);
  }
  try {
    assert.equal(await receive(), "opened");
    await run(receive, kill);
  } finally {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
    await closed;
  }
}

test("SIGKILL after a committed gate preserves approval and the completed spill on replay", async t => {
  const sessionId = "approval";
  const { root, store, sessionDir, read, dispatches } = fixture(t, sessionId);
  await withProcess(root, sessionId, async (request, kill) => {
    assert.equal(await request("start"), "gate");
    await kill();
  });

  const before = read();
  const gate = before.at(-1);
  assert.equal(gate.type, "gate.requested");
  const { gateId } = gate.payload;
  const result = before.find(event => event.type === "tool.result");
  assert.equal(result.payload.callId, "read");
  assert.equal(result.payload.spill, "spill/read.txt");
  const fullText = "source\n".repeat(5_000) + "end-of-source";
  assert.equal(await createSpillStore(sessionDir, spillFs).read("read", result.payload.spill), fullText);
  assert.ok(result.payload.text.length < 2_048);
  assert.match(result.payload.text, /^source\n/);
  assert.doesNotMatch(fs.readFileSync(join(sessionDir, "session.v1.jsonl"), "utf8"), /end-of-source/);

  const ui = projectUiTask(before);
  assert.equal(ui.status, "awaiting-review");
  assert.deepEqual(ui.question, {
    id: gateId, kind: "edit_review", text: "Apply this edit?", allowFreeform: false,
    options: [{ id: "approve", label: "Apply" }],
  });
  assert.deepEqual(ui.messages.map(message => message.text), [user.content, "Reading source.", "Applying edit."]);
  const context = [
    user,
    { role: "assistant", content: "Reading source.", calls: [{ callId: "read", name: "read", args: {} }] },
    { role: "tool", callId: "read", content: result.payload.text },
  ];
  assert.deepEqual(deriveModelMessages(before), context);
  const initialDispatches = [{ model: [user] }, { tool: "read" }, { model: context }];
  assert.deepEqual(dispatches(), initialDispatches);

  await withProcess(root, sessionId, async request => {
    assert.deepEqual(read(), before);
    assert.equal(await request("resume"), "gate");
    assert.deepEqual(read(), before);
    assert.deepEqual(dispatches(), initialDispatches);
    assert.equal(submitSessionInput(store, sessionId, {
      messageId: "approval-reply", text: "", gateId, optionId: "approve",
    }).kind, "accepted");
    const approved = read();
    assert.deepEqual(approved.slice(before.length).map(event => event.type), ["gate.resolved"]);
    assert.deepEqual(dispatches(), initialDispatches);
    assert.equal(await request("resume"), "completed");
  });

  const after = read();
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.filter(event => event.type === "gate.requested").length, 1);
  const finished = projectUiTask(after);
  assert.deepEqual([finished.status, finished.outcome, finished.question], ["done", "completed", null]);
  assert.equal(finished.messages.at(-1).text, "Edit finished.");
  const finishedContext = deriveModelMessages(after);
  assert.deepEqual(finishedContext.at(-1), { role: "assistant", content: "Edit finished." });
  const resumedContext = finishedContext.slice(0, -1);
  assert.deepEqual(resumedContext.slice(0, context.length), context);
  assert.ok(resumedContext.some(message => message.role === "user" && message.content === "approve"));
  assert.ok(resumedContext.some(message =>
    message.role === "tool" && message.callId === "edit" && message.content === "Edit applied."));
  assert.deepEqual(dispatches(), [...initialDispatches, { tool: "edit" }, { model: resumedContext }]);
});

test("SIGKILL during an edit leaves an uncertain call that explicit resume never dispatches again", async t => {
  const sessionId = "interrupted";
  const { root, read, dispatches } = fixture(t, sessionId);
  await withProcess(root, sessionId, async (request, kill) => {
    assert.equal(await request("start"), "tool-running");
    await kill();
  });

  const before = read();
  assert.equal(before.at(-1).type, "tool.call");
  assert.equal(before.at(-1).payload.callId, "edit");
  assert.ok(!before.some(event => event.type === "tool.result" || event.type === "turn.end"));
  const ui = projectUiTask(before);
  assert.equal(ui.status, "working");
  assert.equal(ui.question, null);
  assert.deepEqual(ui.messages.map(message => message.text), [user.content, "Applying edit."]);
  assert.deepEqual(deriveModelMessages(before), [user]);
  const initialDispatches = [{ model: [user] }, { tool: "edit" }];
  assert.deepEqual(dispatches(), initialDispatches);

  await withProcess(root, sessionId, async request => {
    assert.deepEqual(read(), before);
    assert.deepEqual(dispatches(), initialDispatches);
    assert.equal(await request("resume"), "failed");
  });

  const after = read();
  assert.deepEqual(after.slice(0, before.length), before);
  assert.deepEqual(after.slice(before.length).map(event => event.type), ["turn.resumed", "turn.end"]);
  assert.deepEqual(dispatches(), initialDispatches);
  const failed = projectUiTask(after);
  assert.deepEqual([failed.status, failed.outcome, failed.question], ["done", "failed", null]);
  assert.match(failed.error, /unknown outcome/i);
  assert.deepEqual(deriveModelMessages(after), [user]);
});
