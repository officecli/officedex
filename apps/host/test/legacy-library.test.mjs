import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { generateLegacy } from "../../../test/fixtures/v2/legacy.mjs";
import { libraryPath } from "../../desktop/workspace-editor.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createLibrary } from "../src/library.mjs";

const legacyTables = [
  "workspaces", "documents", "recent_files", "conversations", "tasks",
  "task_events", "task_answers", "artifacts", "task_credit_records",
];
const timestamp = "2025-03-04T05:06:07.123456789Z";
const stamp = Date.parse(timestamp);
const defaultId = "folder:default";
const routeFor = id => `/v1/files/${encodeURIComponent(id)}`;
const oldId = filename => `document:${encodeURIComponent(filename)}`;

function readTables(root) {
  const db = new DatabaseSync(path.join(root, "officedex.sqlite"), { readOnly: true });
  try { return Object.fromEntries(legacyTables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()])); }
  finally { db.close(); }
}

function sourceHashes(root) {
  const hashes = {};
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      const relative = path.relative(root, filename);
      if (relative === "v2") continue;
      if (entry.isDirectory()) visit(filename);
      else hashes[relative] = createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
    }
  }
  visit(root);
  return hashes;
}

function setup(t, { profile, ...options } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "officedex-legacy-library-")));
  const root = profile ? generateLegacy(temp)[profile] : path.join(temp, "data");
  let library = createLibrary(root, options);
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); }
    finally {
      library.close();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
  return {
    temp,
    root,
    workspace: path.join(root, "workspace"),
    get library() { return library; },
    reopen() { library.close(); library = createLibrary(root, options); },
    route(method, pathname, body) { return library.route({ method, pathname, body }); },
    async http() {
      const token = randomBytes(32).toString("hex");
      gateway = await startGateway({ token, readEvents: () => [], routes: [request => library.route(request)] });
      const origin = `http://127.0.0.1:${gateway.port}`;
      return {
        origin,
        token,
        request(method, pathname, body) {
          return fetch(`${origin}${pathname}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
            body: body && JSON.stringify(body),
          });
        },
      };
    },
  };
}

test("imports v11 fixtures through the Host library without writing to legacy files", async t => {
  const host = setup(t, { profile: "heavy" });
  const tables = readTables(host.root);
  const source = sourceHashes(host.root);
  const defaultWorkspace = tables.workspaces.find(row => row.path === host.workspace);
  const pinned = tables.documents.find(row => row.pinned && row.workspace_id === defaultWorkspace.id);
  const newest = tables.recent_files.find(row => row.file_path.includes(`${path.sep}.${path.sep}`));
  newest.last_opened_at = timestamp;
  newest.file_name = "ignore recent name.docx";
  newest.workspace_id = tables.workspaces.find(row => row !== defaultWorkspace).id;
  assert.deepEqual(host.library.importLegacy(tables), { folders: 3, files: 10 });
  host.reopen();
  assert.deepEqual(host.library.importLegacy(tables), { folders: 0, files: 0 });

  const http = await host.http();
  const folders = await (await http.request("GET", "/v1/folders")).json();
  assert.equal(folders.length, 3);
  assert.deepEqual(folders[0], {
    id: defaultWorkspace.id, name: defaultWorkspace.name, path: defaultWorkspace.path, isDefault: true,
    createdAt: Date.parse(defaultWorkspace.created_at), updatedAt: Date.parse(defaultWorkspace.updated_at),
    lastActiveAt: Date.parse(defaultWorkspace.last_active_at),
  });
  assert.equal(folders.find(row => row.path.endsWith("deleted-workspace")).missing, true);
  assert.equal(folders.filter(row => row.isDefault).length, 1);
  assert.equal((await (await http.request("GET", `/v1/folders/${defaultId}`)).json()).id, defaultWorkspace.id);
  assert.equal((await http.request("DELETE", `/v1/folders/${defaultWorkspace.id}`)).status, 409);
  assert.equal((await http.request("PATCH", `/v1/folders/${defaultId}`, { name: "Changed" })).status, 409);

  const response = await http.request("GET", "/v1/files");
  assert.equal(response.status, 200);
  const files = await response.json();
  assert.equal(files.length, 10);
  assert.deepEqual(files[0], {
    id: pinned.id, name: pinned.file_name, type: "slides", folderId: defaultWorkspace.id,
    path: pinned.file_path, artifactTaskId: pinned.current_artifact_task_id,
    createdAt: Date.parse(pinned.created_at), updatedAt: Date.parse(pinned.updated_at),
    lastOpenedAt: stamp, pinned: true, dirty: false,
  });
  assert.deepEqual(new Set(files.map(file => file.id)), new Set(tables.documents.map(row => row.id)));
  assert.equal(await libraryPath(http, pinned.id), pinned.file_path);
  const opened = await http.request("POST", `${routeFor(pinned.id)}/open`);
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).id, pinned.id);
  assert.deepEqual(sourceHashes(host.root), source);
});

test("handles v7 rows and merges recent-only records with deterministic identity", async t => {
  const host = setup(t, { profile: "empty" });
  const tables = readTables(host.root);
  assert.deepEqual(host.library.importLegacy(tables), { folders: 0, files: 0 });
  const workbook = path.join(host.workspace, "v7.xlsx");
  const image = path.join(host.workspace, "recent.png");
  const missing = path.join(host.workspace, "vanished.docx");
  fs.writeFileSync(workbook, "workbook");
  fs.writeFileSync(image, "image");
  tables.documents.push(
    { id: oldId(workbook), file_path: workbook, file_name: "v7.xlsx", updated_at: timestamp },
    { id: oldId(missing), file_path: missing, file_name: "vanished.docx" },
    { id: "unsupported", file_path: path.join(host.workspace, "legacy.pdf") },
    { id: "traversal", file_path: `${host.workspace}${path.sep}..${path.sep}unsafe.docx` },
  );
  tables.recent_files.push({ file_path: image, file_name: "recent.png", last_opened_at: timestamp });
  assert.deepEqual(host.library.importLegacy(tables), { folders: 0, files: 3 });
  const { body: first } = await host.route("GET", "/v1/files");
  const recent = first.find(row => row.path === image);
  assert.equal(recent.type, "image");
  assert.equal(recent.lastOpenedAt, stamp);
  assert.equal(first.find(row => row.path === workbook).pinned, false);
  assert.equal(first.find(row => row.id === oldId(missing)).missing, true);
  await assert.rejects(host.route("GET", `${routeFor(oldId(missing))}/path`), { status: 404 });
  host.reopen();
  assert.deepEqual(host.library.importLegacy(tables), { folders: 0, files: 0 });
  assert.deepEqual((await host.route("GET", routeFor(recent.id))).body, recent);
});

test("rolls back a failed import, including the default folder ID and live file foreign keys", async t => {
  const host = setup(t);
  const filename = path.join(host.workspace, "native.docx");
  const originalBytes = Buffer.from("native bytes");
  fs.writeFileSync(filename, originalBytes);
  const { body: native } = await host.route("POST", "/v1/files", { path: filename });
  const legacyFile = path.join(host.workspace, "legacy.docx");
  fs.writeFileSync(legacyFile, originalBytes);
  const tables = {
    workspaces: [{ id: "ws_legacy", name: "Saved workspace", path: host.workspace }],
    documents: [
      { id: oldId(filename), file_path: filename, workspace_id: "ws_legacy" },
      { id: oldId(legacyFile), file_path: legacyFile, workspace_id: "ws_legacy" },
    ],
  };
  const index = new DatabaseSync(path.join(host.root, "v2", "workspace-index.sqlite"));
  try {
    index.exec(`CREATE TRIGGER interrupt_import BEFORE INSERT ON files
      WHEN NEW.name = 'legacy.docx' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    assert.throws(() => host.library.importLegacy(tables), /simulated write failure/);
    assert.equal(index.prepare("SELECT id FROM folders").get().id, defaultId);
    assert.deepEqual(index.prepare("SELECT id, folder_id FROM files").all().map(row => ({ ...row })),
      [{ id: native.id, folder_id: defaultId }]);
    index.exec("DROP TRIGGER interrupt_import");
  } finally { index.close(); }

  host.reopen();
  assert.deepEqual(host.library.importLegacy(tables), { folders: 1, files: 1 });
  const { body: files } = await host.route("GET", "/v1/files");
  assert.deepEqual(new Set(files.map(row => row.id)), new Set([native.id, oldId(legacyFile)]));
  assert.ok(files.every(row => row.folderId === "ws_legacy"));
  assert.equal((await host.route("POST", "/v1/files", { type: "doc" })).body.folderId, "ws_legacy");
  const { body: edited } = await host.route("PATCH", "/v1/files", { id: oldId(legacyFile), name: "Renamed", pinned: true });
  assert.deepEqual(fs.readFileSync(edited.path), originalBytes);
  assert.deepEqual(host.library.importLegacy(tables), { folders: 0, files: 0 });
  assert.deepEqual((await host.route("GET", routeFor(edited.id))).body, edited);
  assert.deepEqual(fs.readFileSync(filename), originalBytes);
});

test("external metadata retains IDs and cannot authorize paths through library or script routes", async t => {
  const grants = new Set();
  let selected;
  const host = setup(t, {
    authorizeSource: candidate => grants.delete(candidate),
    pickSource: async () => {
      grants.add(selected);
      return selected;
    },
  });
  const directory = path.join(host.temp, "separate");
  fs.mkdirSync(directory);
  selected = path.join(directory, "Outside.xlsX");
  const sibling = path.join(directory, "Sibling.docx");
  fs.writeFileSync(selected, "legacy external file");
  fs.writeFileSync(sibling, "neighbor");
  const tables = {
    workspaces: [{ id: "ws_external", name: "External project", path: directory }],
    documents: [
      { id: oldId(selected), file_path: selected },
      { id: oldId(sibling), file_path: sibling, workspace_id: "ws_external" },
    ],
  };
  assert.deepEqual(host.library.importLegacy(tables), { folders: 1, files: 2 });
  assert.deepEqual((await host.route("GET", "/v1/folders/ws_external")).body,
    { id: "ws_external", name: "External project", path: directory });
  assert.throws(() => host.library.resolveFsGrant("ws_external"), { status: 403 });
  assert.equal(host.library.resolveFsGrant(defaultId).root, host.workspace);
  assert.equal(host.library.resolveScriptFile(oldId(selected), defaultId), undefined);
  assert.equal((await host.route("GET", routeFor(oldId(selected)))).body.missing, true);
  await assert.rejects(host.route("GET", `${routeFor(oldId(selected))}/path`), { status: 403 });
  await assert.rejects(host.route("POST", `${routeFor(oldId(selected))}/duplicate`), { status: 403 });
  await assert.rejects(host.route("POST", "/v1/files/import-dropped", { path: selected, authorized: true }), { status: 403 });

  const { body: opened } = await host.route("POST", "/v1/files/open-disk");
  assert.equal(opened.id, oldId(selected));
  assert.equal(opened.path, selected);
  host.reopen();
  assert.equal((await host.route("GET", `${routeFor(opened.id)}/path`)).body, selected);
  assert.equal((await host.route("GET", routeFor(oldId(sibling)))).body.missing, true);
  assert.equal(host.library.resolveScriptFile(oldId(sibling), "ws_external"), undefined);
  assert.deepEqual(fs.readdirSync(directory).sort(), ["Outside.xlsX", "Sibling.docx"]);
});

test("a retired project stays outside script grants when legacy metadata refers to its path", async t => {
  const host = setup(t);
  const { body: project } = await host.route("POST", "/v1/folders", { name: "Retired project" });
  const document = path.join(project.path, "retained.docx");
  fs.writeFileSync(document, "retained source");
  assert.equal((await host.route("DELETE", `/v1/folders/${project.id}`)).status, 204);
  assert.ok(host.library.resolveFsGrant(defaultId).excludedPaths.includes(project.path));

  host.library.importLegacy({
    workspaces: [{ id: "ws_archived", path: project.path, name: "Archived project" }],
    documents: [{ id: oldId(document), file_path: document, workspace_id: "ws_archived" }],
  });
  assert.equal((await host.route("GET", `${routeFor(oldId(document))}/path`)).body, document);
  assert.throws(() => host.library.resolveFsGrant("ws_archived"), { status: 403 });
  assert.ok(host.library.resolveFsGrant(defaultId).excludedPaths.includes(project.path));
  assert.equal(fs.readFileSync(document, "utf8"), "retained source");
});
