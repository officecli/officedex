import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveModelMessages, deriveSessionGrants, projectUiTask, sessionFolderId } from "../src/projection.ts";
import { SessionQueue } from "../src/queue.ts";

const head = ["session.created", { title: "Quarterly brief", folderId: "f" }];
const user = ["user.message", { text: "make a deck", messageId: "u1" }];
const start = ["turn.start", { turnId: "t1", messageId: "u1", documentType: "pptx" }];
const second = ["user.message", { text: "next request", messageId: "u2" }];
const toLog = (...rows) => [head, ...rows].map(([type, payload], i) => ({
  type, payload, sessionId: "s1", seq: i + 1, at: 100 + i, schemaVersion: 1,
}));

test("chat grants survive compaction, never promote turn approvals and can be revoked independently", () => {
  const edit = { scope: "routine_edits", grantKey: "routine_edits" };
  const mcp = { scope: "mcp", serverId: "a", toolName: "foo", grantKey: "mcp:a:foo", grantBinding: "first" };
  const gate = (gateId, approvalScope, optionId = "approve-session") => [
    ["gate.requested", { turnId: "t1", gateId, kind: approvalScope.scope === "mcp" ? "mcp_approval" : "edit_review",
      question: { id: gateId, text: "Allow?", approvalScope, allowFreeform: false, options: [{ id: optionId, label: "Allow" }] } }],
    ["gate.resolved", { turnId: "t1", gateId, optionId, answer: "" }],
  ];
  const old = toLog(user, start, ...gate("legacy", edit, "approve-turn"), ...gate("risk", { ...edit, highRisk: true }));
  assert.deepEqual(deriveSessionGrants(old), []);
  assert.equal(projectUiTask(old).resolvedApprovals[0].optionId, "approve-turn");
  const history = [user, start, ...gate("edit", edit), ...gate("tool", mcp),
    ["turn.end", { turnId: "t1", outcome: "completed" }], ["compaction.applied", { throughSeq: 8, summary: "work" }],
    second, ["turn.start", { turnId: "t2", messageId: "u2" }]];
  const events = toLog(...history);
  assert.deepEqual(projectUiTask(events).sessionGrants.map(g => g.key), ["routine_edits", "mcp:a:foo"]);
  const revoke = ["approval.revoked", { grantKey: "routine_edits" }];
  const revoked = toLog(...history, revoke);
  assert.deepEqual(deriveSessionGrants(revoked).map(g => g.key), ["mcp:a:foo"]);
  assert.deepEqual(deriveModelMessages(revoked), deriveModelMessages(events));
  assert.deepEqual(deriveSessionGrants(toLog(...history, revoke, ["approval.revoked", {}])), []);
  assert.deepEqual(deriveSessionGrants(toLog(...history, revoke, ...gate("new", { ...mcp, grantBinding: "next" }, "reject"))).map(g => g.key), ["mcp:a:foo"]);
});

test("unstarted requests are visible in the UI queue and absent from the model", () => {
  const events = toLog(user, start, second);
  assert.deepEqual(projectUiTask(events).queued, [{ id: "u2", text: "next request" }]);
  assert.deepEqual(deriveModelMessages(events), [{ role: "user", content: "make a deck" }]);
  assert.equal(projectUiTask(events).messages.length, 2);
});

test("retry lineage keeps both attempts and one user message", () => {
  const events = toLog(user, start,
    ["assistant.attempt", { turnId: "t1", outcome: "failed", reason: "network" }],
    ["turn.end", { turnId: "t1", outcome: "failed", error: "network" }],
    ["turn.start", { turnId: "t2", messageId: "u1", retryOf: "t1" }],
    ["artifact.changed", { turnId: "t2", fileId: "d", name: "Q3.pptx", path: "Q3.pptx" }],
    ["turn.end", { turnId: "t2", outcome: "completed" }]);
  const task = projectUiTask(events);
  assert.deepEqual([task.id, task.logicalTaskId, task.attempt, task.outcome], ["t2", "t1", 2, "completed"]);
  assert.deepEqual(task.history.map(run => [run.id, run.logicalTaskId, run.attempt]), [["t1", "t1", 1]]);
  assert.equal(task.messages.length, 1);
  assert.equal(task.artifact.name, "Q3.pptx");
  assert.deepEqual(deriveModelMessages(events), [{ role: "user", content: "make a deck" }]);
});

test("journal sequence splits preamble from reply even with identical timestamps", () => {
  const call = { callId: "fetch", name: "web_fetch", args: {} };
  const task = projectUiTask(toLog(user, start,
    ["step.start", { turnId: "t1", stepId: "m1", label: "Model request" }],
    ["assistant.message", { turnId: "t1", text: "I will check the source.", calls: [call] }],
    ["tool.call", { turnId: "t1", ...call }],
    ["tool.result", { turnId: "t1", callId: call.callId, text: "source" }],
    ["assistant.message", { turnId: "t1", text: "Here is the result.", calls: [] }],
    ["turn.end", { turnId: "t1", outcome: "completed" }],
  ).map(event => ({ ...event, at: 123 })));
  assert.deepEqual(task.messages.slice(1).map(message => message.phase), ["preamble", "reply"]);
  assert.equal(task.steps[0].startedAt, 123);
});

test("parallel tool results stay adjacent to their request in declared order", () => {
  const calls = ["c1", "c2"].map(callId => ({ callId, name: "read", args: {} }));
  const reply = ["assistant.message", { turnId: "t1", text: "", calls }];
  const result = id => ["tool.result", { callId: id, turnId: "t1", text: `result ${id}` }];
  const pending = toLog(user, start, reply, result("c2"));
  assert.deepEqual(deriveModelMessages(pending).map(m => m.role), ["user"]);
  const complete = deriveModelMessages(toLog(user, start, reply, result("c2"), result("c1")));
  assert.deepEqual(complete.map(m => m.role), ["user", "assistant", "tool", "tool"]);
  assert.deepEqual(complete.slice(-2).map(m => m.callId), ["c1", "c2"]);
});

test("reviewed external tools project one bounded result per dispatched call", () => {
  const call = { name: "script_run", callId: "c", args: {}, turnId: "t1" };
  const output = "x".repeat(16_383) + "\u{1f4c4}";
  const receipt = ["tool.result", { turnId: "t1", callId: "c", text: output, failed: true }];
  const events = toLog(user, start, ["tool.call", call], receipt, receipt);
  assert.deepEqual(projectUiTask(events).toolResults, [
    { kind: "script", name: "script_run", callId: "c", text: "x".repeat(16_383), failed: true, truncated: true },
  ]);
});

test("replays approval decisions and one typed network decline without queuing a turn", () => {
  const reason = "不用联网，用我粘贴的内容";
  const details = [{ label: "Purpose", value: "Read the update" }];
  const approvalScope = { network: true };
  const gate = gateId => ["gate.requested", { turnId: "t1", gateId, kind: "sandbox_escalation", question: {
    id: gateId, text: "Allow?", allowFreeform: false, details, approvalScope,
    options: [{ id: "run-script-once-a", label: "Allow" }, { id: "reject", label: "Reject" }],
  } }];
  const resolve = ["gate.resolved", { turnId: "t1", gateId: "g2", optionId: "reject", answer: "", reason, replyId: "reply" }];
  const events = toLog(user, start,
    gate("g1"), ["gate.resolved", { turnId: "t1", gateId: "g1", optionId: "run-script-once-a", answer: "" }],
    gate("g2"), resolve, resolve,
    ["turn.end", { turnId: "t1", outcome: "completed" }],
    second, ["turn.start", { turnId: "t2", messageId: "u2" }]);
  const task = projectUiTask(JSON.parse(JSON.stringify(events)));
  expectApprovals(task);
  function expectApprovals(projected) {
    const [first] = projected.history;
    assert.equal(first.question, null);
    assert.equal(first.networkDeclined, true);
    assert.deepEqual(first.resolvedApprovals.map(({ gateId, optionId, reason }) => [gateId, optionId, reason]),
      [["g1", "run-script-once-a", undefined], ["g2", "reject", reason]]);
    assert.deepEqual(first.resolvedApprovals[1].details, details);
    assert.equal(first.resolvedApprovals[1].resolvedAt, new Date(events[6].at).toISOString());
    assert.equal(projected.messages.filter(message => message.id === "reply" && message.role === "user" && message.text === reason).length, 1);
    assert.deepEqual(projected.queued, []);
  }
});

test("compaction preserves system instructions and uses the newest summary", () => {
  const events = toLog(["system.message", { text: "workspace instructions" }], user, start,
    ["compaction.applied", { throughSeq: 3, summary: "obsolete" }],
    ["compaction.applied", { throughSeq: 4, summary: "earlier work" }],
    second, ["turn.start", { turnId: "t2", messageId: "u2" }]);
  assert.deepEqual(deriveModelMessages(events), [
    { role: "system", content: "workspace instructions" },
    { role: "assistant", content: "earlier work" },
    { role: "user", content: "next request" },
  ]);
});

test("gate wording is localized and a late answer cannot clear another gate", () => {
  const gate = ["gate.requested", { turnId: "t1", gateId: "plan", kind: "pptx_outline_gate",
    question: { id: "plan", text: "Draft", allowFreeform: false, options: [{ id: "approve", label: "Begin" }] } }];
  const task = projectUiTask(toLog(user, start, gate,
    ["gate.resolved", { turnId: "t1", gateId: "different", answer: "yes" }]),
    () => ({ text: "检查大纲", approve: "开始生成" }));
  assert.equal(task.status, "awaiting-review");
  assert.equal(task.question.text, "检查大纲");
  assert.equal(task.question.options[0].label, "开始生成");
  assert.equal(gate[1].question.text, "Draft");
  const model = deriveModelMessages(toLog(user, start, gate,
    ["gate.resolved", { turnId: "t1", gateId: "different", answer: "stale" }],
    ["gate.resolved", { turnId: "t1", gateId: "plan", answer: "approved" }],
    ["gate.resolved", { turnId: "t1", gateId: "plan", answer: "duplicate" }]));
  assert.deepEqual(model.map(m => m.content), ["make a deck", "approved"]);
});

test("selections submitted with a message retain their file identity", () => {
  const reference = { fileId: "d", label: "A1", text: "revenue" };
  const events = toLog(["user.message", { ...user[1], reference }], start);
  assert.deepEqual(projectUiTask(events).messages[0].reference, reference);
  assert.deepEqual(deriveModelMessages(events)[0].reference, reference);
});

test("model and UI projections reject mixed session history", () => {
  const events = toLog(user, start);
  events[1].sessionId = "unexpected";
  for (const fn of [projectUiTask, deriveModelMessages]) assert.throws(() => fn(events), /Mixed session/);
});

test("a redelivered message cannot replace the accepted prompt or schedule another paid turn", () => {
  const events = toLog(user, start, ["turn.end", { turnId: "t1", outcome: "completed" }],
    ["user.message", { messageId: "u1", text: "redelivered with different text" }]);
  assert.equal(new SessionQueue([]).next(events, "live").reason, "empty");
  assert.deepEqual(projectUiTask(events).messages.map(m => m.text), ["make a deck"]);
  assert.deepEqual(deriveModelMessages(events).map(m => m.content), ["make a deck"]);
});

test("parallel image versions retain start order and the series stays active until all finish", () => {
  const events = toLog(user,
    ["turn.start", { turnId: "v1", documentType: "img", messageId: "u1" }],
    ["turn.start", { turnId: "v2", documentType: "img", messageId: "u1" }],
    ["turn.end", { turnId: "v2", outcome: "completed" }]);
  const series = projectUiTask(events);
  assert.equal(series.status, "writing");
  assert.equal(series.outcome, undefined);
  assert.deepEqual(series.image.runs, [
    { taskId: "v1", status: "running", prompt: "make a deck" },
    { taskId: "v2", status: "done", prompt: "make a deck" },
  ]);
  assert.deepEqual(series.history, []);
  assert.equal(series.messages.length, 1);
  const final = projectUiTask([...events, { ...events.at(-1), seq: 6, payload: { turnId: "v1", outcome: "failed", error: "image failed" } }]);
  assert.equal(final.image.runs[0].error, "image failed");
  assert.equal(final.status, "done");
});

test("N27-01 a review staging file cannot replace the public result during replay", () => {
  const artifact = path => ["artifact.changed", { turnId: "t1", fileId: "d", path, name: "Brief.docx" }];
  for (const privatePath of ["/desk/.officedex-proposal-123/Brief.docx", String.raw`D:\desk\.officedex-proposal-1\Brief.docx`]) {
    assert.equal(projectUiTask(toLog(user, start, artifact(privatePath))).artifact, undefined);
    assert.deepEqual(projectUiTask(toLog(user, start, artifact("/desk/Brief.docx"), artifact(privatePath))).artifact,
      { path: "/desk/Brief.docx", name: "Brief.docx" });
  }
});

test("office_create_document projects a live format before publication and a clean receipt afterwards", () => {
  for (const documentType of ["xlsx", "docx", "pptx", "pdf"]) {
    const name = `Sales.${documentType}`;
    const args = { documentType, prompt: "private brief", ...(documentType !== "pptx" && { fileName: name }) };
    const rows = [user, ["turn.start", { turnId: "t1", messageId: "u1" }],
      ["step.start", { turnId: "t1", stepId: "m1", label: "Model request" }],
      ["tool.call", { turnId: "t1", callId: "create", name: "office_create_document", args }]];
    const live = projectUiTask(toLog(...rows));
    if (documentType === "pdf") {
      assert.equal(live.documentType, undefined);
      continue;
    }
    assert.equal(live.documentType, documentType);
    assert.equal(live.steps[0].calls[0].target, args.fileName ?? "PPTX");
    const receipt = { fileId: "f1", path: `/project/${name}`, name };
    const task = projectUiTask(toLog(...rows,
      ["artifact.changed", { turnId: "t1", ...receipt }],
      ["tool.result", { turnId: "t1", callId: "create", text: JSON.stringify({ status: "created", ...receipt }) }]));
    assert.deepEqual(task.artifact, { path: receipt.path, name, ...(documentType === "xlsx" && { fileId: "f1" }) });
    assert.equal(task.steps[0].calls[0].summary, name);
  }
});

test("projects tool call targets, summaries, durations, and plan updates onto steps", () => {
  const events = toLog(
    user,
    start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "c1", name: "web_search", args: { query: "DoTA2 7.42a patch" } }],
    ["tool.call", { turnId: "t1", callId: "c2", name: "plan_update", args: { steps: [
      { title: "Search patch notes", status: "done" },
      { title: "Draft slides", status: "in_progress" },
    ] } }],
    ["tool.result", { turnId: "t1", callId: "c1", text: JSON.stringify({ query: "DoTA2 7.42a patch", results: [{ title: "A" }, { title: "B" }] }) }],
    ["tool.result", { turnId: "t1", callId: "c2", text: JSON.stringify({ updated: true, completed: 1, total: 2, steps: [] }) }],
    ["step.end", { turnId: "t1", stepId: "s1" }],
  );
  const task = projectUiTask(events);
  assert.equal(task.steps.length, 1);
  assert.equal(task.steps[0].state, "done");
  assert.equal(task.steps[0].calls.length, 2);
  assert.deepEqual(task.steps[0].calls[0], {
    callId: "c1",
    name: "web_search",
    target: "DoTA2 7.42a patch",
    status: "done",
    sourceLookup: "found",
    summary: "2 results",
    durationMs: 2,
  });
  assert.equal(task.plan.length, 2);
  assert.equal(task.phase, "Draft slides");
});

test("keeps full source lookup targets for tooltips and external links", () => {
  const query = "release notes ".repeat(12).trim();
  const url = `https://example.org/news/${"a".repeat(120)}?lang=en#changes`;
  const task = projectUiTask(toLog(user, start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "search", name: "web_search", args: { query } }],
    ["tool.call", { turnId: "t1", callId: "fetch", name: "web_fetch", args: { url } }],
  ));
  assert.deepEqual(task.steps[0].calls.map(call => call.target), [query, url]);
});

test("distinguishes empty and unavailable lookups from obtaining source material", () => {
  const lookup = (callId, name, result) => [
    ["tool.call", { turnId: "t1", callId, name, args: {} }],
    ["tool.result", { turnId: "t1", callId, text: JSON.stringify(result) }],
  ];
  const empty = [
    user, start, ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ...lookup("first", "web_search", { results: [] }),
    ...lookup("challenged", "web_search", { results: [], unavailable: true, status: 202 }),
    ...lookup("last", "web_search", { results: [] }),
  ];
  const task = projectUiTask(toLog(...empty));
  assert.equal(task.sourceLookup, "empty");
  assert.deepEqual(task.steps[0].calls.map(call => call.sourceLookup), ["empty", "unavailable", "empty"]);
  assert.ok(task.steps[0].calls.every(call => call.summary === undefined));
  const recovered = projectUiTask(toLog(...empty,
    ...lookup("fetch", "web_fetch", { text: "Official patch notes" }),
    ...lookup("fallback", "web_fetch", { text: "   " }),
  ));
  assert.equal(recovered.sourceLookup, "found");
  assert.equal(recovered.steps[0].calls.at(-1).sourceLookup, "empty");
});

test("a superseded lookup does not create a source failure", () => {
  const task = projectUiTask(toLog(user, start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "old", name: "web_search", args: { query: "old requirements" } }],
    ["tool.result", { turnId: "t1", callId: "old", failed: true, superseded: true, text: "The user changed the task" }],
  ));
  assert.equal(task.sourceLookup, undefined);
  assert.equal(task.steps[0].calls[0].status, "skipped");
});

test("does not leak raw Model request into task.phase and projects persisted reasoning onto its step", () => {
  const running = projectUiTask(toLog(user, start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
  ));
  assert.equal(running.phase, "");
  assert.equal(running.steps[0].reasoning, undefined);

  const completed = projectUiTask(toLog(user, start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["assistant.message", { turnId: "t1", text: "Done.", reasoning: "Checked totals first." }],
    ["step.end", { turnId: "t1", stepId: "s1" }],
    ["turn.end", { turnId: "t1", outcome: "completed" }],
  ));
  assert.equal(completed.steps[0].reasoning, "Checked totals first.");
  assert.equal(completed.phase, "");
  assert.equal(completed.journalSeq, 7);
});

test("clears completed plan phase on subsequent generic Model request step and ignores invalid journal reasoning", () => {
  const events = toLog(
    user,
    start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "p1", name: "plan_update", args: { steps: [
      { title: "Draft slides", status: "in_progress" },
    ] } }],
    ["tool.result", { turnId: "t1", callId: "p1", text: "{}" }],
    ["step.end", { turnId: "t1", stepId: "s1" }],
    ["step.start", { turnId: "t1", stepId: "s2", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "p2", name: "plan_update", args: { steps: [
      { title: "Draft slides", status: "done" },
    ] } }],
    ["tool.result", { turnId: "t1", callId: "p2", text: "{}" }],
    ["step.end", { turnId: "t1", stepId: "s2" }],
    ["step.start", { turnId: "t1", stepId: "s3", label: "Model request" }],
    ["assistant.message", { turnId: "t1", text: "Finished", reasoning: 123 }],
  );
  const task = projectUiTask(events);
  assert.equal(task.phase, "");
  assert.equal(task.steps[2].reasoning, undefined);

  const oversized = projectUiTask(toLog(
    user,
    start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["assistant.message", { turnId: "t1", text: "Ok", reasoning: "a".repeat(16_383) + "\uD83D\uDE80" }],
  ));
  assert.equal(oversized.steps[0].reasoning.length, 16_383);
});

test("projects generation step.end label, bounded reasoning, outline, and failed state", () => {
  const events = toLog(
    user,
    start,
    ["step.start", { turnId: "t1", stepId: "t1:1:gen:1", label: "Expanding slides" }],
    ["step.end", {
      turnId: "t1",
      stepId: "t1:1:gen:1",
      label: "Wrote 2 validated slides",
      reasoning: "[Slide 1]\nOpening hook.\n\n[Slide 2]\nPatch metrics.",
      outline: [
        { slide: 1, title: "Overview", state: "ready" },
        { slide: 2, title: "Metrics", state: "ready" },
      ],
    }],
    ["step.start", { turnId: "t1", stepId: "t1:1:gen:2", label: "Assembling deck" }],
    ["step.end", { turnId: "t1", stepId: "t1:1:gen:2", reasoning: "Pack error.", failed: true }],
  );
  const task = projectUiTask(events);
  assert.equal(task.steps[0].label, "Wrote 2 validated slides");
  assert.equal(task.steps[0].state, "done");
  assert.equal(task.steps[0].reasoning, "[Slide 1]\nOpening hook.\n\n[Slide 2]\nPatch metrics.");
  assert.equal(task.steps[1].state, "active");
  assert.equal(task.steps[1].reasoning, "Pack error.");
  assert.equal(task.outline?.length, 2);
});

test("session.moved updates projected folderId and sessionFolderId", () => {
  const events = toLog(
    user,
    start,
    ["turn.end", { turnId: "t1", outcome: "completed" }],
    ["session.moved", { folderId: "project-b" }],
    ["session.moved", { folderId: "project-c" }],
  );
  assert.equal(sessionFolderId(events), "project-c");
  assert.equal(projectUiTask(events).folderId, "project-c");
});

test("unpacks mcp_call_tool metadata and hides successful mcp_describe_tool calls", () => {
  const events = toLog(
    user,
    start,
    ["step.start", { turnId: "t1", stepId: "s1", label: "Model request" }],
    ["tool.call", { turnId: "t1", callId: "d1", name: "mcp_describe_tool", args: { serverId: "mcp-notion", toolName: "notion-search" } }],
    ["tool.result", { turnId: "t1", callId: "d1", text: JSON.stringify({ toolName: "notion-search" }) }],
    ["tool.call", { turnId: "t1", callId: "c1", name: "mcp_call_tool", args: { serverId: "mcp-notion", toolName: "notion-search", arguments: { query: "Q3 roadmap" } } }],
    ["tool.result", { turnId: "t1", callId: "c1", text: JSON.stringify([{ type: "text", text: "Found 2 pages" }]) }],
    ["tool.call", { turnId: "t1", callId: "d2", name: "mcp_describe_tool", args: { serverId: "mcp-notion", toolName: "missing_tool" } }],
    ["tool.result", { turnId: "t1", callId: "d2", failed: true, text: "Tool unavailable" }],
  );
  const task = projectUiTask(events);
  // Successful mcp_describe_tool (d1) is hidden; real call (c1) and failed describe (d2) remain.
  assert.deepEqual(task.steps[0].calls.map(c => c.callId), ["c1", "d2"]);
  assert.equal(task.steps[0].calls[0].serverId, "mcp-notion");
  assert.equal(task.steps[0].calls[0].toolName, "notion-search");
  assert.equal(task.steps[0].calls[0].target, "Q3 roadmap");
  assert.equal(task.toolResults.length, 2);
  assert.equal(task.toolResults[0].serverId, "mcp-notion");
  assert.equal(task.toolResults[0].toolName, "notion-search");
  assert.deepEqual(task.toolResults[0].arguments, { query: "Q3 roadmap" });
  assert.equal(task.toolResults[1].callId, "d2");
  assert.equal(task.toolResults[1].failed, true);
});
