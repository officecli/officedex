import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assertSafePublicUrl, createWebTools } from "../src/web-tools.mjs";
import { createSkillTools } from "../src/skill-tools.mjs";
import { createMemoryTools } from "../src/memory-tools.mjs";
import { createPlanTools, createResearchSubagent } from "../src/planning-tools.mjs";

test("web tools reject SSRF targets (localhost, private IPs, metadata IP, file://, DNS rebinding)", async () => {
  const publicLookup = async host => [{ address: host === "rebind.example" ? "127.0.0.1" : "93.184.216.34", family: 4 }];
  await assert.rejects(() => assertSafePublicUrl("http://localhost:8080/admin", publicLookup), /Local or internal/);
  await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1/secret", publicLookup), /Private or reserved/);
  await assert.rejects(() => assertSafePublicUrl("http://169.254.169.254/latest/meta-data/", publicLookup), /Private or reserved/);
  await assert.rejects(() => assertSafePublicUrl("http://10.0.0.5/", publicLookup), /Private or reserved/);
  await assert.rejects(() => assertSafePublicUrl("file:///etc/passwd", publicLookup), /Only http and https/);
  await assert.rejects(() => assertSafePublicUrl("https://rebind.example/", publicLookup), /private or reserved/);
  const ok = await assertSafePublicUrl("https://example.com/docs", publicLookup);
  assert.equal(ok.hostname, "example.com");
});

test("web_search and web_fetch extract structured results and readable text", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const mockFetch = async url => {
    if (url.startsWith("https://html.duckduckgo.com/html/")) {
      return new Response(
        `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fq3">Q3 Report</a><a class="result__snippet">Revenue grew 22% YoY.</a></div>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response(
      `<html><head><title>Q3 Report</title><script>bad()</script></head><body><h1>Summary</h1><p>Revenue grew 22%.</p></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  };
  const tools = createWebTools({ fetchImpl: mockFetch, lookup: publicLookup });
  const searchRes = await tools.get("web_search").execute({ args: { query: "Q3 report", maxResults: 3 } }, {});
  const parsedSearch = JSON.parse(searchRes.text);
  assert.equal(parsedSearch.results.length, 1);
  assert.equal(parsedSearch.results[0].url, "https://example.com/q3");
  assert.equal(parsedSearch.results[0].snippet, "Revenue grew 22% YoY.");

  const fetchRes = await tools.get("web_fetch").execute({ args: { url: "https://example.com/q3" } }, {});
  const parsedFetch = JSON.parse(fetchRes.text);
  assert.equal(parsedFetch.title, "Q3 Report");
  assert.match(parsedFetch.text, /Revenue grew 22%\./);
  assert.doesNotMatch(parsedFetch.text, /bad\(\)/);
});

test("web_search surfaces rate-limit or bot-challenge responses instead of silent empty results", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const status202Tools = createWebTools({
    fetchImpl: async () => new Response("<html><title>DuckDuckGo</title></html>", { status: 202, headers: { "content-type": "text/html" } }),
    lookup: publicLookup,
  });
  const res202 = await status202Tools.get("web_search").execute({ args: { query: "Dota 2 latest patch" } }, {});
  assert.notEqual(res202.failed, true);
  const parsed202 = JSON.parse(res202.text);
  assert.deepEqual(parsed202.results, []);
  assert.equal(parsed202.unavailable, true);
  assert.equal(parsed202.status, 202);
  assert.match(parsed202.note, /web_fetch/i);

  const challenge200Tools = createWebTools({
    fetchImpl: async () => new Response(`<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>`, { status: 200, headers: { "content-type": "text/html" } }),
    lookup: publicLookup,
  });
  const resChallenge = await challenge200Tools.get("web_search").execute({ args: { query: "Dota 2 latest patch" } }, {});
  const parsedChallenge = JSON.parse(resChallenge.text);
  assert.deepEqual(parsedChallenge.results, []);
  assert.equal(parsedChallenge.unavailable, true);
  assert.equal(parsedChallenge.status, 200);
});

test("skill tools discover SKILL.md frontmatter progressively and reject traversal", async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "financial-audit"), { recursive: true });
  fs.writeFileSync(path.join(root, "financial-audit", "SKILL.md"), `---
name: financial-audit
description: Audit Excel financial models for formula errors.
---
# Financial Audit
1. Check #REF! and #DIV/0!.`, "utf8");

  const skills = createSkillTools({ skillRoots: [root] });
  const summary = await skills.summary();
  assert.match(summary, /financial-audit: Audit Excel financial models/);

  const list = JSON.parse((await skills.tools.get("skill_list").execute({})).text);
  assert.equal(list.skills.length, 1);

  const read = JSON.parse((await skills.tools.get("skill_read").execute({ args: { name: "financial-audit" } })).text);
  assert.match(read.instructions, /Check #REF!/);

  const traversal = await skills.tools.get("skill_read").execute({ args: { name: "../etc/passwd" } });
  assert.equal(traversal.failed, true);
});

test("memory tools persist user and project scopes and summarize with customInstructions", async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-mem-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mem = createMemoryTools({
    userMemoryPath: path.join(root, "user.json"),
    projectMemoryPath: path.join(root, "project.json"),
    customInstructions: "Always format currency in USD.",
  });
  await mem.tools.get("memory_save").execute({ args: { scope: "user", key: "tone", value: "Concise executive style", category: "preference" } });
  await mem.tools.get("memory_save").execute({ args: { scope: "project", key: "brand_color", value: "#1A56DB", category: "style" } });

  const summary = await mem.summary();
  assert.match(summary, /Always format currency in USD/);
  assert.match(summary, /Concise executive style/);
  assert.match(summary, /#1A56DB/);

  const del = JSON.parse((await mem.tools.get("memory_delete").execute({ args: { scope: "project", key: "brand_color" } })).text);
  assert.equal(del.deleted, true);
  const after = JSON.parse((await mem.tools.get("memory_read").execute({ args: { scope: "project" } })).text);
  assert.deepEqual(after.project, {});
});

test("plan_update and research_subagent maintain plan state and isolate read-only research", async () => {
  const plan = createPlanTools();
  const planRes = JSON.parse((await plan.tools.get("plan_update").execute({
    args: { steps: [{ title: "Read financials", status: "done" }, { title: "Update deck", status: "in_progress" }] },
  }, { turnId: "t1" })).text);
  assert.equal(planRes.completed, 1);
  assert.equal(plan.getPlan("t1").length, 2);

  let modelCalls = 0;
  const sub = createResearchSubagent({
    readOnlyDefinitions: [{ name: "fs_read", description: "Read", parameters: { type: "object" } }],
    readOnlyTools: new Map([["fs_read", { execute: async () => ({ text: "Q4 revenue: $12M" }) }]]),
    complete: async ({ messages }) => {
      modelCalls++;
      if (modelCalls === 1) return { text: "", calls: [{ callId: "r1", name: "fs_read", args: { path: "q4.txt" } }, { callId: "r2", name: "fs_write", args: {} }] };
      assert.ok(messages.some(m => m.role === "tool" && m.callId === "r1" && m.content.includes("$12M")));
      assert.ok(messages.some(m => m.role === "tool" && m.callId === "r2" && m.content.includes("unavailable in read-only")));
      return { text: "Verified Q4 revenue is $12M." };
    },
  });
  const res = JSON.parse((await sub.tools.get("research_subagent").execute({ args: { goal: "Find Q4 revenue" } }, { stepId: "s1" })).text);
  assert.equal(res.partial, false);
  assert.equal(res.toolCallsCount, 2);
  assert.match(res.summary, /\$12M/);
});
