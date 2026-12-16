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

test("web_fetch returns structured unavailable JSON on remote HTTP 403 while failing on SSRF targets", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const tools = createWebTools({
    fetchImpl: async () => new Response("Forbidden", { status: 403 }),
    lookup: publicLookup,
  });
  const blocked = await tools.get("web_fetch").execute({ args: { url: "https://example.com/blocked" } }, {});
  assert.notEqual(blocked.failed, true);
  const parsed = JSON.parse(blocked.text);
  assert.equal(parsed.unavailable, true);
  assert.equal(parsed.status, 403);
  assert.match(parsed.note, /HTTP 403/);

  const ssrf = await tools.get("web_fetch").execute({ args: { url: "http://127.0.0.1/secret" } }, {});
  assert.equal(ssrf.failed, true);
  assert.match(ssrf.text, /Private or reserved/);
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

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const searchCall = { args: { query: "  Q3 report  " } };
const fetchCall = { args: { url: "https://example.com/0" } };

test("hosted search falls back to DuckDuckGo on transient errors", async () => {
  for (const failure of [Object.assign(new Error("Unavailable"), { status: 503 }), new TypeError("network failed")]) {
    const tool = createWebTools({
      lookup: publicLookup, hostedSearch: async () => { throw failure; },
      fetchImpl: async url => {
        assert.equal(new URL(url).hostname, "html.duckduckgo.com");
        return new Response('<a class="result__a" href="https://example.com/q3">Q3 Report</a><div class="result__snippet">Quarterly results</div>');
      },
    }).get("web_search");
    const result = await tool.execute(searchCall, {});
    assert.ok(!result.failed);
    assert.deepEqual(JSON.parse(result.text), { query: "Q3 report", fallback: "duckduckgo",
      results: [{ title: "Q3 Report", url: "https://example.com/q3", snippet: "Quarterly results" }] });
  }
});

test("hosted account errors never issue a public search", async () => {
  for (const [attributes, reason] of [
    [{ status: 401 }, "unauthorized"], [{ status: 402 }, "quota_exceeded"],
    [{ code: "invalid_api_key" }, "unauthorized"], [{ code: "quota_exceeded" }, "quota_exceeded"],
  ]) {
    let calls = 0;
    const tool = createWebTools({
      lookup: publicLookup, hostedSearch: async () => { throw Object.assign(new Error("Account check failed"), attributes); },
      fetchImpl: async () => { calls++; return new Response(""); },
    }).get("web_search");
    const result = await tool.execute(searchCall, {});
    assert.ok(!result.failed);
    const receipt = JSON.parse(result.text);
    assert.equal(receipt.unavailable, true);
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.status, attributes.status);
    assert.deepEqual(receipt.results, []);
    assert.equal(calls, 0);
  }
});

test("public search failures are unavailable receipts unless the caller aborted or the URL is unsafe", async () => {
  for (const status of [403, 429, 503, undefined]) {
    const tool = createWebTools({
      lookup: publicLookup, fetchImpl: async () => {
        if (!status) throw new DOMException("Network timeout", "TimeoutError");
        return new Response(null, { status });
      },
    }).get("web_search");
    const result = await tool.execute(searchCall, {});
    assert.ok(!result.failed);
    const receipt = JSON.parse(result.text);
    assert.deepEqual(receipt.results, []);
    assert.equal(receipt.unavailable, true);
    assert.equal(receipt.status, status);
    if (!status) assert.equal(receipt.error, "Network timeout");
    assert.equal((await tool.execute({ args: { query: " " } }, {})).failed, true);
  }
  for (const hosted of [true, false]) {
    const controller = new AbortController();
    const abort = async () => { controller.abort(); controller.signal.throwIfAborted(); };
    let fallbackCalls = 0;
    const tool = createWebTools({
      lookup: publicLookup, hostedSearch: hosted ? abort : undefined,
      fetchImpl: hosted ? async () => { fallbackCalls++; return new Response(""); } : abort,
    }).get("web_search");
    assert.deepEqual(await tool.execute(searchCall, { signal: controller.signal }), { failed: true, text: "web_search aborted." });
    assert.equal(fallbackCalls, 0);
  }
  const unsafe = createWebTools({ searchEndpoint: "http://127.0.0.1/" }).get("web_search");
  assert.equal((await unsafe.execute(searchCall, {})).failed, true);
});

test("web_fetch follows up to six redirects and does not dispatch to private redirect targets", async () => {
  for (const hops of [5, 6, 7]) {
    const tool = createWebTools({ lookup: publicLookup, fetchImpl: async url => {
      const hop = Number(new URL(url).pathname.slice(1));
      return hop === hops ? new Response("Source text") : new Response(null, { status: 302, headers: { location: `/${hop + 1}` } });
    } }).get("web_fetch");
    const result = await tool.execute(fetchCall, {});
    assert.ok(!result.failed);
    const receipt = JSON.parse(result.text);
    if (hops === 7) {
      assert.equal(receipt.unavailable, true);
      assert.match(receipt.error, /Too many redirects/);
    } else {
      assert.equal(receipt.finalUrl, `https://example.com/${hops}`);
      assert.equal(receipt.text, "Source text");
    }
  }
  for (const host of ["127.0.0.1", "10.0.0.5", "private.example"]) {
    let calls = 0;
    const tool = createWebTools({
      lookup: async name => name === "private.example" ? [{ address: "192.168.0.1" }] : publicLookup(),
      fetchImpl: async () => {
        calls++;
        return new Response(null, { status: 302, headers: { location: `http://${host}/private` } });
      },
    }).get("web_fetch");
    const result = await tool.execute(fetchCall, {});
    assert.equal(result.failed, true);
    assert.match(result.text, /private or reserved/i);
    assert.equal(calls, 1);
  }
});

test("web_fetch discards binary MIME bodies before reading and rejects mislabeled binary bytes", async () => {
  for (const [contentType, bytes, reason] of [
    ["Application/PDF; charset=UTF-8", "%PDF-binary-marker", "binary_pdf"],
    ["image/png", "\0binary-marker", "binary_content"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "binary-marker", "binary_content"],
    [null, "%PDF-binary-marker", "binary_pdf"],
    ["application/unknown", "a\0binary-marker", "binary_content"],
  ]) {
    let pulls = 0;
    let cancels = 0;
    const body = new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(Buffer.from(bytes)); controller.close(); },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    const tool = createWebTools({ lookup: publicLookup, fetchImpl: async () =>
      new Response(body, { headers: contentType ? { "content-type": contentType } : {} }) }).get("web_fetch");
    const result = await tool.execute(fetchCall, {});
    assert.ok(!result.failed);
    const receipt = JSON.parse(result.text);
    assert.equal(receipt.unavailable, true);
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.contentType, contentType?.toLowerCase() ?? "");
    assert.doesNotMatch(result.text, /binary-marker|%PDF-/);
    const rejectedByHeader = contentType && contentType !== "application/unknown";
    assert.equal(pulls, rejectedByHeader ? 0 : 1);
    assert.equal(cancels, rejectedByHeader ? 1 : 0);
  }
});

test("web_fetch reports remote DNS and network errors as unavailable", async () => {
  for (const options of [
    { lookup: async () => { throw new Error("ENOTFOUND"); } },
    { lookup: publicLookup, fetchImpl: async () => { throw new DOMException("Network timeout", "TimeoutError"); } },
  ]) {
    const result = await createWebTools(options).get("web_fetch").execute(fetchCall, {});
    assert.ok(!result.failed);
    assert.equal(JSON.parse(result.text).unavailable, true);
  }
});

test("catalog exposes shipped workflows and user skills but not OfficeCLI rendering resources", async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-user-skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["custom", "aippt-jssdk-personal"]) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: User description\n---\nUser instructions`);
  }
  const skills = createSkillTools({ skillRoots: [path.resolve(import.meta.dirname, "../../../skills")], userSkillRoots: [root] });
  const list = await skills.list();
  assert.deepEqual(list.map(s => s.name).sort(), ["aippt-jssdk-personal", "custom", "doc-to-deck", "grill-me", "research-report", "sheet-data-analysis"]);
  assert.deepEqual(JSON.parse((await skills.tools.get("skill_list").execute({})).text).skills, list);
  const summary = await skills.summary();
  for (const { name, description } of list) {
    assert.ok(summary.includes(`${name}: ${description}`));
    const read = await skills.tools.get("skill_read").execute({ args: { name } });
    const [selected] = await skills.selectedInstructions([name]);
    assert.equal(JSON.parse(read.text).instructions, selected.instructions);
  }
  for (const name of ["aippt-jssdk-design", "aippt-jssdk-animation", "aippt-jssdk-video"]) {
    assert.ok(!summary.includes(name));
    assert.equal((await skills.tools.get("skill_read").execute({ args: { name } })).failed, true);
    await assert.rejects(skills.selectedInstructions([name]), /unavailable/);
  }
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

  const nestedTraversal = await skills.tools.get("skill_read").execute({ args: { name: "financial-audit/../etc/passwd" } });
  assert.equal(nestedTraversal.failed, true);

  const subpath = await skills.tools.get("skill_read").execute({ args: { name: "financial-audit/references/guide.md" } });
  assert.equal(subpath.failed, undefined);
  const subpathPayload = JSON.parse(subpath.text);
  assert.equal(subpathPayload.error, "subpath_not_supported");
  assert.equal(subpathPayload.skill, "financial-audit");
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

test("plan_update and research_subagent maintain plan state and isolate read-only research", async t => {
  const plan = createPlanTools();
  const planRes = JSON.parse((await plan.tools.get("plan_update").execute({
    args: { steps: [{ title: "Read financials", status: "done" }, { title: "Update deck", status: "in_progress" }] },
  }, { turnId: "t1" })).text);
  assert.equal(planRes.completed, 1);
  assert.equal(plan.getPlan("t1").length, 2);

  let modelCalls = 0;
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 9, 23, 59) });
  const sub = createResearchSubagent({
    readOnlyDefinitions: [{ name: "fs_read", description: "Read", parameters: { type: "object" } }],
    readOnlyTools: new Map([["fs_read", { execute: async () => ({ text: "Q4 revenue: $12M" }) }]]),
    complete: async ({ messages }) => {
      modelCalls++;
      assert.ok(messages[0].content.includes("Current local date: 2026-12-10."));
      if (modelCalls === 1) return { text: "", calls: [{ callId: "r1", name: "fs_read", args: { path: "q4.txt" } }, { callId: "r2", name: "fs_write", args: {} }] };
      assert.ok(messages.some(m => m.role === "tool" && m.callId === "r1" && m.content.includes("$12M")));
      assert.ok(messages.some(m => m.role === "tool" && m.callId === "r2" && m.content.includes("unavailable in read-only")));
      return { text: "Verified Q4 revenue is $12M." };
    },
  });
  t.mock.timers.tick(60_000);
  const res = JSON.parse((await sub.tools.get("research_subagent").execute({ args: { goal: "Find Q4 revenue" } }, { stepId: "s1" })).text);
  assert.equal(res.partial, false);
  assert.equal(res.toolCallsCount, 2);
  assert.match(res.summary, /\$12M/);
});
