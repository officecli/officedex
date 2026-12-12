import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { generateLegacy } from "./legacy.mjs";

const migrationTables = [
  "workspaces", "documents", "recent_files", "conversations", "tasks",
  "task_events", "task_answers", "artifacts", "task_credit_records",
];
const documentPart = { docx: "word/document.xml", xlsx: "xl/sharedStrings.xml", pptx: "ppt/slides/slide1.xml" };
const json = file => JSON.parse(readFileSync(file, "utf8"));

function scratch(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officedex-p301-")));
  const databases = [];
  t.after(() => {
    for (const db of databases) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, databases };
}

function inspect(fixture, root, version) {
  const db = new DatabaseSync(join(root, "officedex.sqlite"), { readOnly: true });
  fixture.databases.push(db);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, version);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const columns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
  assert.equal(columns("documents").includes("pinned"), version === 11);
  assert.equal(columns("recent_files").includes("pinned"), false);
  assert.equal(columns("tasks").includes("created_at"), version === 11);
  assert.ok(columns("task_events").includes("request_id"));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'office_outputs'").get().n, version === 11 ? 1 : 0);
  assert.equal(db.prepare("SELECT marker FROM legacy_migrations").get().marker, "documents-v1");
  return db;
}

function documentText(path, type) {
  const entries = unzipSync(readFileSync(path));
  assert.ok(entries["[Content_Types].xml"]);
  assert.ok(entries["_rels/.rels"]);
  return strFromU8(entries[documentPart[type]]);
}

test("generates three isolated legacy profiles with a genuinely empty v7 library", t => {
  const fixture = scratch(t);
  const root = join(fixture.root, "profiles");
  const { empty, heavy, corruptRecovery } = generateLegacy(root);
  assert.deepEqual([empty, heavy, corruptRecovery], ["v1-empty", "v1-heavy", "v1-corrupt-recovery"].map(name => join(root, name)));
  const db = inspect(fixture, empty, 7);
  for (const table of migrationTables) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  assert.deepEqual(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map(row => row.version),
    [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(json(join(empty, "settings.json")), {
    version: 1,
    defaults: { documentType: "pptx", enableImages: true, enableWebSearch: false, imageQuality: "premium" },
    workspaceDir: null,
    bridgeBinaryPath: null,
    llmProvider: null,
    onboardingCompletedAt: null,
    supportReportEndpoint: null,
    supportReportToken: null,
    proxy: { enabled: false, url: "http://127.0.0.1:7890" },
    imageWatermark: { showWatermark: true, preferenceSource: "system" },
    waiting2048Enabled: false,
    usageAnalyticsEnabled: true,
  });
  assert.deepEqual(readdirSync(join(empty, "workspace")), []);
});

test("v11 heavy profile has nine populated migration tables, live and missing paths, and reusable assets", t => {
  const fixture = scratch(t);
  const { heavy } = generateLegacy(fixture.root);
  const db = inspect(fixture, heavy, 11);
  const counts = [3, 10, 11, 5, 5, 30, 5, 10, 5];
  for (const [index, table] of migrationTables.entries()) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, counts[index], table);
  }
  const workspaces = db.prepare("SELECT path FROM workspaces ORDER BY path").all().map(row => row.path);
  assert.deepEqual(workspaces.filter(path => !existsSync(path)), [join(heavy, "deleted-workspace")]);
  const docs = db.prepare("SELECT file_path, document_type, pinned FROM documents").all();
  assert.deepEqual(new Set(docs.map(row => row.document_type)), new Set(["docx", "xlsx", "pptx"]));
  assert.equal(docs.filter(row => row.pinned === 1).length, 2);
  for (const row of docs) {
    assert.match(documentText(row.file_path, row.document_type), /Synthetic fixture \d+/);
  }
  const recent = db.prepare("SELECT file_path FROM recent_files").all().map(row => row.file_path);
  assert.equal(new Set(recent).size, 11);
  assert.deepEqual(new Set(recent.map(normalize)), new Set(docs.map(row => row.file_path)));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM tasks t
    JOIN conversations c ON c.id = t.conversation_id AND c.workspace_id = t.workspace_id
    JOIN task_answers a ON a.task_id = t.id
    JOIN task_credit_records cr ON cr.task_id = t.id
    JOIN artifacts f ON f.task_id = t.id
    JOIN documents d ON d.file_path = f.file_path AND d.current_artifact_task_id = t.id
    JOIN runs r ON r.id = t.id AND r.document_id = d.id
    WHERE t.status = 'completed'`).get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE NOT json_valid(payload_json)").get().n, 0);

  const settings = json(join(heavy, "settings.json"));
  assert.equal(settings.workspaceDir, join(heavy, "workspace"));
  assert.equal(settings.usageAnalyticsEnabled, false);
  assert.equal(settings.llmProvider.baseUrl, "https://provider.example.invalid/v1");
  assert.equal(settings.llmProvider.apiKey, "sk-test-fixture-not-a-real-key-0000");
  for (const directory of [
    join(heavy, "pptx-templates", "tpl-inventory"), join(heavy, "workspace", "ppt-templates", "tpl-workspace"),
  ]) {
    assert.match(documentText(join(directory, "source.pptx"), "pptx"), /Synthetic (?:inventory|workspace) template/);
    assert.equal(json(join(directory, "source.mop", "content.json")).magic, "mop");
    assert.equal(json(join(directory, "skill", "handbook.json")).pages[0].pageKind, "cover");
  }
  for (const [path, task] of [[join(heavy, "timeline"), "task-1"], [join(heavy, "workspace", "timeline"), "task-4"]]) {
    const directory = join(path, task);
    const nodes = json(join(directory, "nodes.json"));
    assert.equal(nodes[1].parentId, nodes[0].id);
    assert.equal(readFileSync(join(directory, "head"), "utf8").trim(), nodes[1].id);
    for (const node of nodes) assert.equal(json(join(directory, "content", `${node.id}.json`)).magic, "mop");
  }
});

test("recovery profile contains one broken event and two independent, readable drafts", t => {
  const fixture = scratch(t);
  const { corruptRecovery } = generateLegacy(fixture.root);
  const db = inspect(fixture, corruptRecovery, 11);
  const events = db.prepare("SELECT task_id, type, json_valid(payload_json) AS valid FROM task_events ORDER BY task_id, created_at").all();
  const invalid = events.filter(event => !event.valid);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].type, "task.progress");
  assert.equal(events.filter(event => event.valid && event.type === "task.completed").length, 2);
  assert.equal(new Set(events.map(event => event.task_id)).size, 2);
  const documents = db.prepare("SELECT file_path, document_type FROM documents ORDER BY file_name").all();
  const directory = join(corruptRecovery, "document-recovery");
  assert.equal(readdirSync(directory).length, 2);
  for (const [index, { file_path: path, document_type: type }] of documents.entries()) {
    const id = createHash("sha256").update(path).digest("hex").slice(0, 16);
    const draft = join(directory, `${id}-${basename(path)}`);
    assert.ok(documentText(path, type).includes(`Saved synthetic original ${index + 1}`));
    assert.ok(documentText(draft, type).includes(`Unsaved synthetic draft ${index + 1}`));
  }
});

test("refuses to overwrite an existing profile and removes any newly allocated profiles", t => {
  const { root } = scratch(t);
  const existing = join(root, "v1-heavy");
  mkdirSync(existing);
  const sentinel = join(existing, "settings.json");
  writeFileSync(sentinel, "{}\n");
  assert.throws(() => generateLegacy(root), { code: "EEXIST" });
  assert.deepEqual(readdirSync(root), ["v1-heavy"]);
  assert.equal(readFileSync(sentinel, "utf8"), "{}\n");
});
