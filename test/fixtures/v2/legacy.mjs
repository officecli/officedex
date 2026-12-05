import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

// DDL snapshot from internal/localstore/store.go. Keep the fixtures usable
// after the Go store is retired. V9 normalized timestamps without changing DDL.
const schemaV7 = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  document_type TEXT,
  topic TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  file_path TEXT PRIMARY KEY,
  task_id TEXT,
  file_id TEXT,
  file_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  preview_url TEXT,
  edit_url TEXT,
  synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_events_task_created ON task_events(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_events_created ON task_events(created_at);
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_credit_records (
  task_id TEXT PRIMARY KEY,
  credits_charged INTEGER,
  credit_mode TEXT,
  recorded_at TEXT NOT NULL
);
ALTER TABLE task_events ADD COLUMN request_id TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE tasks ADD COLUMN conversation_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN parent_task_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_updated ON tasks(workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_conversation_updated ON tasks(conversation_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_conversations_workspace_updated ON conversations(workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_conversations_no_project_updated ON conversations(workspace_id, updated_at);
CREATE TABLE IF NOT EXISTS task_answers (
  task_id TEXT NOT NULL,
  question_group_id TEXT NOT NULL DEFAULT '',
  question_id TEXT NOT NULL,
  option_id TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL,
  question_index INTEGER NOT NULL DEFAULT -1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(task_id, question_group_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_task_answers_task_order ON task_answers(task_id, question_index, updated_at);
CREATE TABLE IF NOT EXISTS recent_files (
  file_path TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  source TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  last_opened_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recent_files_opened ON recent_files(last_opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_recent_files_workspace_opened ON recent_files(workspace_id, last_opened_at DESC);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  current_artifact_task_id TEXT,
  workspace_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  migration_source TEXT NOT NULL DEFAULT 'legacy'
);
CREATE INDEX IF NOT EXISTS idx_documents_workspace_updated ON documents(workspace_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  document_id TEXT,
  activity_stream_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  parent_run_id TEXT,
  status TEXT NOT NULL,
  document_type TEXT,
  source_file TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_document_updated ON runs(document_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_conversation_updated ON runs(source_conversation_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS activity_streams (
  id TEXT PRIMARY KEY,
  source_conversation_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  activity_stream_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  event_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_stream_ordinal ON activities(activity_stream_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_activities_task_created ON activities(task_id, created_at);
CREATE TABLE IF NOT EXISTS document_activity_streams (
  document_id TEXT NOT NULL,
  activity_stream_id TEXT NOT NULL,
  PRIMARY KEY(document_id, activity_stream_id)
);
CREATE INDEX IF NOT EXISTS idx_document_activity_streams_stream ON document_activity_streams(activity_stream_id);
CREATE TABLE IF NOT EXISTS legacy_migrations (
  marker TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
`;

const schemaAfterV7 = `
ALTER TABLE tasks ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
UPDATE tasks
SET created_at = COALESCE(
  (SELECT MIN(created_at) FROM task_events WHERE task_events.task_id = tasks.id),
  updated_at
)
WHERE created_at = '';
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC, id ASC);
CREATE TABLE IF NOT EXISTS office_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workbook_sources (
  id TEXT PRIMARY KEY,
  workbook_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  last_imported_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workbook_sources_workbook ON workbook_sources(workbook_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS workbook_views (
  id TEXT PRIMARY KEY,
  workbook_id TEXT NOT NULL,
  sheet_name TEXT NOT NULL,
  layer TEXT NOT NULL,
  range_ref TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workbook_views_workbook ON workbook_views(workbook_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS office_outputs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  output_type TEXT NOT NULL,
  title TEXT NOT NULL,
  file_path TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  workbook_id TEXT NOT NULL DEFAULT '',
  view_ids_json TEXT NOT NULL DEFAULT '[]',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  workbook_fingerprint TEXT NOT NULL DEFAULT '',
  lineage_captured_at TEXT NOT NULL DEFAULT '',
  manually_edited INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_office_outputs_project ON office_outputs(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_office_outputs_workbook ON office_outputs(workbook_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS office_refresh_plans (
  id TEXT PRIMARY KEY,
  output_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_views_json TEXT NOT NULL DEFAULT '[]',
  preserve_manual_edits INTEGER NOT NULL DEFAULT 0,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_office_refresh_plans_output ON office_refresh_plans(output_id, updated_at DESC);
ALTER TABLE documents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_documents_pinned ON documents(pinned DESC, updated_at DESC);
`;

const time = (second = 0) => `2025-01-02T03:04:${String(second).padStart(2, "0")}.000000000Z`;
const digest = input => createHash("sha256").update(input).digest("hex");
const settings = {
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
};

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data, { flag: "wx", mode: 0o600 });
}

function json(file, value) {
  write(file, JSON.stringify(value, null, 2) + "\n");
}

const documentParts = {
  docx: ["word/document.xml", /<w:t><\/w:t>/, text => `<w:t>${text}</w:t>`],
  xlsx: ["xl/sharedStrings.xml", /<t>[^<]*<\/t>/, text => `<t>${text}</t>`],
  pptx: ["ppt/slides/slide1.xml", /<a:t>[^<]*<\/a:t>/, text => `<a:t>${text}</a:t>`],
};

function officeBytes(type, marker) {
  const reference = new URL(`../../../e2e/fixtures/qa26/original.${type}`, import.meta.url);
  const entries = unzipSync(readFileSync(reference));
  const [part, target, replacement] = documentParts[type];
  const xml = strFromU8(entries[part]);
  if (!target.test(xml)) throw new Error(`Synthetic ${type} seed has no expected text element`);
  entries[part] = strToU8(xml.replace(target, replacement(marker)));
  return zipSync(entries, { mtime: new Date(time()) });
}

function buildDatabase(profile, version, seed) {
  const db = new DatabaseSync(join(profile, "officedex.sqlite"));
  try {
    db.exec("BEGIN");
    db.exec(schemaV7);
    if (version === 11) db.exec(schemaAfterV7);
    const stamp = db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)");
    const stamps = version === 7 ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 8, 10, 11];
    for (const migration of stamps) stamp.run(migration, time());
    db.prepare("INSERT INTO legacy_migrations VALUES ('documents-v1', ?)").run(time());
    db.exec(`PRAGMA user_version = ${version}`);
    seed?.(db);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function addWorkspace(db, path) {
  const id = "ws_" + createHash("sha1").update(path).digest("hex").slice(0, 16);
  db.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?)").run(id, path, basename(path), time(), time(), time());
  return id;
}

function addDocument(db, { path, type, workspace, task = null, pinned = 0, marker }) {
  const name = basename(path);
  const id = "document:" + encodeURIComponent(path);
  write(path, officeBytes(type, marker));
  db.prepare(`INSERT INTO documents(id, file_path, file_name, document_type, current_artifact_task_id,
    workspace_id, created_at, updated_at, migration_source, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, path, name, type, task, workspace, time(), time(5), task ? "legacy" : "user", pinned);
  if (!task) {
    db.prepare(`INSERT INTO artifacts(file_path, file_id, file_name, document_type, preview_url, edit_url, synced_at)
      VALUES (?, '', ?, ?, '', '', ?)`).run(path, name, type, time(5));
  }
  return { id, name, path, type, workspace, task };
}

function addConversation(db, index, doc, corrupt = false) {
  const conversation = `conversation-${index}`;
  const { task, workspace, path, name, type } = doc;
  const stream = `activity:${conversation}`;
  const title = `Synthetic conversation ${index}`;
  db.prepare("INSERT INTO conversations VALUES (?, ?, ?, ?, ?)").run(conversation, workspace, title, time(), time(5));
  db.prepare(`INSERT INTO tasks(id, status, document_type, topic, updated_at, conversation_id, workspace_id, created_at)
    VALUES (?, 'completed', ?, ?, ?, ?, ?, ?)`).run(task, type, title, time(5), conversation, workspace, time());
  db.prepare("INSERT INTO task_answers VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(task, "brief", "length", "short", "Short", 0, time(2));
  db.prepare(`INSERT INTO artifacts(file_path, task_id, file_id, file_name, document_type, synced_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(path, task, `artifact-${index}`, name, type, time(5));
  db.prepare("INSERT INTO task_credit_records VALUES (?, ?, ?, ?)").run(task, index + 1, "hosted", time(5));
  db.prepare("INSERT INTO activity_streams VALUES (?, ?, ?, ?)").run(stream, conversation, time(), time(5));
  db.prepare(`INSERT INTO runs(id, document_id, activity_stream_id, source_conversation_id, status, document_type,
    created_at, updated_at) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)`)
    .run(task, doc.id, stream, conversation, type, time(), time(5));
  db.prepare("INSERT INTO document_activity_streams VALUES (?, ?)").run(doc.id, stream);

  const events = [
    ["task.user_input", { prompt: `Create synthetic ${type} ${index}.`, topic: title, document_type: type }],
    ["task.started", { document_type: type, topic: title }],
    ["task.question", { id: "brief", questions: [{ id: "length", question: "How long?",
      options: [{ id: "short", label: "Short" }] }] }],
    ["task.progress", { stage: "generating", percent: 50 }],
    ["task.output", { file_path: path, file_name: name, document_type: type }],
    ["task.completed", { document_type: type, credits_charged: index + 1 }],
  ];
  for (const [ordinal, [eventType, payload]] of events.entries()) {
    const event = `event-${ordinal}`;
    const id = `${task}:${event}`;
    const broken = corrupt && eventType === "task.progress";
    const body = broken ? '{"stage":' : JSON.stringify(payload);
    db.prepare(`INSERT INTO task_events(event_id, task_id, type, payload_json, created_at, request_id)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, task, eventType, body, time(ordinal), `request-${index}`);
    if (!broken) {
      db.prepare("INSERT INTO activities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, stream, conversation, task, ordinal, ordinal === 0 ? "user_input" : "event",
          event, eventType, body, time(ordinal));
    }
  }
  return conversation;
}

function addRecent(db, doc, conversation, path = doc.path) {
  db.prepare("INSERT INTO recent_files VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(path, doc.name, doc.type, doc.task ? "generated" : "local", doc.workspace, doc.task ?? "", conversation ?? "", time(6));
}

function deckContent(label) {
  return {
    magic: "mop", version: 1,
    blocks: [
      { type: "presentation", attrs: { slideSize: { width: 12192000, height: 6858000 } }, data: [] },
      { type: "slides", data: [{ type: "slide", attrs: { logicalId: "slide-1", name: label }, data: [] }] },
    ],
  };
}

function addTemplate(directory, name) {
  write(join(directory, "source.pptx"), officeBytes("pptx", name));
  json(join(directory, "source.mop", "content.json"), deckContent(name));
  json(join(directory, "asset-catalog.json"), { version: 1, assets: [] });
  json(join(directory, "skill", "handbook.json"), {
    version: 1, source: "mop-slots", pages: [{ index: 1, pageKind: "cover", purpose: "Synthetic cover", slots: [] }],
  });
  write(join(directory, "skill", "SKILL.md"), `# ${name}\n\nKeep the synthetic cover layout.\n`);
}

function addTimeline(root, task) {
  const directory = join(root, task);
  const nodes = [
    { id: "n001", kind: "generation", seq: 1, slide: 1, slides: 1, label: "Synthetic opening", createdAt: time(3) },
    { id: "n002", parentId: "n001", kind: "edit", label: "Synthetic revision", createdAt: time(5) },
  ];
  for (const node of nodes) json(join(directory, "content", `${node.id}.json`), deckContent(node.label));
  mkdirSync(join(directory, "assets"), { mode: 0o700 });
  json(join(directory, "nodes.json"), nodes);
  write(join(directory, "head"), "n002\n");
}

function seedHeavy(profile) {
  const workspace = join(profile, "workspace");
  const project = join(workspace, "fixture-project");
  buildDatabase(profile, 11, db => {
    const workspaces = [workspace, project, join(profile, "deleted-workspace")].map(path => addWorkspace(db, path));
    const types = ["pptx", "docx", "xlsx", "pptx", "docx", "xlsx", "docx", "pptx", "xlsx", "docx"];
    const documents = types.map((type, index) => {
      const n = index + 1;
      const folder = index % 2;
      const doc = addDocument(db, {
        path: join(folder ? project : workspace, `fixture-${n}.${type}`), type, workspace: workspaces[folder],
        task: n <= 5 ? `task-${n}` : null, pinned: n === 1 || n === 8 ? 1 : 0, marker: `Synthetic fixture ${n}`,
      });
      const conversation = doc.task ? addConversation(db, n, doc) : undefined;
      addRecent(db, doc, conversation);
      return doc;
    });
    // TEXT PRIMARY KEY permits different spellings of the same physical path.
    const first = documents[0];
    addRecent(db, first, "conversation-1", `${dirname(first.path)}${sep}.${sep}${first.name}`);
  });
  addTemplate(join(profile, "pptx-templates", "tpl-inventory"), "Synthetic inventory template");
  addTimeline(join(profile, "timeline"), "task-1");
  // 1.x Wails also wrote these beneath its effective workspace.
  addTemplate(join(workspace, "ppt-templates", "tpl-workspace"), "Synthetic workspace template");
  addTimeline(join(workspace, "timeline"), "task-4");
  json(join(profile, "settings.json"), {
    ...settings, workspaceDir: workspace, onboardingCompletedAt: time(), updateChannel: "beta",
    defaults: { ...settings.defaults, documentType: "xlsx", enableImages: false },
    llmProvider: {
      type: "openai", baseUrl: "https://provider.example.invalid/v1", model: "fixture-model",
      apiKey: "sk-test-fixture-not-a-real-key-0000",
    },
    usageAnalyticsEnabled: false,
  });
}

function seedRecovery(profile) {
  const workspace = join(profile, "workspace");
  buildDatabase(profile, 11, db => {
    const workspaceId = addWorkspace(db, workspace);
    for (const [index, type] of ["docx", "xlsx"].entries()) {
      const path = join(workspace, `recovery-${index + 1}.${type}`);
      const doc = addDocument(db, { path, type, workspace: workspaceId,
        task: `task-recovery-${index + 1}`, marker: `Saved synthetic original ${index + 1}` });
      const conversation = addConversation(db, index + 1, doc, index === 0);
      addRecent(db, doc, conversation);
      const draft = join(profile, "document-recovery", `${digest(path).slice(0, 16)}-${doc.name}`);
      write(draft, officeBytes(type, `Unsaved synthetic draft ${index + 1}`));
      utimesSync(draft, new Date(time(10 + index)), new Date(time(10 + index)));
    }
  });
  json(join(profile, "settings.json"), settings);
}

/** Generate three disposable 1.x profiles and return their absolute paths. */
export function generateLegacy(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const base = realpathSync(root);
  const profiles = {
    empty: join(base, "v1-empty"),
    heavy: join(base, "v1-heavy"),
    corruptRecovery: join(base, "v1-corrupt-recovery"),
  };
  const created = [];
  try {
    for (const profile of Object.values(profiles)) {
      mkdirSync(profile, { mode: 0o700 });
      created.push(profile);
    }
    buildDatabase(profiles.empty, 7);
    json(join(profiles.empty, "settings.json"), settings);
    mkdirSync(join(profiles.empty, "workspace"), { mode: 0o700 });
    seedHeavy(profiles.heavy);
    seedRecovery(profiles.corruptRecovery);
    return profiles;
  } catch (error) {
    for (const profile of created) rmSync(profile, { recursive: true, force: true });
    throw error;
  }
}
