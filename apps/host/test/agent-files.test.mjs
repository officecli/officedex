import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createFsTools, fsToolDefinitions } from "../../../packages/harness-tools/src/fs-tools.mjs";
import { createAgentFiles } from "../src/agent-files.mjs";
import { createLibrary } from "../src/library.mjs";
import { createSessions } from "../src/sessions.mjs";

const defaultId = "folder:default";

async function fixture(t) {
  const temp = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-agent-files-"));
  const userData = path.join(temp, "data");
  t.after(() => rm(temp, { recursive: true, force: true }));
  const external = path.join(await realpath(temp), "Picked.docx");
  const openLibrary = () => createLibrary(userData, { authorizeSource: candidate => candidate === external });
  let library = openLibrary();
  t.after(() => library.close());
  const request = async (method, pathname, body) => (await library.route({ method, pathname, body })).body;
  const workspace = await request("GET", `/v1/folders/${defaultId}`);
  const alpha = await request("POST", "/v1/folders", { name: "Alpha" });
  const beta = await request("POST", "/v1/folders", { name: "Beta" });
  const agentFiles = createAgentFiles({
    resolveFsGrant: id => library.resolveFsGrant(id), fsToolDefinitions, createFsTools,
  });
  const calls = new Map();
  const requests = new Map();
  const emitter = new EventEmitter();
  function start() {
    return createSessions(userData, {
      agentFiles,
      onEvent: event => emitter.emit("session", event),
      async complete(modelRequest) {
        const prompt = modelRequest.messages.findLast(message => message.role === "user").content;
        const round = requests.get(prompt) ?? [];
        round.push(modelRequest);
        requests.set(prompt, round);
        if (round.length === 1 && calls.has(prompt)) return { text: "", calls: [calls.get(prompt)] };
        return { text: "Done." };
      },
    });
  }
  let sessions = start();
  t.after(() => sessions.close());
  async function requestSession(method, pathname, body) {
    return (await sessions.route({ method, pathname, body })).body;
  }
  async function begin(folderId, prompt, name, args) {
    const { id } = await requestSession("POST", "/v1/sessions", { title: prompt, folderId });
    if (name) calls.set(prompt, { callId: "fscall", name, args });
    await requestSession("POST", `/v1/sessions/${id}/turns`, { messageId: "input", text: prompt });
    return id;
  }
  async function event(id, type, occurrence = 1) {
    const signal = AbortSignal.timeout(3_000);
    for (;;) {
      const match = sessions.readEvents(id).filter(event => event.type === type)[occurrence - 1];
      if (match) return match.payload;
      await once(emitter, "session", { signal });
    }
  }
  async function answer(id, gate, optionId = gate.question.options[0].id) {
    return requestSession("POST", `/v1/sessions/${id}/gates/${encodeURIComponent(gate.gateId)}/resolve`, {
      messageId: "decision", optionId,
    });
  }
  return {
    requestSession, calls,
    userData, external, get library() { return library; }, request, workspace, alpha, beta, requests, begin, event, answer,
    events: id => sessions.readEvents(id),
    async restart(beforeOpen) {
      await sessions.close();
      library.close();
      try { beforeOpen?.(); }
      finally { library = openLibrary(); }
      sessions = start();
    },
  };
}

test("new project files share routine approval; overwrite stays one-shot and reset is journaled", async t => {
  const host = await fixture(t);
  const { id } = await host.requestSession("POST", "/v1/sessions", { title: "Files", folderId: host.alpha.id });
  const post = (op, body) => host.requestSession("POST", `/v1/sessions/${id}/${op}`, body);
  const write = async (name, overwrite = false) => {
    host.calls.set(name, { name: "fs_write", callId: name, args: { path: name, content: "report", overwrite } });
    await post("turns", { text: name, messageId: name, approvalMode: "ask" });
  };
  await write("first.txt");
  const first = await host.event(id, "gate.requested");
  assert.equal(first.question.approvalScope.grantKey, "routine_edits");
  await host.answer(id, first, "approve-session");
  assert.equal((await host.event(id, "turn.end")).outcome, "completed");
  await write("second.txt");
  assert.equal((await host.event(id, "turn.end", 2)).outcome, "completed");
  assert.equal(await readFile(path.join(host.alpha.path, "second.txt"), "utf8"), "report");
  await write("overwrite.txt", true);
  assert.equal((await host.event(id, "gate.requested", 2)).question.options.length, 2);
  await assert.rejects(post("approval-grants/revoke", { grantKey: "" }), { status: 400 });
  await post("approval-grants/revoke", {});
  assert.equal(host.events(id).at(-1).type, "approval.revoked");
  assert.deepEqual((await host.requestSession("GET", `/v1/sessions/${id}/projection`)).sessionGrants, []);
});

test("normal Host sessions read, list, search and approve writes through their project grant", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const { alpha, beta, workspace } = host;
  await writeFile(path.join(workspace.path, "visible.txt"), "needle visible\n");
  await writeFile(path.join(alpha.path, "alpha.txt"), "needle alpha\n");
  await writeFile(path.join(beta.path, "beta.txt"), "needle beta\n");

  const read = await host.begin(alpha.id, "Read alpha notes", "fs_read", { path: "alpha.txt" });
  const result = await host.event(read, "tool.result");
  assert.match(result.text, /needle alpha/);
  assert.equal(result.failed, undefined);
  assert.equal((await host.event(read, "turn.end")).outcome, "completed");
  const [first, second] = host.requests.get("Read alpha notes");
  assert.deepEqual(first.tools.map(tool => tool.name).sort(), ["ask_question", "fs_list", "fs_read", "fs_search", "fs_write"]);
  assert.ok(second.messages.some(message => message.role === "tool" && message.callId === "fscall" && message.content.includes("needle alpha")));

  const list = await host.begin(defaultId, "List project files", "fs_list", { path: "." });
  assert.match((await host.event(list, "tool.result")).text, /visible\.txt/);
  assert.doesNotMatch((await host.event(list, "tool.result")).text, /Alpha|Beta/);

  const search = await host.begin(defaultId, "Find needle in project files", "fs_search", { query: "needle" });
  assert.match((await host.event(search, "tool.result")).text, /needle visible/);
  assert.doesNotMatch((await host.event(search, "tool.result")).text, /Alpha|Beta|needle alpha|needle beta/);

  const write = await host.begin(alpha.id, "Write a report", "fs_write", { path: "result.txt", content: "report" });
  const gate = await host.event(write, "gate.requested");
  assert.equal(gate.kind, "edit_review");
  assert.match(gate.question.text, /result\.txt/);
  assert.equal(host.events(write).some(event => event.type === "tool.call"), false);
  await assert.rejects(readFile(path.join(alpha.path, "result.txt")), { code: "ENOENT" });
  await host.restart();
  await host.answer(write, gate);
  assert.equal((await host.event(write, "turn.end")).outcome, "completed");
  assert.equal(await readFile(path.join(alpha.path, "result.txt"), "utf8"), "report");
  assert.equal(host.events(write).filter(event => event.type === "tool.call").length, 1);

  const rejected = await host.begin(alpha.id, "Overwrite the report", "fs_write", {
    path: "result.txt", content: "replacement", overwrite: true,
  });
  const rejectedGate = await host.event(rejected, "gate.requested");
  await host.answer(rejected, rejectedGate, "reject");
  assert.equal((await host.event(rejected, "turn.end")).outcome, "rejected");
  assert.equal(host.events(rejected).some(event => event.type === "tool.call"), false);
  assert.equal(await readFile(path.join(alpha.path, "result.txt"), "utf8"), "report");
});

test("copy-only filesystem requests can create a copy but cannot overwrite the original", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const original = path.join(host.alpha.path, "original.txt");
  await writeFile(original, "original");
  const denied = await host.begin(host.alpha.id, "Save a modified copy and preserve the original", "fs_write", {
    path: "original.txt", content: "replacement", overwrite: true,
  });
  assert.equal((await host.event(denied, "turn.end")).outcome, "failed");
  assert.ok(!host.events(denied).some(event => event.type === "gate.requested" || event.type === "tool.call"));
  assert.equal(await readFile(original, "utf8"), "original");

  const safe = await host.begin(host.alpha.id, "Save only a copy and preserve the original", "fs_write", {
    path: "copy.txt", content: "copy",
  });
  await host.answer(safe, await host.event(safe, "gate.requested"));
  assert.equal((await host.event(safe, "turn.end")).outcome, "completed");
  assert.equal(await readFile(path.join(host.alpha.path, "copy.txt"), "utf8"), "copy");
  assert.equal(await readFile(original, "utf8"), "original");
});

test("project FS grants isolate sibling, indexed, external and internal paths", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const { alpha, beta, workspace } = host;
  const defaultDoc = await host.request("POST", "/v1/files", { type: "doc", name: "Moved" });
  await host.request("PATCH", `/v1/files/${defaultDoc.id}`, { folderId: alpha.id });
  const namedDoc = await host.request("POST", "/v1/files", { folderId: beta.id, type: "doc", name: "Notes" });
  await writeFile(host.external, "external data");
  await host.request("POST", "/v1/files", { path: host.external, folderId: beta.id });
  await writeFile(path.join(alpha.path, "private.txt"), "private alpha");
  await writeFile(path.join(beta.path, "private.txt"), "private beta");
  const staged = host.library.stageGeneration(defaultId, "turn-one");
  t.after(() => staged.close());
  const recovery = path.join(host.userData, "document-recovery");
  await mkdir(recovery);
  await writeFile(path.join(recovery, "draft.txt"), "private recovery");

  const grant = host.library.resolveFsGrant(defaultId);
  for (const denied of [alpha.path, beta.path, defaultDoc.path, path.dirname(staged.directory)]) {
    assert.ok(grant.excludedPaths.includes(denied));
  }
  assert.ok(grant.excludedPaths.some(item => item === path.join(path.dirname(workspace.path), "document-recovery")));
  assert.ok(host.library.resolveFsGrant(beta.id).protectedPaths.includes(namedDoc.path));
  assert.equal(host.library.resolveFsGrant(beta.id).root, beta.path);

  for (const [label, project, name, args] of [
    ["default to named", defaultId, "fs_read", { path: "Alpha/private.txt" }],
    ["default to named alias", defaultId, "fs_read", { path: "ALPHA/private.txt" }],
    ["named to sibling", alpha.id, "fs_read", { path: "../Beta/private.txt" }],
    ["moved index ownership", defaultId, "fs_read", { path: defaultDoc.name }],
    ["model supplied root", beta.id, "fs_read", { root: alpha.path, path: "private.txt" }],
    ["external picker path", beta.id, "fs_read", { path: host.external }],
    ["recovery traversal", defaultId, "fs_read", { path: "../document-recovery/draft.txt" }],
    ["staging traversal", defaultId, "fs_list", { path: "../v2" }],
  ]) {
    const id = await host.begin(project, `Try ${label}`, name, args);
    const result = await host.event(id, "tool.result");
    assert.equal(result.failed, true, label);
    assert.doesNotMatch(result.text, /private alpha|private beta|private recovery|external data/, label);
  }

  for (const [label, project, file] of [["sibling", defaultId, "Beta/private.txt"], ["managed", beta.id, namedDoc.name]]) {
    const id = await host.begin(project, `Try a ${label} write`, "fs_write", { path: file, content: "tampered", overwrite: true });
    assert.equal((await host.event(id, "turn.end")).outcome, "failed");
    assert.equal(host.events(id).some(event => event.type === "gate.requested" || event.type === "tool.call"), false);
  }

  await host.request("DELETE", `/v1/folders/${alpha.id}`);
  const retired = await host.begin(defaultId, "Read retired project", "fs_read", { path: "Alpha/private.txt" });
  assert.equal((await host.event(retired, "tool.result")).failed, true);
  const missing = await host.begin(alpha.id, "Chat in retired project");
  await host.event(missing, "turn.end");
  assert.deepEqual(host.requests.get("Chat in retired project")[0].tools.map(tool => tool.name), ["ask_question"]);

  const readOnly = "Read-only inspection of workspace";
  const denied = await host.begin(defaultId, readOnly, "fs_write", { path: "read-only.txt", content: "no" });
  assert.equal((await host.event(denied, "turn.end")).outcome, "failed");
  assert.ok(!host.requests.get(readOnly)[0].tools.some(tool => tool.name === "fs_write"));
  assert.ok(!host.events(denied).some(event => event.type === "gate.requested" || event.type === "tool.call"));
});

test("a parked write cannot use an approval for a reassigned grant or a replaced root", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const { alpha, workspace } = host;
  for (const [folderId, file, error, change] of [
    [defaultId, "default.txt", /permissions changed/, () => host.request("POST", "/v1/folders", { name: "New project" })],
    [alpha.id, "alpha.txt", /project folder is unavailable/, async () => {
      await rename(alpha.path, `${alpha.path}-original`);
      await mkdir(alpha.path);
    }],
  ]) {
    const id = await host.begin(folderId, `Write ${file}`, "fs_write", { path: file, content: "no" });
    const gate = await host.event(id, "gate.requested");
    await host.restart();
    await change();
    await host.answer(id, gate);
    const end = await host.event(id, "turn.end");
    assert.equal(end.outcome, "failed");
    assert.match(end.error, error);
    assert.equal(host.events(id).some(event => event.type === "tool.call"), false);
    await assert.rejects(readFile(path.join(folderId === defaultId ? workspace.path : alpha.path, file)), { code: "ENOENT" });
  }
});

test("the default grant closes when an indexed project moves, across replacement, restart and retirement", { timeout: 10_000 }, async t => {
  const host = await fixture(t);
  const { alpha, beta, workspace } = host;
  const nested = path.join(workspace.path, "Inbox");
  const moved = path.join(nested, "Archived");
  await mkdir(nested);
  await writeFile(path.join(alpha.path, "notes.txt"), "needle private project");
  await writeFile(path.join(workspace.path, "notes.txt"), "needle default project");
  const pending = await host.begin(defaultId, "Write a default note", "fs_write", { path: "new.txt", content: "pending" });
  const gate = await host.event(pending, "gate.requested");

  await rename(alpha.path, moved);
  assert.throws(() => host.library.resolveFsGrant(defaultId), { status: 403 });
  await mkdir(alpha.path);
  await host.restart();
  assert.throws(() => host.library.resolveFsGrant(defaultId), { status: 403 });
  assert.throws(() => host.library.resolveFsGrant(alpha.id), { status: 403 });
  assert.equal(host.library.resolveFsGrant(beta.id).root, beta.path);
  await host.answer(pending, gate);
  assert.equal((await host.event(pending, "turn.end")).outcome, "failed");
  assert.ok(!host.events(pending).some(event => event.type === "tool.call"));
  await assert.rejects(readFile(path.join(workspace.path, "new.txt")), { code: "ENOENT" });

  await host.request("DELETE", `/v1/folders/${alpha.id}`);
  await host.restart();
  for (const [tool, args] of [
    ["fs_search", { query: "needle" }],
    ["fs_read", { path: "Inbox/Archived/notes.txt" }],
    ["fs_write", { path: "Inbox/Archived/notes.txt", content: "replacement", overwrite: true }],
  ]) {
    const prompt = `Try ${tool} after the project moved`;
    const id = await host.begin(defaultId, prompt, tool, args);
    assert.equal((await host.event(id, "turn.end")).outcome, "failed");
    assert.deepEqual(host.requests.get(prompt)[0].tools.map(tool => tool.name), ["ask_question"]);
    assert.ok(!host.events(id).some(event => ["tool.call", "tool.result", "gate.requested"].includes(event.type)));
  }
  assert.equal(await readFile(path.join(moved, "notes.txt"), "utf8"), "needle private project");

  await rm(alpha.path, { recursive: true });
  await rename(moved, alpha.path);
  const restored = await host.begin(defaultId, "Search after restoring the indexed project", "fs_search", { query: "needle" });
  const result = await host.event(restored, "tool.result");
  assert.match(result.text, /needle default project/);
  assert.doesNotMatch(result.text, /needle private project/);
});

test("existing project indexes adopt identities for available directories and fail closed for missing ones", async t => {
  const host = await fixture(t);
  const { workspace, alpha, beta } = host;
  // Reopen the pre-identity schema with one live and one missing retired directory.
  await host.request("DELETE", `/v1/folders/${beta.id}`);
  await rename(beta.path, path.join(workspace.path, "Relocated"));
  await host.restart(() => {
    const db = new DatabaseSync(path.join(host.userData, "v2", "workspace-index.sqlite"));
    try {
      db.exec("ALTER TABLE folders DROP COLUMN fs_identity; ALTER TABLE retired_project_paths DROP COLUMN fs_identity");
    } finally {
      db.close();
    }
  });
  assert.match(host.library.resolveFsGrant(alpha.id).rootIdentity, /^\d+:\d+:-?\d+$/);
  assert.throws(() => host.library.resolveFsGrant(defaultId), { status: 403 });
  await mkdir(beta.path);
  await host.restart();
  assert.throws(() => host.library.resolveFsGrant(defaultId), { status: 403 });
});
