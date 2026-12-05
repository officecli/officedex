import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deriveModelMessages, projectUiTask } from "../../harness-core/src/projection.ts";
import { projectQueue, SessionQueue } from "../../harness-core/src/queue.ts";
import { createSessionDisk } from "../../harness-core/src/session-disk.ts";
import { checkSessionId, SessionStore } from "../../harness-core/src/session-store.ts";
import { generateLegacy } from "../../../test/fixtures/v2/legacy.mjs";
import { importArchives } from "../src/archives.mjs";

const tableNames = ["workspaces", "documents", "recent_files", "conversations", "tasks", "task_events",
  "task_answers", "artifacts", "task_credit_records"];
const archiveFile = root => join(root, "v2", "legacy-v1-archive.json");
const sessionRoot = root => join(root, "v2", "sessions");
const journal = (root, id) => join(sessionRoot(root), id, "session.v1.jsonl");
const storeAt = root => new SessionStore(createSessionDisk(sessionRoot(root), fs, DatabaseSync));
const readArchive = async root => JSON.parse(await readFile(archiveFile(root), "utf8"));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function readRows(root) {
  const db = new DatabaseSync(join(root, "officedex.sqlite"), { readOnly: true });
  try { return Object.fromEntries(tableNames.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()])); }
  finally { db.close(); }
}

test("archives actual legacy rows and projects the original conversation, artifacts and answers", async t => {
  const root = await fixture(t);
  const { heavy, corruptRecovery } = generateLegacy(root);
  for (const profile of [heavy, corruptRecovery]) {
    const rows = readRows(profile);
    const routes = await importArchives(profile, rows);
    assert.equal(routes.conversations.length, rows.conversations.length);
    assert.equal(routes.tasks.length, rows.tasks.length);
    const archive = await readArchive(profile);
    for (const table of tableNames.slice(3)) {
      assert.deepEqual(archive.tables[table], rows[table].map(row => ({ ...row })), table);
    }
    const store = storeAt(profile);
    for (const original of rows.conversations) {
      const events = store.read(original.id);
      const view = projectUiTask(events);
      assert.equal(view.conversationId, original.id);
      assert.equal(view.title, original.title);
      assert.equal(view.folderId, original.workspace_id);
      assert.equal(events[0].payload.origin, "legacy-v1");
      assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
      assert.equal(view.status, "done");
      assert.equal(view.outcome, "completed");
      assert.ok(view.artifact.path);
      assert.ok(view.messages.some(message => message.role === "agent" && message.text === "How long?"));
      assert.ok(view.messages.some(message => message.role === "user" && message.text === "Short"));
      const artifact = events.find(event => event.type === "artifact.changed");
      const document = rows.documents.find(row => row.file_path === artifact.payload.path);
      assert.equal(artifact.payload.fileId, document.id);
      assert.equal(projectQueue(events).active.size, 0);
      assert.equal(projectQueue(events).gates.size, 0);
      assert.deepEqual(projectQueue(events).pending, []);
    }
    if (profile === corruptRecovery) {
      const broken = rows.task_events.find(row => row.payload_json === '{"stage":');
      const turn = routes.tasks.find(item => item.legacyId === broken.task_id);
      const view = projectUiTask(store.read(turn.sessionId));
      assert.ok(view.messages.some(message => message.text.includes('{"stage":')));
      assert.equal(view.outcome, "completed");
    }
  }
});

test("an interrupted import resumes and retains both live journals and the newly appended turn", async t => {
  const root = await fixture(t);
  const rows = {
    conversations: [{ id: "archive", title: "Imported history", workspace_id: "" }],
    tasks: [{ id: "paused-task", conversation_id: "archive", status: "question", topic: "A legacy task" }],
    task_events: [{
      event_id: "started", task_id: "paused-task", type: "task.user_input", payload_json: '{"prompt":"Prior request"}',
    }],
  };
  const store = storeAt(root);
  store.append("live", { type: "session.created", payload: { title: "Live session", folderId: "other" } });
  const liveBefore = await readFile(journal(root, "live"));
  // Emulate a crash after journal publication and before the archive is committed.
  await mkdir(archiveFile(root));
  await assert.rejects(importArchives(root, rows), /Existing legacy archive/);
  assert.equal(projectUiTask(store.read("archive")).outcome, "stopped");
  const before = await readFile(journal(root, "archive"));
  await rm(archiveFile(root), { recursive: true });
  const routes = await importArchives(root, rows);
  assert.deepEqual(await readFile(journal(root, "archive")), before);
  assert.equal(routes.conversations[0].sessionId, "archive");

  const queue = new SessionQueue(store.read("archive"));
  store.append("archive", { type: "user.message", payload: { messageId: "new-input", text: "New request" } });
  assert.equal(queue.claimNext(store, "archive", "live", "new-turn", () => "docx").turnId, "new-turn");
  store.append("archive", { type: "assistant.message", payload: { turnId: "new-turn", text: "New reply" } });
  store.append("archive", { type: "turn.end", payload: { turnId: "new-turn", outcome: "completed" } });
  const appended = await readFile(journal(root, "archive"));
  assert.deepEqual(appended.subarray(0, before.length), before);
  assert.deepEqual(deriveModelMessages(store.read("archive")), [
    { role: "user", content: "Prior request" },
    { role: "user", content: "New request" },
    { role: "assistant", content: "New reply" },
  ]);
  assert.deepEqual(await importArchives(root, rows), routes);
  assert.deepEqual(await readFile(journal(root, "archive")), appended);
  assert.deepEqual(await readFile(journal(root, "live")), liveBefore);
});

test("uses routable IDs for unsafe names, preserves live collisions, and archives orphan rows", async t => {
  const root = await fixture(t);
  const store = storeAt(root);
  store.append("Existing", { type: "session.created", payload: { title: "Live session", folderId: "other" } });
  const liveBefore = await readFile(journal(root, "Existing"));
  await mkdir(join(sessionRoot(root), "empty-crash"));
  const rows = {
    conversations: ["existing", "empty-crash", "../escaped", "workspace-artifacts", "NUL"].map(id => ({ id })),
    tasks: [{ id: "unsafe:task", conversation_id: "../escaped" }],
    task_events: [{ event_id: "orphan-event", task_id: "orphan", type: "task.completed", payload_json: "{}" }],
    artifacts: [{ file_path: "/only-in-archive.docx", task_id: null, file_name: "Untied" }],
    task_credit_records: [{ task_id: "missing-task", credits_charged: null, credit_mode: "", recorded_at: "legacy date" }],
  };
  const imported = await importArchives(root, rows);
  assert.equal(new Set(imported.conversations.map(entry => entry.sessionId.toLowerCase())).size, 7);
  for (const route of imported.conversations) {
    checkSessionId(route.sessionId);
    assert.notEqual(route.sessionId, "workspace-artifacts");
    assert.equal(store.read(route.sessionId)[0].legacyConversationId, route.legacyId);
  }
  assert.equal(imported.conversations.find(route => route.legacyId === "empty-crash").sessionId, "empty-crash");
  const task = imported.tasks.find(item => item.legacyId === "unsafe:task");
  checkSessionId(task.turnId);
  assert.equal(projectUiTask(store.read(task.sessionId)).id, task.turnId);
  assert.equal(projectUiTask(store.read("orphan")).outcome, "completed");
  assert.deepEqual(await readFile(journal(root, "Existing")), liveBefore);
  const archive = await readArchive(root);
  assert.deepEqual(archive.tables.artifacts, rows.artifacts);
  assert.deepEqual(archive.tables.task_credit_records, rows.task_credit_records);
});

test("rejects a symlinked session root and keeps the target directory untouched", async t => {
  const root = await fixture(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "sentinel"), "untouched");
  await mkdir(join(root, "v2"));
  await symlink(outside, sessionRoot(root), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(importArchives(root, { conversations: [{ id: "blocked" }] }), /Invalid legacy archive directory/);
  assert.deepEqual(await fs.promises.readdir(outside), ["sentinel"]);
  assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "untouched");
});
