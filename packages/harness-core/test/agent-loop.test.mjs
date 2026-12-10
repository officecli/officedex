import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentLoop } from "../src/agent-loop.ts";
import { deriveModelMessages, projectUiTask } from "../src/projection.ts";
import { submitSessionInput } from "../src/session-input.ts";
import { SessionStore } from "../src/session-store.ts";
import { waterfall } from "../src/waterfall.ts";
import { createSessionAgent } from "../src/session-agent.ts";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(services) {
  let data = new Uint8Array();
  const store = new SessionStore({ withLock: (_id, work) => work({
    read: () => data, append: chunk => { data = Buffer.concat([data, chunk]); }, sync() {},
  }) });
  store.append("s", { type: "session.created", payload: { title: "test", folderId: "local" } });
  const open = () => new AgentLoop(store, "s", { tools: new Map(), prepareContext: async e => deriveModelMessages(e),
    storeResult: (_session, _id, text) => ({ text }), ...services });
  const loop = open();
  submitSessionInput(store, "s", { messageId: "m", text: "first" });
  const start = () => loop.start("t", () => "docx");
  return { loop, store, open, start, read: () => store.read("s") };
}
const call = (callId, name) => ({ callId, name, args: {} });

test("thrown errors are journaled without a redundant Error prefix", async () => {
  let step = 0;
  const { start, read } = fixture({
    tools: new Map([["read", { async execute() { throw new Error("File is unavailable"); } }]]),
    async model(messages) {
      if (!step++) return { text: "", calls: [call("c", "read")] };
      assert.equal(messages.at(-1).content, "File is unavailable");
      throw new Error("Model could not continue");
    },
  });
  assert.equal(await start(), "failed");
  const result = read().find(event => event.type === "tool.result");
  assert.equal(result.payload.failed, true);
  assert.equal(result.payload.text, "File is unavailable");
  assert.equal(read().at(-1).type, "turn.end");
  assert.equal(read().at(-1).payload.error, "Model could not continue");
});

test("all six waterfalls surround a claimed model/tool round including one explicitly retried request", async () => {
  const order = [];
  const stages = ["agent/pre-step", "agent/request", "agent/request-error", "tools/pre-execute", "tools/execute", "tools/post-execute"];
  const hooks = Object.fromEntries(stages.map(name => [name, [async (_ctx, next) => {
    order.push(name);
    const value = await next();
    return name === "agent/request-error" ? "retry" : value;
  }]]));
  let requests = 0;
  const { start, read } = fixture({ hooks, tools: new Map([["read", { execute: async () => ({ text: "value" }) }]]),
    model: async messages => {
      assert.ok(read().some(e => e.type === "turn.start"));
      if (++requests === 1) throw new Error("temporary");
      if (requests === 2) return { text: "", calls: [call("c", "read")] };
      assert.deepEqual(messages.at(-1), { role: "tool", callId: "c", content: "value" });
      return { text: "done" };
    } });
  assert.equal(await start(), "completed");
  assert.deepEqual(order, [stages[0], stages[1], stages[2], stages[1], ...stages.slice(3), ...stages.slice(0, 2)]);
  assert.equal(read().find(e => e.type === "assistant.attempt").payload.outcome, "retry");
});

test("parallel-safe readers overlap, a writer is a barrier for readers on either side", { timeout: 3000 }, async () => {
  const active = new Set();
  const log = [];
  const together = deferred();
  function tool(parallelSafe) {
    return { parallelSafe, async execute(call) {
      active.add(call.callId);
      log.push([...active]);
      if (call.callId === "b") together.resolve();
      if (call.callId === "a") await together.promise;
      active.delete(call.callId);
      return { text: call.callId };
    } };
  }
  let n = 0;
  const { start } = fixture({ tools: new Map([["r", tool(true)], ["w", tool(false)]]),
    model: async () => n++ ? { text: "done" } : { text: "", calls: [call("a","r"), call("b","r"), call("c","w"), call("d","r")] } });
  assert.equal(await start(), "completed");
  assert.deepEqual(log, [["a"], ["a", "b"], ["c"], ["d"]]);
});

test("a correction during context preparation restarts the step with the new journal", async () => {
  const preparing = deferred(), resume = deferred();
  let attempts = 0;
  const { loop, start, read } = fixture({
    async prepareContext(events) {
      if (attempts++ === 0) {
        preparing.resolve();
        await resume.promise;
        throw new Error("Session revision conflict");
      }
      return deriveModelMessages(events);
    },
    async model(messages) {
      assert.equal(messages.at(-1).content, "Only include ranked changes");
      return { text: "Updated summary" };
    },
  });
  const running = start();
  await preparing.promise;
  loop.intervene("t", "Only include ranked changes");
  resume.resolve();
  assert.equal(await running, "completed");
  assert.equal(projectUiTask(read()).updatedRequirement, "Only include ranked changes");
});

test("pause retains an in-flight answer and intervention gets the next model turn", async () => {
  const started = deferred(), response = deferred();
  const requests = [];
  const { loop, start, read } = fixture({ model: async messages => {
    requests.push(messages);
    if (requests.length === 1) { started.resolve(); return response.promise; }
    return { text: "revised" };
  } });
  const running = start();
  await started.promise;
  loop.intervene("t", "use the updated title");
  loop.pause("t");
  response.resolve({ text: "initial answer" });
  assert.equal(await running, "paused");
  assert.equal(projectUiTask(read()).status, "paused");
  assert.equal(await loop.resume("t"), "completed");
  assert.equal(requests.length, 2);
  assert.ok(requests[1].some(m => m.role === "user" && m.content === "use the updated title"));
  assert.ok(projectUiTask(read()).messages.some(m => m.role === "user" && m.text === "use the updated title"));
});

test("cancel aborts an outstanding request and discards its late completion", async () => {
  const started = deferred(), response = deferred();
  const { start, loop, read } = fixture({ model: async (_messages, { signal }) => {
    started.resolve(signal); return response.promise;
  } });
  const running = start();
  const signal = await started.promise;
  loop.cancel("t");
  assert.ok(signal.aborted);
  response.resolve({ text: "late" });
  assert.equal(await running, "stopped");
  assert.deepEqual(read().filter(e => e.type === "assistant.message"), []);
  assert.equal(projectUiTask(read()).outcome, "stopped");
});

for (const answer of ["approve", "decline"]) {
  test(`gate survives reopen and honors ${answer} before writing`, async () => {
    let writes = 0;
    const { start, store, open, read } = fixture({
      tools: new Map([["edit", {
        approval: () => ({ kind: "edit_review", approveOption: "approve", question: {
          id: "q", text: "Apply?", allowFreeform: false,
          options: ["approve", "decline"].map(id => ({ id, label: id })),
        } }),
        execute: async () => { writes++; return { text: "saved" }; },
      }]]),
      model: async messages => messages.at(-1).role === "tool" || messages.some(m => m.role === "tool") ?
        { text: "done" } : { text: "", calls: [call("edit-1", "edit")] },
    });
    assert.equal(await start(), "gate");
    const reopened = open();
    assert.equal(await reopened.resume("t"), "gate");
    assert.equal(writes, 0);
    const gate = projectUiTask(read()).question;
    submitSessionInput(store, "s", { messageId: "reply", gateId: gate.id, text: "", optionId: answer });
    assert.equal(await reopened.resume("t"), answer === "approve" ? "completed" : "rejected");
    assert.equal(writes, answer === "approve" ? 1 : 0);
  });
}

test("waterfall rejects a spent continuation without calling the provider twice", async () => {
  let count = 0;
  await assert.rejects(waterfall([async (_ctx, next) => { await next(); return next(); }], {}, async () => ++count), /already used/);
  assert.equal(count, 1);
});

test("a user correction during a request supersedes its proposed write", async () => {
  const started = deferred(), response = deferred();
  let writes = 0;
  let requests = 0;
  const { start, loop } = fixture({
    tools: new Map([["edit", { execute: async () => { writes++; return { text: "saved" }; } }]]),
    model: async messages => {
      if (++requests === 1) { started.resolve(); return response.promise; }
      assert.ok(messages.some(m => m.role === "user" && m.content === "read only"));
      return { text: "read only" };
    },
  });
  const running = start();
  await started.promise;
  loop.intervene("t", "read only");
  response.resolve({ text: "", calls: [call("c", "edit")] });
  assert.equal(await running, "completed");
  assert.equal(writes, 0);
  assert.equal(requests, 2);
});

test("session agent persists compaction before contacting the provider; an impossible input budget prevents dispatch", async () => {
  const { store, read } = fixture({});
  store.append("s", { type: "system.message", payload: { text: "Keep formulas." } });
  store.append("s", { type: "turn.start", payload: { messageId: "m", turnId: "previous" } });
  store.append("s", { type: "assistant.message", payload: { turnId: "previous", text: "old".repeat(900) } });
  store.append("s", { type: "turn.end", payload: { turnId: "previous", outcome: "completed" } });
  const requests = [];
  const make = tokenBudget => createSessionAgent(store, "s", {
    tools: new Map(), async model(messages) {
      assert.ok(read().some(e => e.type === "compaction.applied"));
      requests.push(messages);
      return { text: "done" };
    },
  }, { compaction: { tokenBudget, keepRecentTurns: 1 }, spill: { prepare() { throw new Error("unexpected"); } } });
  const agent = make(160);
  submitSessionInput(store, "s", { messageId: "m2", text: "next request" });
  assert.equal(await agent.start("next", () => "docx"), "completed");
  assert.equal(requests[0][0].content, "Keep formulas.");
  const small = make(2);
  submitSessionInput(store, "s", { messageId: "m3", text: "last request" });
  assert.equal(await small.start("last", () => "docx"), "failed");
  assert.equal(requests.length, 1);
  assert.match(projectUiTask(read()).error, /input budget/);
});

test("gate rejection with revise feeds user feedback back to the model instead of ending the turn", async () => {
  let step = 0;
  const { loop, store, start, read } = fixture({
    tools: new Map([["edit", {
      approval: () => ({ kind: "edit_review", approveOption: "approve", question: { id: "", text: "Apply?", options: [{ id: "approve", label: "Apply" }, { id: "revise", label: "Revise" }, { id: "reject", label: "Reject" }], allowFreeform: true } }),
      execute: async c => ({ text: `applied:${JSON.stringify(c.args)}` }),
    }]]),
    model: async messages => {
      step++;
      if (step === 1) return { text: "", calls: [{ callId: "c1", name: "edit", args: { target: "all" } }] };
      if (step === 2) {
        const feedback = messages.find(m => m.role === "tool" && m.callId === "c1");
        assert.match(feedback.content, /Only update slide 5/);
        return { text: "", calls: [{ callId: "c2", name: "edit", args: { target: "slide5" } }] };
      }
      return { text: "Updated slide 5 only." };
    },
  });
  assert.equal(await start(), "gate");
  const gateReq = read().findLast(e => e.type === "gate.requested");
  store.append("s", { type: "gate.resolved", payload: { turnId: "t", gateId: gateReq.payload.gateId, optionId: "revise", answer: "Only update slide 5" } });
  assert.equal(await loop.resume("t"), "gate");
  const gateReq2 = read().findLast(e => e.type === "gate.requested");
  store.append("s", { type: "gate.resolved", payload: { turnId: "t", gateId: gateReq2.payload.gateId, optionId: "approve", answer: "Apply" } });
  assert.equal(await loop.resume("t"), "completed");
});

for (const [kind, approveOption] of [
  ["sandbox_escalation", "run-script-once-network"], ["sandbox_escalation", "run-script-once-file"],
  ["edit_review", "run-script-once-local"], ["mcp_approval", "allow-mcp-tool"], ["edit_review", "approve"],
]) test(`typed decline resumes ${approveOption} in the same turn without preparing or executing a rejected call`, async () => {
  let requests = 0;
  let reviews = 0;
  const reason = '不用联网，用我粘贴的内容\nUse "this" text.';
  const { loop, store, start, read } = fixture({
    tools: new Map([["gated", {
      approval: () => {
        assert.equal(++reviews, 1);
        return { kind, approveOption, question: {
          id: "", text: "Approve?", allowFreeform: false,
          options: [{ id: approveOption, label: "Approve" }, { id: "reject", label: "Reject" }],
        } };
      },
      execute: () => assert.fail("Rejected tool was executed"),
    }]]),
    model: async messages => {
      if (++requests === 1) return { text: "", calls: [
        { callId: "declined", name: "gated", args: {} }, { callId: "rest", name: "gated", args: {} },
      ] };
      assert.equal(requests, 2);
      const results = messages.filter(message => message.role === "tool");
      assert.equal(results[0].content, `User declined this request and said: ${JSON.stringify(reason)}`);
      assert.match(results[1].content, /Skipped/);
      assert.equal(messages.filter(message => message.role === "user").length, 1);
      return { text: "Continuing with your instructions." };
    },
  });
  assert.equal(await start(), "gate");
  const gateId = read().findLast(event => event.type === "gate.requested").payload.gateId;
  const input = { messageId: "decline", gateId, optionId: "reject", text: reason };
  const accepted = submitSessionInput(store, "s", input);
  assert.deepEqual(submitSessionInput(store, "s", input), accepted);
  assert.throws(() => submitSessionInput(store, "s", { ...input, text: "different" }), /different gate reply/);
  assert.equal(await loop.resume("t"), "completed");
  assert.equal(read().filter(event => event.type === "turn.start").length, 1);
  assert.equal(read().filter(event => event.type === "tool.call").length, 0);
  assert.equal(read().filter(event => event.type === "gate.resolved").length, 1);
});

test("persists bounded reasoning on assistant.message without polluting model messages", async () => {
  const oversized = "r".repeat(20_000);
  const { start, read, store } = fixture({
    model: async () => ({ text: "Summary ready.", reasoning: oversized }),
  });
  assert.equal(await start(), "completed");
  const msg = read().find(e => e.type === "assistant.message");
  assert.equal(msg.payload.reasoning.length, 16_384);
  assert.deepEqual(deriveModelMessages(read()).at(-1), { role: "assistant", content: "Summary ready." });
  assert.throws(() => store.append("s", { type: "assistant.message", payload: { turnId: "t", text: "bad", reasoning: 123 } }));
  assert.throws(() => store.append("s", { type: "assistant.message", payload: { turnId: "t", text: "big", reasoning: "x".repeat(16_385) } }));

  const { start: startMalformed, read: readMalformed } = fixture({
    model: async () => ({ text: "Ok.", reasoning: "bad\uD83Dmid\uDE80end" }),
  });
  assert.equal(await startMalformed(), "completed");
  assert.equal(readMalformed().find(e => e.type === "assistant.message").payload.reasoning, "bad\uFFFDmid\uFFFDend");
});
