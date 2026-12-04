import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as spillFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AgentLoop } from "../src/agent-loop.ts";
import { deriveModelMessages } from "../src/projection.ts";
import { createSessionDisk } from "../src/session-disk.ts";
import { submitSessionInput } from "../src/session-input.ts";
import { SessionStore } from "../src/session-store.ts";
import { createSpillStore } from "../src/spill.ts";

function fixture(t, services) {
  const root = fs.mkdtempSync(join(tmpdir(), "officedex-v2-dev-scheduling-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = "session";
  const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync));
  const read = () => store.read(sessionId);
  const spill = createSpillStore(join(root, sessionId), spillFs);
  store.append(sessionId, { type: "session.created", payload: { title: "Scheduling", folderId: "local" } });
  const loop = new AgentLoop(store, sessionId, {
    prepareContext: async events => deriveModelMessages(events),
    storeResult: (_sessionId, callId, text) => spill.prepare(callId, text),
    maxSteps: 4,
    ...services,
  });
  submitSessionInput(store, sessionId, { messageId: "prompt", text: "Update the document." });
  return { loop, read, spill, start: () => loop.start("turn", () => "docx") };
}

function payloads(events, type) {
  return events.filter(event => event.type === type).map(event => event.payload);
}

for (const { title, providerId, sections } of [
  { title: "a provider call ID can repeat in successive model rounds", providerId: "call_1", sections: ["intro", "appendix"] },
  { title: "an unsafe provider call ID is normalized before journaling and spilling", providerId: "provider/call:1", sections: ["intro"] },
]) {
  test(title, async t => {
    const output = section => `${section}\n${"x".repeat(33_000)}\nend of ${section}`;
    const requests = [];
    const executed = [];
    const { start, read, spill } = fixture(t, {
      async model(messages) {
        const section = sections[requests.length];
        requests.push(messages);
        return section ? { text: `Read ${section}`, calls: [
          { callId: providerId, name: "read", args: { section } },
        ] } : { text: "Done" };
      },
      tools: new Map([["read", {
        async execute({ args: { section } }) {
          executed.push(section);
          return { text: output(section) };
        },
      }]]),
    });

    const outcome = await start();
    const events = read();
    assert.equal(outcome, "completed", payloads(events, "turn.end").at(-1)?.error);
    assert.deepEqual(executed, sections);
    const assistantCalls = payloads(events, "assistant.message").flatMap(message => message.calls ?? []);
    const dispatches = payloads(events, "tool.call");
    const results = payloads(events, "tool.result");
    const ids = assistantCalls.map(call => call.callId);
    assert.equal(ids.length, sections.length);
    assert.equal(new Set(ids).size, sections.length);
    assert.deepEqual(dispatches.map(call => [call.callId, call.args.section]), sections.map((section, i) => [ids[i], section]));
    assert.deepEqual(results.map(result => result.callId), ids);
    assert.equal(new Set(results.map(result => result.spill)).size, sections.length);

    for (const [i, section] of sections.entries()) {
      const { callId, text, spill: reference, failed } = results[i];
      assert.match(callId, /^[A-Za-z0-9_-]{1,128}$/);
      assert.ok(!failed);
      assert.ok(text.startsWith(`${section}\n`));
      assert.equal(await spill.read(callId, reference), output(section));
    }

    assert.equal(requests.length, sections.length + 1);
    const exchanges = requests.at(-1).slice(1);
    assert.equal(exchanges.length, sections.length * 2);
    for (const [i, section] of sections.entries()) {
      const [reply, result] = exchanges.slice(i * 2, i * 2 + 2);
      assert.equal(reply.role, "assistant");
      assert.equal(reply.calls[0].args.section, section);
      assert.deepEqual(result, { role: "tool", callId: reply.calls[0].callId, content: results[i].text });
    }
  });
}

test("pausing a delayed tools/execute hook defers dispatch until explicit resume", { timeout: 5_000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  let dispatches = 0;
  const { loop, start, read } = fixture(t, {
    hooks: {
      "tools/execute": [async (_context, next) => {
        entered.resolve();
        await release.promise;
        return next();
      }],
    },
    async model() {
      return ++requests === 1 ? { text: "Apply the edit", calls: [{ callId: "edit", name: "edit", args: {} }] } : { text: "Done" };
    },
    tools: new Map([["edit", {
      async execute() {
        dispatches++;
        return { text: "Saved" };
      },
    }]]),
  });

  const running = start();
  try {
    await Promise.race([entered.promise, running.then(outcome => assert.fail(`Turn exited before the hook: ${outcome}`))]);
    loop.pause("turn");
  } finally {
    release.resolve();
  }
  assert.equal(await running, "paused");
  assert.equal(dispatches, 0);
  assert.equal(requests, 1);
  const prematurelyRecorded = read().filter(event => event.type === "tool.call" || event.type === "tool.result");
  assert.deepEqual(prematurelyRecorded, [], "A paused hook has neither dispatched nor produced a result");

  assert.equal(await loop.resume("turn"), "completed");
  assert.equal(dispatches, 1);
  assert.equal(requests, 2);
  const events = read();
  const resumed = events.find(event => event.type === "turn.resumed");
  const calls = events.filter(event => event.type === "tool.call");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].seq > resumed.seq);
  const results = payloads(events, "tool.result");
  assert.equal(results.length, 1);
  assert.equal(results[0].callId, calls[0].payload.callId);
  assert.equal(results[0].text, "Saved");
  assert.ok(!results[0].failed);
});
