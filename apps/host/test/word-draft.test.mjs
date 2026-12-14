import assert from "node:assert/strict";
import { test } from "node:test";
import { changeParagraph, checkDraftSource, createWordEditors, draftTask, wordPayload } from "../src/word-draft.mjs";

test("paragraph events carry title corrections but never rename a document after a later section", () => {
  const events = [
    { sessionId: "s", type: "session.created", payload: { title: "Chat" } },
    { sessionId: "s", type: "turn.start", payload: { turnId: "t", messageId: "m", documentType: "docx" } },
  ];
  const store = { read: () => events, append: (sessionId, event) => events.push({ sessionId, ...event }) };
  const write = (id, title, section) => {
    changeParagraph(store, "s", "t", { id, title, section, text: "Body" }, "agent");
    return draftTask(store, "s", "t").task.wordDraft;
  };
  assert.equal(write("p1", "Working title", "Working title").title, "Working title");
  assert.equal(write("p2", "Final report", "Overview").title, "Final report");
  const draft = write("p3", " Sources ", "Sources");
  assert.equal(draft.title, "Final report");
  assert.equal(wordPayload(draft).sections.at(-1).heading, "Sources");
  changeParagraph(store, "s", "t", { id: "p3", title: "Sources", remove: true }, "agent");
  assert.equal(wordPayload(draftTask(store, "s", "t").task.wordDraft).title, "Final report");
});

test("only the editor holding a paragraph can release it for final rendering", async () => {
  const editors = createWordEditors();
  editors.hold("session", "turn", "p1", "a");
  editors.hold("session", "turn", "p1", "a");
  assert.throws(() => editors.hold("session", "turn", "p1", "b"), /already being edited/);
  editors.release("session", "turn", "p1", "b");
  assert.equal(editors.pending("session", "turn"), true);
  await editors.wait("other", "turn", new AbortController().signal);
  const abort = new AbortController();
  const waiting = editors.wait("session", "turn", abort.signal);
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  editors.release("session", "turn", "p1", "a");
  assert.equal(editors.pending("session", "turn"), false);
});

test("a heading or an unsuccessful lookup cannot open a source-dependent draft", () => {
  const input = { text: "整理官方公告里的最新改动" };
  const args = { title: "更新说明", section: "排位", text: "排位赛时间有调整。", source: "官方公告", evidence: "排位赛推迟一小时" };
  assert.match(checkDraftSource({ ...args, text: args.section }, input, []), /heading/);
  assert.match(checkDraftSource(args, input, [{ role: "tool", content: JSON.stringify({
    code: 0, stdout: "排位赛推迟一小时\nERR SSLCertVerificationError", stderr: "",
  }) }]), /not found/);
  assert.equal(checkDraftSource(args, input, [{ role: "user", content: "公告原文：排位赛推迟一小时。" }]), undefined);
  assert.equal(
    checkDraftSource(
      { ...args, evidence: 'UN report says "civilians remain at risk"' },
      input,
      [{ role: "tool", content: JSON.stringify({ query: "q", results: [{ title: "News", snippet: 'UN report says "civilians remain at risk" in 2026.' }] }) }],
    ),
    undefined,
  );
  assert.match(
    checkDraftSource(
      { ...args, evidence: "HTTP 403" },
      input,
      [{ role: "tool", content: JSON.stringify({ url: "https://example.com", unavailable: true, status: 403, note: "Fetch failed with HTTP 403" }) }],
    ),
    /not found/,
  );
  assert.deepEqual(wordPayload({ title: "已清空", paragraphs: [] }), { title: "已清空", sections: [] });
});

const tool = output => ({ role: "tool", content: typeof output === "string" ? output : JSON.stringify(output) });
const input = { text: "Summarize the latest official update" };
const unavailable = [
  tool({ query: "latest", results: [] }),
  tool({ url: "https://example.com", unavailable: true, status: 403 }),
];
const fallback = { title: "Overview", id: "context", text: "Historical context only; live sources were unavailable.", unverified: true };

test("source quotes match across whitespace and straight or curly quotation marks", () => {
  const smart = "The report says \u201cThis isn\u2019t\n  final.\u201d";
  const straight = `The report says "This isn't final."`;
  for (const [source, evidence] of [[smart, straight], [straight, smart]]) {
    const args = { ...fallback, unverified: false, source: "Official report", evidence };
    assert.equal(checkDraftSource(args, input, [tool({ url: "https://example.com", text: source })]), undefined);
    assert.equal(checkDraftSource(args, input, [{ role: "user", content: source }]), undefined);
    assert.match(checkDraftSource({ ...args, evidence: "a   b" }, input, [tool("a b")]), /short verbatim/);
    assert.match(checkDraftSource(args, input, [tool({ code: 1, stdout: source })]), /not found/);
    assert.match(checkDraftSource(args, input, [tool({ code: 0, interrupted: "timeout", stdout: source })]), /not found/);
  }
});

test("unverified Word paragraphs require attempted and unusable current-turn sources", () => {
  const user = { role: "user", content: input.text };
  assert.match(checkDraftSource(fallback, input, []), /Attempt a web source lookup/);
  assert.match(checkDraftSource(fallback, input, [...unavailable, user]), /Attempt a web source lookup/);
  for (const receipt of [
    tool({ query: "recent", results: [{ snippet: "Found a source" }] }),
    tool({ url: "https://example.com", text: "Found an announcement" }),
    tool({ code: 0, stdout: "Found a source" }),
    tool("Found a source as plain text"),
  ]) {
    assert.match(checkDraftSource(fallback, input, [...unavailable, receipt]), /Verified sources were retrieved/);
    assert.equal(checkDraftSource(fallback, input, [receipt, user, ...unavailable]), undefined);
  }
  for (const error of ["SSLCertVerificationError", "CERTIFICATE_VERIFY_FAILED"]) {
    assert.match(checkDraftSource(fallback, input, [...unavailable, tool({ code: 0, stdout: "Caught error", stderr: error })]), /certificate error/);
  }
  for (const field of ["source", "evidence", "text"]) {
    assert.match(checkDraftSource({ ...fallback, [field]: "See https://fabricated.example" }, input, unavailable), /Do not cite unverified URLs/);
  }
  assert.match(checkDraftSource({ ...fallback, text: "Background on ranked play." }, input, unavailable), /Include a clear note/);
  assert.equal(checkDraftSource(fallback, input, unavailable), undefined);
  assert.equal(checkDraftSource({ ...fallback, text: "以下是历史背景，无法获取实时资料，未能实时核实。" }, input, unavailable), undefined);
  assert.equal(checkDraftSource({ ...fallback, text: "Historical context.", source: "Not independently verified." }, input, unavailable), undefined);
  assert.equal(
    checkDraftSource(
      { ...fallback, id: "section-2", text: "Second paragraph; live sources were unavailable." },
      input,
      [
        ...unavailable,
        { role: "tool", name: "plan_update", content: JSON.stringify({ steps: [{ title: "Draft", status: "in_progress" }], total: 1 }) },
        { role: "tool", name: "write_draft_paragraph", content: "Saved" },
      ],
    ),
    undefined,
  );
});
