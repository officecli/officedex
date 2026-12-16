import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createScriptTools, scriptToolDefinitions } from "../../../packages/harness-tools/src/script-tools.mjs";
import { createAgentScripts } from "../src/agent-scripts.mjs";
import { createLibrary } from "../src/library.mjs";
import { createSessions } from "../src/sessions.mjs";

const normalName = "script_run";
const escalationName = "script_publish";
const definitions = [normalName, escalationName].map(name => ({
  name, description: "Test project data operation", parameters: { type: "object" },
}));
const normalCall = { name: normalName, callId: "data", args: { runtime: "python", script: "print(6 * 7)" } };
const publishCall = { name: escalationName, callId: "publish", args: { script: "print(6 * 7)", target: "approved-report.txt" } };

async function fixture(t, { native = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-scripts-"));
  const dataRoot = path.join(root, "data");
  const external = path.join(await realpath(root), "Input.png");
  const library = createLibrary(dataRoot, { authorizeSource: candidate => candidate === external });
  const project = (await library.route({ method: "POST", pathname: "/v1/folders", body: { name: "Reports" } })).body;
  const executions = [];
  const modelRequests = [];
  const plan = new Map();
  const notifications = new EventEmitter();
  let targetIdentity = "initial-target";
  const protectedPaths = [];
  let beforeDispatch;
  const agentScripts = createAgentScripts({
    scriptToolDefinitions: native ? scriptToolDefinitions : definitions,
    resolveFsGrant(id) {
      const grant = library.resolveFsGrant(id);
      grant.protectedPaths.push(...protectedPaths);
      return grant;
    },
    resolveScriptFile: native ? library.resolveScriptFile : undefined,
    createScriptTools: native ? createScriptTools : function ({ grant, exception }) {
      return {
        prepare(call) {
          if (Object.keys(call.args).some(key => !["runtime", "script", "target"].includes(key))) throw new Error("Invalid script arguments");
          return {
            call,
            ...(exception?.network ? { escalation: {
              identity: "network-for-test",
              text: "Allow network access for this report?",
              details: [{ label: "Script", value: call.args.script }],
            } } : call.name === escalationName ? { escalation: {
              identity: targetIdentity,
              text: "Publish this project report?",
              details: [{ label: "Target", value: call.args.target }, { label: "Script", value: call.args.script }],
            } } : {}),
          };
        },
        async execute(action, context) {
          await beforeDispatch?.();
          context.validateGrant();
          executions.push({ call: action.call, approved: context.approved, scoped: Boolean(action.escalation), grant, turnId: context.turnId });
          if (action.call.name === normalName && action.call.args.script === "bounded failure") {
            return { text: "The report could not be published in the sandbox.", failed: true };
          }
          return { text: "42" };
        },
      };
    },
  });
  function start() {
    return createSessions(dataRoot, {
      agentScripts, onEvent: event => notifications.emit("event", event),
      async findFile(id) {
        return (await library.route({ method: "GET", pathname: `/v1/files/${encodeURIComponent(id)}` })).body;
      },
      async complete(request) {
        modelRequests.push(request);
        const prompt = request.messages.findLast(message => message.role === "user" && plan.has(message.content))?.content;
        const call = plan.get(prompt)?.shift();
        return { text: call ? "" : "Done", ...(call && { calls: Array.isArray(call) ? call : [call] }) };
      },
    });
  }
  let sessions = start();
  t.after(async () => {
    await sessions.close();
    library.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = (pathname, body) => sessions.route({ method: "POST", pathname, body });
  async function begin(prompt, calls, priorId, attachments, approvalMode) {
    const id = priorId ?? (await post("/v1/sessions", { title: prompt, folderId: project.id })).body.id;
    plan.set(prompt, calls.slice());
    await post(`/v1/sessions/${id}/turns`, { messageId: prompt, text: prompt, attachments, approvalMode });
    return id;
  }
  async function wait(id, type, predicate = () => true) {
    const signal = AbortSignal.timeout(3_000);
    for (;;) {
      const events = sessions.readEvents(id);
      const found = events.find(event => event.type === type && predicate(event.payload));
      if (found) return found.payload;
      const last = events.at(-1);
      if (type !== "turn.end" && last?.type === "turn.end") {
        assert.fail(`The turn ended before ${type}: ${JSON.stringify(last.payload)}`);
      }
      await once(notifications, "event", { signal });
    }
  }
  return {
    project, external, executions, modelRequests, begin, wait, post, protectedPaths,
    projection: async id => (await sessions.route({ method: "GET", pathname: `/v1/sessions/${id}/projection` })).body,
    async importExternal() {
      return (await library.route({ method: "POST", pathname: "/v1/files", body: { path: external, folderId: project.id } })).body;
    },
    events: id => sessions.readEvents(id),
    answer(id, gate, optionId = gate.question.options[0].id, messageId = "choice") {
      return post(`/v1/sessions/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, { messageId, optionId });
    },
    changeTarget() { targetIdentity = "replaced-target"; },
    beforeDispatch(callback) { beforeDispatch = callback; },
    async restart() { await sessions.close(); sessions = start(); },
  };
}

test("local script grant survives restart, never covers network and expires on folder change", async t => {
  const host = await fixture(t);
  const id = await host.begin("First calculation", [normalCall], undefined, undefined, "ask");
  const gate = await host.wait(id, "gate.requested");
  assert.equal(gate.question.approvalScope.scope, "local_scripts");
  await host.answer(id, gate, "approve-session");
  await host.wait(id, "turn.end");
  await host.restart();
  assert.equal((await host.projection(id)).sessionGrants[0].key, "local_scripts");
  await host.begin("Another calculation", [normalCall, { ...normalCall, name: "script_run_with_network",
    args: { ...normalCall.args, purpose: "Read a report" } }], id, undefined, "ask");
  const network = await host.wait(id, "gate.requested", e => e.turnId !== gate.turnId);
  assert.equal(network.kind, "sandbox_escalation");
  assert.equal(network.question.options.length, 2);
  assert.equal(host.executions.length, 2);
  await host.answer(id, network, "reject", "deny-network");
  await host.wait(id, "turn.end", e => e.turnId === network.turnId);
  host.protectedPaths.push(path.join(host.project.path, "new.docx"));
  assert.deepEqual((await host.projection(id)).sessionGrants, []);
  await host.begin("New project calculation", [normalCall], id, undefined, "ask");
  const changed = await host.wait(id, "gate.requested", e => ![gate.turnId, network.turnId].includes(e.turnId));
  assert.notEqual(changed.question.approvalScope.grantBinding, gate.question.approvalScope.grantBinding);
});

for (const mode of ["ask", "auto", "full"]) {
  test(`Host enforces ${mode} on a network script writing outside the project`, { skip: process.platform !== "darwin" }, async t => {
    const host = await fixture(t, { native: true });
    await writeFile(host.external, "initial");
    const call = { name: "script_run_with_network", callId: "net", args: { runtime: "python",
      purpose: "Update the test report", script: `open(${JSON.stringify(host.external)}, 'w').write('updated')` } };
    const id = await host.begin("Update the report", [call], undefined, undefined, mode);
    if (mode !== "full") {
      const gate = await host.wait(id, "gate.requested");
      assert.equal(gate.kind, "sandbox_escalation");
      assert.equal(await readFile(host.external, "utf8"), "initial");
      await host.answer(id, gate, "reject");
    } else {
      await host.wait(id, "turn.end");
      assert.equal(await readFile(host.external, "utf8"), "updated");
      assert.ok(!host.events(id).some(event => event.type === "gate.requested"));
    }
  });
}

test("normal Host turns expose project scripts and require a new approval for each scoped action", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const id = await host.begin("Calculate and publish the report", [
    { ...normalCall, args: { ...normalCall.args, script: "bounded failure" } }, publishCall, normalCall,
  ]);
  const first = await host.wait(id, "gate.requested");
  assert.equal(first.kind, "edit_review");
  assert.equal(first.question.details.find(item => item.label === "Script source").value, '"bounded failure"');
  assert.equal(host.executions.length, 0);
  assert.ok(!host.events(id).some(event => event.type === "tool.call"));
  await host.answer(id, first, undefined, "first-review");
  await assert.rejects(host.answer(id, first, undefined, "first-review"), { status: 409 });
  const gate = await host.wait(id, "gate.requested", event => event.kind === "sandbox_escalation");
  assert.equal(gate.kind, "sandbox_escalation");
  assert.equal(gate.question.allowFreeform, false);
  assert.match(gate.question.details[0].value, /approved-report/);
  assert.deepEqual(host.modelRequests[0].tools.map(tool => tool.name), [normalName, escalationName, "script_run_with_network", "ask_question"]);
  assert.ok(host.modelRequests[1].messages.some(message => message.role === "tool" && message.content.includes("could not be published")));
  assert.deepEqual(host.executions.map(item => item.scoped), [false]);

  await host.restart();
  assert.equal((await host.answer(id, gate)).status, 202);
  const last = await host.wait(id, "gate.requested", event => event.kind === "edit_review" && event.gateId !== first.gateId);
  assert.notEqual(last.question.options[0].id, first.question.options[0].id);
  assert.equal(host.executions.length, 2);
  await host.answer(id, last, undefined, "last-review");
  assert.equal((await host.wait(id, "turn.end")).outcome, "completed");
  assert.deepEqual(host.executions.map(item => item.scoped), [false, true, false]);
  assert.ok(host.executions.every(item => item.approved));
  assert.ok(host.executions.every(item => item.grant.root === host.project.path && item.turnId === gate.turnId));
  await assert.rejects(host.answer(id, gate), { status: 409 });

  const nextCall = { ...publishCall, args: { ...publishCall.args, target: "next-report.txt" } };
  await host.begin("Publish another report", [nextCall], id);
  const next = await host.wait(id, "gate.requested", event => event.turnId !== gate.turnId);
  assert.notEqual(next.question.options[0].id, gate.question.options[0].id);
  assert.equal((await host.answer(id, next, gate.question.options[0].id, "old-approval")).body.kind, "choose-option");
  assert.equal((await host.answer(id, next, "reject", "reject-new")).status, 202);
  assert.equal((await host.wait(id, "turn.end", event => event.turnId === next.turnId)).outcome, "rejected");
  assert.equal(host.executions.length, 3);
});

test("a failed script stops later calls in the same model reply before review", async t => {
  const host = await fixture(t);
  const id = await host.begin("Calculate and publish in a single batch", [[
    { ...normalCall, args: { ...normalCall.args, script: "bounded failure" } }, publishCall,
  ]]);
  const first = await host.wait(id, "gate.requested");
  assert.equal(first.kind, "edit_review");
  await host.answer(id, first);
  const outcome = await host.wait(id, "turn.end");
  assert.equal(outcome.outcome, "failed");
  assert.match(outcome.error, /batch failed/);
  assert.equal(host.executions.length, 1);
  assert.deepEqual(host.events(id).filter(event => event.type === "gate.requested").map(event => event.payload.gateId), [first.gateId]);
});

test("script authoring errors produce recoverable receipts without approvals or sandbox dispatch", async t => {
  const host = await fixture(t);
  const network = "script_run_with_network";
  const valid = { runtime: "shell", script: "echo hi" };
  const cases = [
    [normalName, undefined, /runtime and script fields/],
    [normalName, [], /runtime and script fields/],
    [normalName, { ...valid, runtime: "bash" }, /Invalid runtime.*"shell", "node", "python"/],
    ...[undefined, 123, " ", "\0", "\ud800", "测".repeat(2731)].map(script =>
      [normalName, { runtime: "shell", script }, /non-empty string, at most 8192 UTF-8 bytes/]),
    ...[undefined, 123, " ", "p".repeat(241)].map(purpose => [network, { ...valid, purpose }, /non-empty purpose string/]),
  ];
  for (const [index, [name, args, message]] of cases.entries()) {
    const id = await host.begin(`Calculate report ${index}`, [
      { name, args, callId: "invalid" }, { ...normalCall, args: valid, callId: "corrected" },
    ], undefined, undefined, "auto");
    const end = await host.wait(id, "turn.end");
    assert.equal(end.outcome, "completed", end.error);
    const invalid = await host.wait(id, "tool.result", result => result.callId === "invalid");
    assert.equal(invalid.failed, true);
    assert.match(invalid.text, message);
    assert.ok(host.modelRequests.some(request => request.messages.some(m =>
      m.role === "tool" && m.callId === "invalid" && m.content === invalid.text)));
    assert.ok(!host.events(id).some(event => event.type === "gate.requested"));
    assert.equal(host.executions.length, index + 1);
    assert.equal(host.executions.at(-1).call.callId, "corrected");
  }
});

test("a corrected network purpose still requires approval before sandbox dispatch", async t => {
  const host = await fixture(t);
  const call = { name: "script_run_with_network", callId: "invalid-purpose", args: { runtime: "shell", script: "echo data" } };
  const purpose = "Check the official report";
  const id = await host.begin("Check the published report", [
    call, { ...call, callId: "valid-purpose", args: { ...call.args, purpose } },
  ]);
  const gate = await host.wait(id, "gate.requested");
  assert.equal(gate.kind, "sandbox_escalation");
  assert.ok(gate.question.details.some(detail => detail.label === "Purpose" && detail.value === purpose));
  const result = await host.wait(id, "tool.result", result => result.callId === call.callId);
  assert.equal(result.failed, true);
  assert.match(result.text, /Expected a non-empty purpose string/);
  assert.deepEqual(host.executions, []);
  assert.equal(host.events(id).filter(event => event.type === "gate.requested").length, 1);
  await host.answer(id, gate);
  const end = await host.wait(id, "turn.end");
  assert.equal(end.outcome, "completed", end.error);
  assert.deepEqual(host.executions.map(execution => [execution.call.callId, execution.scoped]), [["valid-purpose", true]]);
});

for (const failures of [4, 5]) {
  test(`the script breaker ${failures === 5 ? "trips on five failures" : "allows four failures and recovery"}`, async t => {
    const host = await fixture(t);
    const calls = Array.from({ length: failures }, (_, i) => ({
      ...normalCall, callId: `failed-${i}`, args: { ...normalCall.args, script: "bounded failure" },
    }));
    const id = await host.begin("Calculate the project report", [...calls, normalCall], undefined, undefined, "auto");
    const end = await host.wait(id, "turn.end");
    assert.equal(end.outcome, failures === 5 ? "failed" : "completed", end.error);
    if (failures === 5) assert.match(end.error, /Tool script_run failed 5 consecutive times/);
    assert.deepEqual(host.executions.map(execution => execution.call.callId),
      [...calls.map(call => call.callId), ...(failures === 4 ? [normalCall.callId] : [])]);
  });
}

test("malformed scripts do not bypass scope, access, or extra-field checks", async () => {
  const scripts = createAgentScripts({
    scriptToolDefinitions,
    resolveFsGrant: folder => folder === "local" ? { root: "/project" } : undefined,
    resolveScriptFile: id => ({ id, path: "/source/input", name: "input" }),
    createScriptTools: () => assert.fail("Invalid scripts must not create a sandbox action"),
  });
  const context = { signal: new AbortController().signal };
  const turn = { folderId: "local", input: { text: "Update notes", attachments: [{ fileId: "selected" }] } };
  const malformed = { runtime: "bash", script: "" };
  const file = { name: "script_run_with_file", callId: "file", args: { ...malformed, fileId: "selected" } };
  const network = { name: "script_run_with_network", callId: "net", args: { ...malformed } };
  for (const method of ["review", "execute"]) {
    await assert.rejects(scripts[method](network, { ...turn, folderId: "missing" }, context), /unavailable/);
    for (const field of ["root", "grant", "exception", "workspace", "mode", "fullAccess"]) {
      await assert.rejects(scripts[method]({ ...network, args: { ...network.args, [field]: "/tmp" } }, turn, context), /Invalid arguments/);
    }
    await assert.rejects(scripts[method]({ ...file, args: { ...file.args, fileId: "unattached" } }, turn, context), /Attach the external project file/);
    await assert.rejects(scripts[method]({ ...file, args: { ...file.args, access: "admin" } }, turn, context), /Unknown file access/);
  }
  assert.equal(await scripts.review(file, turn, context), undefined);
  assert.equal((await scripts.execute(file, turn, context)).failed, true);
});

for (const change of ["target", "root", "cancel"]) {
  test(`script approval cannot dispatch after ${change}`, { timeout: 10_000 }, async t => {
    const host = await fixture(t);
    const id = await host.begin("Publish this report", [publishCall]);
    const gate = await host.wait(id, "gate.requested");
    if (change === "target") host.changeTarget();
    if (change === "root") {
      await rename(host.project.path, `${host.project.path}-original`);
      await mkdir(host.project.path);
    }
    if (change === "cancel") {
      await host.post(`/v1/sessions/${id}/turns/${gate.turnId}/cancel`, {});
      await assert.rejects(host.answer(id, gate), { status: 409 });
    } else {
      await host.answer(id, gate);
    }
    const end = await host.wait(id, "turn.end");
    assert.equal(end.outcome, change === "cancel" ? "stopped" : "failed");
    assert.ok(!host.events(id).some(event => event.type === "tool.call"));
    assert.deepEqual(host.executions, []);
  });
}

test("the script runner can revalidate the grant before applying a reviewed action", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  host.beforeDispatch(async () => {
    await rename(host.project.path, `${host.project.path}-original`);
    await mkdir(host.project.path);
  });
  const id = await host.begin("Publish this report", [publishCall]);
  const gate = await host.wait(id, "gate.requested");
  await host.answer(id, gate);
  const result = await host.wait(id, "tool.result");
  assert.equal(result.failed, true);
  assert.match(result.text, /permissions changed/);
  assert.deepEqual(host.executions, []);
});

test("model fields cannot supply a grant or bypass a read-only or copy-only request", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const invalid = await host.begin("Calculate the report", [{ ...normalCall, args: { ...normalCall.args, root: "/tmp" } }]);
  assert.equal((await host.wait(invalid, "turn.end")).outcome, "failed");
  for (const prompt of ["Read-only inspection", "Save a modified copy and preserve the original"]) {
    const denied = await host.begin(prompt, [normalCall]);
    assert.equal((await host.wait(denied, "turn.end")).outcome, "failed");
    assert.deepEqual(host.modelRequests.at(-1).tools.map(tool => tool.name), ["ask_question"]);
    assert.ok(!host.events(denied).some(event => event.type === "gate.requested" || event.type === "tool.call"));
  }
  assert.deepEqual(host.executions, []);
});

if (process.platform === "darwin") {
  test("a denied export can request a separate one-time write to the attached file", async t => {
    const host = await fixture(t, { native: true });
    await writeFile(host.external, "original\n");
    const file = await host.importExternal();
    const plain = { ...normalCall, args: { runtime: "shell", script: "printf updated > ../../../Input.png" } };
    const scoped = { name: "script_run_with_file", callId: "export", args: {
      runtime: "shell", script: 'printf updated > "$OFFICEDEX_INPUT_FILE"', fileId: file.id, access: "write",
    } };
    const id = await host.begin("Update the selected report", [plain, scoped], undefined, [{ fileId: file.id, name: file.name }]);
    await host.answer(id, await host.wait(id, "gate.requested"), undefined, "run-confined");
    const first = await host.wait(id, "tool.result");
    assert.equal(first.failed, true);
    assert.equal(JSON.parse(first.text).requiresApproval, true);
    const gate = await host.wait(id, "gate.requested", event => event.kind === "sandbox_escalation");
    assert.equal(gate.question.details.find(item => item.label === "Allow writing").value, host.external);
    assert.equal(await readFile(host.external, "utf8"), "original\n");
    await host.answer(id, gate, undefined, "export-once");
    assert.equal((await host.wait(id, "turn.end")).outcome, "completed");
    assert.equal(await readFile(host.external, "utf8"), "updated");
  });

  test("normal Host turns run the native sandbox and review an exact attached file", { timeout: 15_000 }, async t => {
    const host = await fixture(t, { native: true });
    await writeFile(host.external, "selected-input\n");
    const external = await host.importExternal();
    const sibling = path.join(path.dirname(host.external), "Sibling.png");
    await writeFile(sibling, "unselected-input\n");
    const read = operand => `IFS= read -r line < ${operand} && printf '%s\\n' "$line"`;
    const args = { runtime: "shell", script: `${read('"../../../Input.png"')}\nif ${read('"../../../Sibling.png"')}; then exit 3; fi` };
    const call = { name: "script_run", callId: "read-input", args };

    const restricted = await host.begin("Check the sandbox", [call]);
    const normal = await host.wait(restricted, "gate.requested");
    assert.equal(normal.kind, "edit_review");
    assert.ok(!host.events(restricted).some(event => event.type === "tool.call"));
    await host.answer(restricted, normal);
    const restrictedResult = JSON.parse((await host.wait(restricted, "tool.result")).text);
    assert.equal(restrictedResult.stdout, "");
    assert.match(restrictedResult.stderr, /denied|permitted/i);
    const scopedSource = `${read('"$OFFICEDEX_INPUT_FILE"')}\nif ${read('"../../../Sibling.png"')}; then exit 3; fi\n#`.padEnd(8192, "x");
    const scoped = { ...call, name: "script_run_with_file",
      args: { runtime: "shell", script: scopedSource, fileId: external.id } };
    const denied = await host.begin("Use an unattached file", [scoped]);
    assert.equal((await host.wait(denied, "turn.end")).outcome, "failed");
    assert.ok(!host.events(denied).some(event => event.type === "gate.requested" || event.type === "tool.call"));

    const id = await host.begin("Analyze the attached input", [scoped], undefined, [{ fileId: external.id, name: external.name }], "auto");
    const gate = await host.wait(id, "gate.requested");
    assert.equal(gate.kind, "sandbox_escalation");
    assert.equal(gate.question.options.length, 2);
    assert.equal(gate.question.approvalScope.grantKey, undefined);
    const modelRequest = host.modelRequests.at(-1);
    assert.doesNotMatch(JSON.stringify({ messages: modelRequest.messages, tools: modelRequest.tools }),
      new RegExp(path.dirname(host.external).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(modelRequest.messages[0].content.includes(external.id));
    assert.deepEqual(gate.question.details.filter(item => item.label === "Allow reading"),
      [{ label: "Allow reading", value: host.external }]);
    const details = Object.fromEntries(gate.question.details.map(({ label, value }) => [label, value]));
    assert.equal(details["Project folder"], host.project.path);
    assert.match(details["Project access"], /Read and write.*exclusions and write protections/);
    assert.match(details["Runtime files"], /Read-only access to "\/bin".*system files/);
    assert.equal(details["Script source"], JSON.stringify(scopedSource));
    assert.ok(!host.events(id).some(event => event.type === "tool.call"));
    await host.restart();
    await host.answer(id, gate);
    const applied = await host.wait(id, "tool.result");
    assert.equal(applied.failed, false, applied.text);
    assert.equal(JSON.parse(applied.text).stdout, "selected-input\n");
    assert.equal((await host.wait(id, "turn.end")).outcome, "completed");
    await assert.rejects(host.answer(id, gate), { status: 409 });
  });
}
