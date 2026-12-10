import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fsToolDefinitions } from "../../../packages/harness-tools/src/fs-tools.mjs";
import { createAgentFiles } from "../src/agent-files.mjs";
import { createSessions } from "../src/sessions.mjs";
import { resolveContextBudget } from "../src/editor-agent.mjs";
import { createGeneralCapabilities } from "../src/general-capabilities.mjs";

test("resolveContextBudget scales dynamically and avoids hardcoded 16k ceiling", () => {
  assert.equal(resolveContextBudget({ model: "claude-sonnet-4-5" }), 96_000);
  assert.equal(resolveContextBudget({ model: "gemini-2.5-pro" }), 96_000);
  assert.equal(resolveContextBudget({ contextWindow: 200_000 }), 150_000);
  assert.equal(resolveContextBudget({}), 64_000);
});

test("a refused source does not discard successful lookups or skip the fifth URL", async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "officedex-source-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = Array.from({ length: 5 }, (_, i) => ({
    callId: `source-${i}`, name: "web_fetch", args: { url: `https://93.184.216.34/${i}` },
  }));
  const ended = Promise.withResolvers();
  const agentCapabilities = createGeneralCapabilities({
    fetchImpl: async url => url.endsWith("/0") ? new Response(null, { status: 403 }) : new Response(`source ${url.slice(-1)}`),
  });
  const sessions = createSessions(dir, {
    agentCapabilities,
    onEvent(event) {
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
    async complete({ messages }) {
      const results = messages.filter(message => message.role === "tool");
      if (!results.length) return { text: "", calls };
      assert.equal(results.length, 5);
      for (const [i, { callId }] of calls.entries()) {
        const result = results.find(message => message.callId === callId);
        if (i === 0) assert.match(result.content, /HTTP 403/);
        else assert.equal(JSON.parse(result.content).text, `source ${i}`);
      }
      return { text: "Summary based on the four available sources." };
    },
  });
  t.after(() => sessions.close());
  const { body } = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { title: "Sources", folderId: "local" } });
  await sessions.route({ method: "POST", pathname: `/v1/sessions/${body.id}/turns`, body: { messageId: "m1", text: "Research the sources" } });
  const end = await ended.promise;
  assert.equal(end.outcome, "completed", end.error);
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

test("4 consecutive HTTP 403 web_fetch responses do not abort the turn and system prompt includes current local date", async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "officedex-403-streak-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ended = Promise.withResolvers();
  let seenSystem = "";
  let step = 0;
  const agentCapabilities = createGeneralCapabilities({
    fetchImpl: async () => new Response("Forbidden", { status: 403 }),
  });
  const sessions = createSessions(dir, {
    agentCapabilities,
    onEvent(event) {
      if (event.type === "turn.end") ended.resolve(event.payload);
    },
    async complete({ messages }) {
      step++;
      if (!seenSystem) seenSystem = messages.find(m => m.role === "system")?.content ?? "";
      if (step <= 4) {
        return { text: "", calls: [{ callId: `blocked-${step}`, name: "web_fetch", args: { url: `https://93.184.216.34/blocked-${step}` } }] };
      }
      return { text: "Completed after skipping 403 sources." };
    },
  });
  t.after(() => sessions.close());
  const { body } = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { title: "Blocked", folderId: "local" } });
  await sessions.route({ method: "POST", pathname: `/v1/sessions/${body.id}/turns`, body: { messageId: "m1", text: "Summarize latest updates" } });
  const end = await ended.promise;
  assert.equal(end.outcome, "completed", end.error);
  assert.match(seenSystem, /Current local date: \d{4}-\d{2}-\d{2}\./);
});

for (const kind of ["read + read", "read + write", "write + read"]) {
  test(`a failed filesystem call in a ${kind} batch respects the write barrier`, { timeout: 5_000 }, async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "officedex-fs-batch-")));
    fs.writeFileSync(path.join(root, "existing.md"), "Project notes");
    const agentFiles = createAgentFiles({
      resolveFsGrant: () => ({ root, excludedPaths: [], protectedPaths: [] }),
      fsToolDefinitions,
      // Exercise the Host's batch policy without launching the native filesystem worker.
      createFsTools: async () => new Map([
        ["fs_read", { execute: async ({ args }) => ({ text: await fs.promises.readFile(path.join(root, args.path), "utf8") }) }],
        ["fs_write", { execute: async ({ args }) => {
          await fs.promises.writeFile(path.join(root, args.path), args.content, { flag: "wx" });
          return { text: "Saved" };
        } }],
      ]),
    });
    const ended = Promise.withResolvers();
    const events = [];
    const missing = { callId: "missing", name: "fs_read", args: { path: "missing.md" } };
    const existing = { callId: "existing", name: "fs_read", args: { path: "existing.md" } };
    const write = { callId: "write", name: "fs_write", args: {
      path: kind === "write + read" ? "existing.md" : "new.md", content: "New notes",
    } };
    const calls = kind === "read + read" ? [missing, existing] : kind === "read + write" ? [missing, write] : [write, existing];
    const sessions = createSessions(root, {
      agentFiles,
      onEvent(event) {
        events.push(event);
        if (event.type === "turn.end") ended.resolve(event.payload);
      },
      async complete({ messages }) {
        const results = messages.filter(message => message.role === "tool");
        if (!results.length) return { text: "", calls };
        assert.equal(kind, "read + read");
        assert.match(results[1].content, /Project notes/);
        return { text: "Read the available project notes." };
      },
    });
    t.after(async () => {
      await sessions.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const { body } = await sessions.route({ method: "POST", pathname: "/v1/sessions", body: { title: "Project notes", folderId: "local" } });
    await sessions.route({ method: "POST", pathname: `/v1/sessions/${body.id}/turns`,
      body: { messageId: "m1", text: "Process project notes", approvalMode: "auto" } });
    const end = await ended.promise;
    const results = events.filter(event => event.type === "tool.result").map(event => event.payload);
    assert.equal(results[0].callId, calls[0].callId);
    assert.equal(results[0].failed, true);
    if (kind === "read + read") {
      assert.equal(end.outcome, "completed", end.error);
      assert.deepEqual(results.map(result => [result.callId, Boolean(result.failed)]), [["missing", true], ["existing", false]]);
    } else {
      assert.equal(end.outcome, "failed");
      assert.match(end.error, /A tool in this batch failed/);
      assert.equal(results.length, 1);
      assert.ok(!events.some(event => event.type === "tool.call" && event.payload.callId === calls[1].callId));
      assert.ok(!events.some(event => event.type === "gate.requested"));
      assert.equal(fs.readFileSync(path.join(root, "existing.md"), "utf8"), "Project notes");
      assert.ok(!fs.existsSync(path.join(root, "new.md")));
    }
  });
}
