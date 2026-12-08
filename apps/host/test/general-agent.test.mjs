import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessions } from "../src/sessions.mjs";
import { resolveContextBudget } from "../src/editor-agent.mjs";
import { createGeneralCapabilities } from "../src/general-capabilities.mjs";

test("resolveContextBudget scales dynamically and avoids hardcoded 16k ceiling", () => {
  assert.equal(resolveContextBudget({ model: "claude-sonnet-4-5" }), 96_000);
  assert.equal(resolveContextBudget({ model: "gemini-2.5-pro" }), 96_000);
  assert.equal(resolveContextBudget({ contextWindow: 200_000 }), 150_000);
  assert.equal(resolveContextBudget({}), 64_000);
});

test("recoverable tool errors self-correct while 3 consecutive failures trip the circuit breaker", async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "officedex-general-host-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const events = [];
  const waiters = [];
  const waitForTurnEnd = count => new Promise((resolve, reject) => {
    const check = () => {
      const ends = events.filter(e => e.type === "turn.end");
      if (ends.length >= count) return resolve(ends[count - 1]);
    };
    check();
    waiters.push(check);
    setTimeout(() => reject(new Error("Timed out waiting for turn.end")), 3000);
  });

  let mode = "self-correct";
  let step = 0;
  const caps = createGeneralCapabilities({
    userData: dir,
    skillRoots: [],
    fetchImpl: async () => new Response("not found", { status: 404 }),
  });

  const sessions = createSessions(dir, {
    onEvent: e => {
      events.push(e);
      for (const w of waiters) w();
    },
    agentCapabilities: caps,
    complete: async ({ messages }) => {
      step++;
      if (mode === "self-correct") {
        if (step === 1) return { text: "", calls: [{ callId: "s1", name: "skill_read", args: { name: "missing-skill" } }] };
        const toolErr = messages.find(m => m.role === "tool" && m.callId === "s1");
        assert.match(toolErr.content, /not found/i);
        return { text: "Recovered after missing skill." };
      }
      return { text: "", calls: [{ callId: `fail-${step}`, name: "skill_read", args: { name: "missing-skill" } }] };
    },
  });

  const created = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { title: "Test", folderId: "local" } });
  const id = created.body.id;

  await sessions.route({ method: "POST", pathname: `/v1/sessions/${id}/turns`, body: { messageId: "m1", text: "Try skill" } });
  const firstEnd = await waitForTurnEnd(1);
  assert.equal(firstEnd.payload.outcome, "completed");

  mode = "breaker";
  step = 0;
  await sessions.route({ method: "POST", pathname: `/v1/sessions/${id}/turns`, body: { messageId: "m2", text: "Keep failing" } });
  const secondEnd = await waitForTurnEnd(2);
  assert.equal(secondEnd.payload.outcome, "failed");
  assert.match(secondEnd.payload.error, /failed 3 consecutive times/);
});
