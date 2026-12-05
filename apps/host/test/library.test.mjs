import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { unzipSync, strFromU8 } from "fflate";
import { libraryPath } from "../../desktop/workspace-editor.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createLibrary } from "../src/library.mjs";

function setup(t, options) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-library-"));
  let library = createLibrary(path.join(root, "data"), options);
  t.after(() => {
    library.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, data: path.join(root, "data"),
    route: (method, pathname, body, searchParams) => library.route({ method, pathname, body, searchParams }),
    stageGeneration: (id, turnId, baseFileId) => library.stageGeneration(id, turnId, baseFileId),
    reopen() {
      library.close();
      library = createLibrary(path.join(root, "data"), options);
    },
  };
}

test("folders are persisted and folder rename changes only the label", async t => {
  const { route, reopen } = setup(t);
  const { body: [local] } = await route("GET", "/v1/folders");
  assert.equal(local.id, "folder:default");
  assert.equal(local.isDefault, true);
  assert.equal(fs.statSync(local.path).isDirectory(), true);
  const { status, body: project } = await route("POST", "/v1/folders", { name: "Team Budget" });
  assert.equal(status, 201);
  assert.equal(fs.statSync(project.path).isDirectory(), true);
  await assert.rejects(route("POST", "/v1/folders", { name: "Team Budget" }), { status: 409 });
  const filePath = path.join(project.path, "January.xlsx");
  fs.writeFileSync(filePath, "example");
  const { body: document } = await route("POST", "/v1/files", { path: filePath, folderId: project.id });
  const { body: updated } = await route("PATCH", "/v1/folders", { id: project.id, name: "Finance" });
  assert.deepEqual(updated, { ...project, name: "Finance" });
  assert.equal(fs.readFileSync(filePath, "utf8"), "example");
  reopen();
  assert.deepEqual((await route("GET", "/v1/folders")).body, [local, updated]);
  const filter = new URLSearchParams({ folderId: project.id });
  assert.deepEqual((await route("GET", "/v1/files", undefined, filter)).body, [document]);
  assert.equal((await route("DELETE", `/v1/folders/${project.id}`)).status, 204);
  assert.equal((await route("GET", `/v1/files/${document.id}`)).body.folderId, local.id);
  assert.equal(fs.readFileSync(filePath, "utf8"), "example");
  await assert.rejects(route("DELETE", `/v1/folders/${local.id}`), { status: 409 });
});

test("open and drop deduplicate in place, rename preserves ID and extension, move only changes membership", async t => {
  const { route, data, reopen } = setup(t);
  const source = path.join(data, "workspace", "before.DOCX");
  fs.writeFileSync(source, "document data");
  assert.deepEqual(await route("POST", "/v1/files/open-disk", { path: null }), { status: 200, body: null });
  const { body: document } = await route("POST", "/v1/files/import-dropped", { path: source });
  const { body: opened } = await route("POST", "/v1/files/open-disk", { path: source });
  assert.equal(document.id, opened.id);
  assert.equal(document.folderId, "folder:default");
  assert.ok(opened.lastOpenedAt >= document.lastOpenedAt);
  const { body: project } = await route("POST", "/v1/folders", { name: "Plans" });
  const { body: moved } = await route("PATCH", `/v1/files/${document.id}`, { folderId: project.id, pinned: true, dirty: true });
  assert.equal(moved.path, opened.path);
  assert.equal(moved.folderId, project.id);
  assert.equal(moved.dirty, true);
  const { body: renamed } = await route("PATCH", "/v1/files", { id: document.id, name: "After.docx" });
  assert.equal(renamed.id, document.id);
  assert.equal(renamed.name, "After.DOCX");
  assert.equal(renamed.lastOpenedAt, opened.lastOpenedAt);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(renamed.path, "utf8"), "document data");
  reopen();
  assert.deepEqual((await route("GET", `/v1/files/${document.id}`)).body, { ...renamed, dirty: false });
  assert.deepEqual(await route("GET", `/v1/files/${document.id}/path`), { status: 200, body: renamed.path });
  assert.equal((await route("POST", `/v1/files/${document.id}/open`)).body.id, document.id);
  assert.equal((await route("DELETE", "/v1/files", { id: document.id })).status, 204);
  assert.equal(fs.readFileSync(renamed.path, "utf8"), "document data");
  await assert.rejects(route("GET", `/v1/files/${document.id}`), { status: 404 });
});

test("blank routes create readable Office packages and use distinct untitled names", async t => {
  const { route } = setup(t);
  for (const [type, part] of [["doc", "word/document.xml"], ["sheet", "xl/worksheets/sheet1.xml"],
    ["slides", "ppt/presentation.xml"]]) {
    const { status, body } = await route("POST", "/v1/files", { type });
    assert.equal(status, 201);
    assert.equal(body.type, type);
    assert.equal(body.lastOpenedAt, null);
    const packageParts = unzipSync(fs.readFileSync(body.path));
    assert.match(strFromU8(packageParts["[Content_Types].xml"]), /<Types/);
    assert.ok(packageParts["_rels/.rels"].length > 0);
    assert.ok(packageParts[part].length > 0);
    const { body: next } = await route("POST", "/v1/files", { type });
    assert.notEqual(next.id, body.id);
    assert.match(next.name, / 2\.\w+$/);
  }
  await assert.rejects(route("POST", "/v1/files", { type: "image" }), { status: 415 });
});

test("registers a private staged artifact in its project and hashes the registered bytes", async t => {
  const { root, route, stageGeneration, reopen } = setup(t);
  const { body: project } = await route("POST", "/v1/folders", { name: "Generated" });
  const stage = stageGeneration(project.id, "run-1");
  try {
    const bytes = Buffer.from("GIF89a");
    const output = path.join(stage.directory, "Draft.gif");
    const outside = path.join(root, "outside.gif");
    fs.writeFileSync(output, bytes);
    fs.writeFileSync(outside, bytes);
    fs.symlinkSync(outside, path.join(stage.directory, "linked.gif"));
    await assert.rejects(route("POST", "/v1/files", { path: output, folderId: project.id }), { status: 403 });
    assert.throws(() => stage.register(outside, "gif"), { status: 403 });
    assert.throws(() => stage.register(path.join(stage.directory, "linked.gif"), "gif"), { status: 403 });
    assert.throws(() => stage.register(output, "pptx"), { status: 415 });
    fs.writeFileSync(path.join(project.path, "Draft.gif"), "keep");
    const { artifact, sha256 } = stage.register(output, "gif");
    assert.equal(artifact.folderId, project.id);
    assert.equal(artifact.artifactTaskId, "run-1");
    assert.equal(artifact.name, "Draft 2.gif");
    assert.equal(sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(fs.readFileSync(artifact.path), bytes);
    assert.equal(fs.readFileSync(path.join(project.path, "Draft.gif"), "utf8"), "keep");
    reopen();
    assert.equal((await route("GET", `/v1/files/${artifact.id}/path`)).body, artifact.path);
    assert.equal((await route("GET", `/v1/files/${artifact.id}`)).body.artifactTaskId, "run-1");
  } finally {
    stage.close();
  }
  assert.equal(fs.existsSync(stage.directory), false);
});

test("base image snapshots preserve authorized bytes and cannot be registered as output", async t => {
  let picked;
  const { root, route, stageGeneration } = setup(t, { authorizeSource: target => target === picked });
  const { body: project } = await route("POST", "/v1/folders", { name: "Design" });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
  for (const source of [path.join(project.path, "Old.png"), path.join(fs.realpathSync(root), "Selected.png")]) {
    fs.writeFileSync(source, png);
    if (path.basename(source) === "Selected.png") picked = source;
    const { body: base } = await route("POST", "/v1/files", { path: source, folderId: project.id });
    const stage = stageGeneration(project.id, "edit", base.id);
    try {
      assert.notEqual(stage.referenceImage, source);
      assert.deepEqual(fs.readFileSync(stage.referenceImage), png);
      assert.throws(() => stage.register(stage.referenceImage, "img"), { status: 403 });
      const output = path.join(stage.directory, base.name);
      fs.writeFileSync(output, "new version");
      const { artifact } = stage.register(output, "img");
      assert.notEqual(artifact.id, base.id);
      assert.notEqual(artifact.path, base.path);
      assert.equal(fs.readFileSync(artifact.path, "utf8"), "new version");
      assert.deepEqual(fs.readFileSync(source), png);
    } finally { stage.close(); }
    assert.equal(fs.existsSync(stage.referenceImage), false);
  }
});

test("base images enforce project ownership, file grants, file boundaries and formats", async t => {
  const { data, root, route, stageGeneration } = setup(t);
  const { body: project } = await route("POST", "/v1/folders", { name: "Design" });
  const source = path.join(project.path, "base.png");
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  fs.writeFileSync(source, bytes);
  const { body: base } = await route("POST", "/v1/files", { path: source, folderId: project.id });
  const stage = (id = base.id, folder = project.id) => stageGeneration(folder, "edit", id);
  assert.throws(() => stage("unknown"), { status: 404 });
  assert.throws(() => stage(base.id, "folder:default"), { status: 403 });
  for (const name of ["animated.gif", "image.bmp", "document.docx"]) {
    const target = path.join(project.path, name);
    fs.writeFileSync(target, bytes);
    const { body } = await route("POST", "/v1/files", { path: target, folderId: project.id });
    assert.throws(() => stage(body.id), { status: 415 });
  }
  fs.writeFileSync(source, "GIF89a");
  assert.throws(() => stage(), { status: 415 });
  fs.truncateSync(source, 10 * 1024 * 1024 + 1);
  assert.throws(() => stage(), { status: 413 });
  const external = path.join(fs.realpathSync(root), "ungranted.png");
  fs.writeFileSync(external, bytes);
  await assert.rejects(route("POST", "/v1/files", { path: external, folderId: project.id }), { status: 403 });
  fs.unlinkSync(source);
  fs.symlinkSync(external, source);
  assert.throws(() => stage(), { status: 403 });
  fs.unlinkSync(source);
  fs.linkSync(external, source);
  assert.throws(() => stage(), { status: 403 });
  fs.unlinkSync(source);
  assert.throws(() => stage(), { status: 404 });
  fs.writeFileSync(source, bytes);
  await route("PATCH", `/v1/files/${base.id}`, { folderId: "folder:default" });
  assert.throws(() => stage(base.id, "folder:default"), { status: 403 });
  assert.deepEqual(fs.readdirSync(path.join(data, "v2")).filter(name => name.startsWith(".generation-")), []);
});

test("duplicate creates independent bytes and IDs beside the source without overwriting a conflict", async t => {
  const { route, reopen } = setup(t);
  const { body: project } = await route("POST", "/v1/folders", { name: "Review" });
  const source = path.join(project.path, "Quarterly.XLSX");
  const bytes = Buffer.alloc(266_000, 0xa7);
  const conflict = path.join(project.path, "Quarterly copy.XLSX");
  fs.writeFileSync(source, bytes);
  fs.writeFileSync(conflict, "keep");
  const { body: original } = await route("POST", "/v1/files", { path: source, folderId: project.id });
  await route("PATCH", `/v1/files/${original.id}`, { pinned: true, dirty: true });
  const makeCopy = () => route("POST", `/v1/files/${original.id}/duplicate`);
  const [{ status, body: first }, { body: second }] = await Promise.all([makeCopy(), makeCopy()]);
  assert.equal(status, 201);
  assert.equal(new Set([original.id, first.id, second.id]).size, 3);
  assert.deepEqual([first.name, second.name], ["Quarterly copy 2.XLSX", "Quarterly copy 3.XLSX"]);
  for (const copy of [first, second]) {
    assert.equal(copy.type, original.type);
    assert.equal(copy.folderId, project.id);
    assert.equal(copy.pinned, false);
    assert.equal(copy.dirty, false);
    assert.equal(copy.lastOpenedAt, null);
    assert.deepEqual(fs.readFileSync(copy.path), bytes);
  }
  fs.writeFileSync(first.path, "copied changes");
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert.equal(fs.readFileSync(conflict, "utf8"), "keep");
  reopen();
  assert.deepEqual((await route("GET", `/v1/files/${first.id}`)).body, first);
  assert.deepEqual((await route("GET", `/v1/files/${second.id}`)).body, second);
});

test("lists legacy drafts and restores a fresh indexed workspace copy each time", async t => {
  const { route, data, reopen } = setup(t);
  assert.deepEqual(await route("GET", "/v1/files/drafts"), { status: 200, body: [] });
  const recovery = path.join(data, "document-recovery");
  fs.mkdirSync(recovery);
  const name = "Annual budget.XLSX";
  const id = `0123456789abcdef-${name}`;
  const draft = path.join(recovery, id);
  const older = "fedcba9876543210-previous.docx";
  fs.writeFileSync(draft, "editor draft bytes");
  fs.writeFileSync(path.join(recovery, older), "older");
  fs.writeFileSync(path.join(recovery, "ignored.xlsx"), "unmanaged");
  fs.symlinkSync(draft, path.join(recovery, "aaaaaaaaaaaaaaaa-linked.xlsx"));
  fs.linkSync(path.join(recovery, "ignored.xlsx"), path.join(recovery, "bbbbbbbbbbbbbbbb-linked.xlsx"));
  const previous = new Date("2025-01-02T12:00:00Z");
  const latest = new Date("2025-03-04T12:00:00Z");
  fs.utimesSync(path.join(recovery, older), previous, previous);
  fs.utimesSync(draft, latest, latest);
  const { body: drafts } = await route("GET", "/v1/files/drafts");
  assert.deepEqual(drafts, [
    { id, name, updatedAt: latest.toISOString() },
    { id: older, name: "previous.docx", updatedAt: previous.toISOString() },
  ]);
  const original = path.join(data, "workspace", name);
  fs.writeFileSync(original, "original bytes");
  const restore = () => route("POST", `/v1/files/drafts/${encodeURIComponent(id)}/restore`);
  const [{ status, body: first }, { body: second }] = await Promise.all([restore(), restore()]);
  assert.equal(status, 201);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.path, second.path);
  for (const copy of [first, second]) {
    assert.match(copy.name, /^Annual budget-recovered-\d+(?: \d+)?\.XLSX$/);
    assert.equal(copy.folderId, "folder:default");
    assert.equal((await route("GET", `/v1/files/${copy.id}/path`)).body, copy.path);
    assert.equal(fs.readFileSync(copy.path, "utf8"), "editor draft bytes");
  }
  assert.equal(fs.readFileSync(original, "utf8"), "original bytes");
  assert.equal(fs.readFileSync(draft, "utf8"), "editor draft bytes");
  assert.deepEqual((await route("GET", "/v1/files/drafts")).body, drafts);
  reopen();
  assert.deepEqual((await route("GET", `/v1/files/${first.id}`)).body, first);
  await assert.rejects(route("POST", "/v1/files/drafts/0123456789abcdef-missing.xlsx/restore"), { status: 404 });
  await assert.rejects(route("POST", "/v1/files/drafts/aaaaaaaaaaaaaaaa-linked.xlsx/restore"), { status: 403 });
  await assert.rejects(route("POST", "/v1/files/drafts/0123456789abcdef-..%2Fescape.xlsx/restore"), { status: 400 });
});

test("duplicate and restore remove only their new files when insertion or commit fails", async t => {
  const { route, data, reopen } = setup(t);
  const { body: original } = await route("POST", "/v1/files", { type: "doc", name: "Original" });
  const workspace = path.dirname(original.path);
  const recovery = path.join(data, "document-recovery");
  const draftId = "0123456789abcdef-draft.docx";
  fs.mkdirSync(recovery);
  fs.writeFileSync(path.join(recovery, draftId), "draft");
  const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER reject_duplicate BEFORE INSERT ON files WHEN NEW.name LIKE '% copy.docx'
    BEGIN SELECT RAISE(ABORT, 'copy index failure'); END;
    CREATE TABLE check_restore (folder_id TEXT REFERENCES folders(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_restore AFTER INSERT ON files WHEN NEW.name LIKE '%-recovered-%'
    BEGIN INSERT INTO check_restore VALUES ('missing'); END;`);
  await assert.rejects(route("POST", `/v1/files/${original.id}/duplicate`),
    error => error.status === 500 && error.cause?.message === "copy index failure");
  await assert.rejects(route("POST", `/v1/files/drafts/${draftId}/restore`),
    error => error.status === 500 && /FOREIGN KEY constraint failed/.test(error.cause?.message));
  assert.deepEqual(fs.readdirSync(workspace), [original.name]);
  assert.equal(fs.readFileSync(path.join(recovery, draftId), "utf8"), "draft");
  reopen();
  assert.deepEqual((await route("GET", "/v1/files")).body, [original]);
  db.exec("DROP TRIGGER reject_duplicate; DROP TRIGGER reject_restore;");
  assert.equal((await route("POST", `/v1/files/${original.id}/duplicate`)).status, 201);
  assert.equal((await route("POST", `/v1/files/drafts/${draftId}/restore`)).status, 201);
});

test("save acknowledgement clears persisted failure and dirty state after a successful transaction", async t => {
  const { route, data, reopen } = setup(t);
  const { body: document } = await route("POST", "/v1/files", { type: "doc" });
  const item = `/v1/files/${document.id}`;
  const problem = { kind: "save", reason: "disk-full", detail: "No space", at: 2000 };
  await route("PATCH", item, { pinned: true, failure: problem });
  await assert.rejects(route("PATCH", item, { pinned: false, failure: { ...problem, at: "2000" } }), { status: 400 });
  reopen();
  assert.deepEqual((await route("GET", item)).body.failure, problem);
  await route("PATCH", item, { dirty: true });
  const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER reject_save BEFORE DELETE ON file_failures
    BEGIN SELECT RAISE(ABORT, 'save index failure'); END;`);
  const beforeSave = (await route("GET", item)).body;
  await assert.rejects(route("PATCH", item, { failure: null, pinned: false }), { status: 500 });
  assert.deepEqual((await route("GET", item)).body, beforeSave);
  fs.writeFileSync(document.path, "bytes already saved by the editor");
  db.exec("DROP TRIGGER reject_save;");
  const { body: saved } = await route("PATCH", item, { failure: null });
  assert.equal(saved.id, document.id);
  assert.equal(saved.failure, undefined);
  assert.equal(saved.dirty, false);
  assert.equal(saved.pinned, true);
  assert.ok(saved.updatedAt >= beforeSave.updatedAt);
  assert.equal(fs.readFileSync(document.path, "utf8"), "bytes already saved by the editor");
  reopen();
  assert.deepEqual((await route("GET", item)).body, saved);
});

test("refuses a linked recovery directory", async t => {
  const { route, root, data } = setup(t);
  fs.symlinkSync(root, path.join(data, "document-recovery"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(route("GET", "/v1/files/drafts"), { status: 403 });
  await assert.rejects(route("POST", "/v1/files/drafts/0123456789abcdef-draft.docx/restore"), { status: 403 });
});

test("a disk conflict leaves both files and their index untouched", async t => {
  const { route, data } = setup(t);
  const workspace = path.join(data, "workspace");
  const source = path.join(workspace, "before.docx");
  const existing = path.join(workspace, "already.docx");
  fs.writeFileSync(source, "source");
  fs.writeFileSync(existing, "keep it");
  const { body: document } = await route("POST", "/v1/files", { path: source });
  await assert.rejects(route("PATCH", `/v1/files/${document.id}`, { name: "already", pinned: true }), { status: 409 });
  assert.equal(fs.readFileSync(source, "utf8"), "source");
  assert.equal(fs.readFileSync(existing, "utf8"), "keep it");
  assert.deepEqual((await route("GET", `/v1/files/${document.id}`)).body, document);
});

test("SQLite failure after the physical rename rolls back all file changes", async t => {
  const { route, data, reopen } = setup(t);
  const workspace = path.join(data, "workspace");
  const oldPath = path.join(workspace, "before.xlsx");
  const newPath = path.join(workspace, "after.xlsx");
  fs.writeFileSync(oldPath, "source");
  const { body: file } = await route("POST", "/v1/files", { path: oldPath });
  const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
  db.exec(`CREATE TRIGGER reject_relocation AFTER UPDATE OF path ON files
    WHEN NEW.path != OLD.path BEGIN SELECT RAISE(ABORT, 'test index failure'); END`);
  db.close();
  await assert.rejects(route("PATCH", `/v1/files/${file.id}`, { name: "after", pinned: true }),
    error => error.status === 500 && error.cause?.message === "test index failure");
  assert.equal(fs.readFileSync(oldPath, "utf8"), "source");
  assert.equal(fs.existsSync(newPath), false);
  reopen();
  assert.deepEqual((await route("GET", `/v1/files/${file.id}`)).body, file);
});

test("folder removal updates membership and deletes its index entry in one transaction", async t => {
  const { route, data, reopen } = setup(t);
  const { body: folder } = await route("POST", "/v1/folders", { name: "Finance" });
  const { body: file } = await route("POST", "/v1/files", { type: "sheet", folderId: folder.id });
  const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
  db.exec("CREATE TRIGGER reject_removal BEFORE DELETE ON folders BEGIN SELECT RAISE(ABORT, 'test removal failure'); END");
  db.close();
  await assert.rejects(route("DELETE", `/v1/folders/${folder.id}`), { status: 500 });
  reopen();
  assert.deepEqual((await route("GET", `/v1/folders/${folder.id}`)).body, folder);
  assert.deepEqual((await route("GET", `/v1/files/${file.id}`)).body, file);
  assert.ok(fs.statSync(file.path).size > 0);
});

test("a deferred constraint failing at COMMIT also restores the original file", async t => {
  const { route, data } = setup(t);
  const { body: file } = await route("POST", "/v1/files", { type: "doc", name: "Before" });
  const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
  db.exec(`CREATE TABLE commit_check (folder_id TEXT REFERENCES folders(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_commit AFTER UPDATE OF path ON files
    WHEN NEW.path != OLD.path BEGIN INSERT INTO commit_check VALUES ('missing'); END`);
  db.close();
  await assert.rejects(route("PATCH", `/v1/files/${file.id}`, { name: "After" }),
    error => error.status === 500 && /FOREIGN KEY constraint failed/.test(error.cause?.message));
  assert.equal(fs.existsSync(file.path), true);
  assert.equal(fs.existsSync(path.join(data, "workspace", "After.docx")), false);
  assert.deepEqual((await route("GET", `/v1/files/${file.id}`)).body, file);
});

test("refuses a linked workspace or index before opening the database", t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-library-links-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  const data = path.join(root, "data");
  const indexPath = path.join(data, "v2", "workspace-index.sqlite");
  fs.mkdirSync(outside);
  fs.mkdirSync(data);
  fs.symlinkSync(outside, path.join(data, "workspace"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => createLibrary(data), { status: 403 });
  fs.unlinkSync(path.join(data, "workspace"));
  const target = path.join(outside, "keep");
  fs.writeFileSync(target, "original");
  fs.linkSync(target, indexPath);
  assert.throws(() => createLibrary(data), { status: 403 });
  assert.equal(fs.readFileSync(target, "utf8"), "original");
});

test("outside, traversal, symlink, hard-link and platform-specific names are rejected", async t => {
  const { route, root, data } = setup(t);
  const workspace = path.join(data, "workspace");
  const outside = path.join(root, "outside.docx");
  fs.writeFileSync(outside, "outside");
  const source = path.join(workspace, "valid.docx");
  fs.writeFileSync(source, "inside");
  const { body: document } = await route("POST", "/v1/files/open-disk", { path: source });
  const link = path.join(workspace, "linked.docx");
  fs.symlinkSync(outside, link);
  const dir = path.join(workspace, "jump");
  fs.symlinkSync(root, dir, process.platform === "win32" ? "junction" : "dir");
  const hardLink = path.join(workspace, "hard.docx");
  fs.linkSync(outside, hardLink);
  for (const filePath of [outside, link, hardLink, path.join(dir, "outside.docx")]) {
    await assert.rejects(route("POST", "/v1/files/import-dropped", { path: filePath }), { status: 403 });
  }
  await assert.rejects(route("POST", "/v1/files/open-disk", { path: `${workspace}/x/../valid.docx` }), { status: 400 });
  for (const name of ["../escape", "\\escape", ".", "..", "CON.txt", "report:alternate", "end."]) {
    await assert.rejects(route("PATCH", `/v1/files/${document.id}`, { name }), { status: 400 });
    await assert.rejects(route("POST", "/v1/folders", { name }), { status: 400 });
  }
  fs.unlinkSync(source);
  fs.symlinkSync(outside, source);
  await assert.rejects(route("PATCH", `/v1/files/${document.id}`, { name: "renamed" }), { status: 403 });
  const { body } = await route("GET", `/v1/files/${document.id}`);
  assert.equal(body.missing, true);
  assert.equal(body.path, undefined);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside");
});

test("reports missing workspace folders and defers unrelated paths to the gateway", async t => {
  const { route } = setup(t);
  const { body: folder } = await route("POST", "/v1/folders", { name: "Removed" });
  fs.rmdirSync(folder.path);
  assert.deepEqual((await route("GET", `/v1/folders/${folder.id}`)).body, { ...folder, missing: true });
  await assert.rejects(route("POST", "/v1/files", { type: "doc", folderId: folder.id }), { status: 404 });
  await assert.rejects(route("PUT", "/v1/files", {}), { status: 405 });
  await assert.rejects(route("GET", "/v1/files/%2e%2e%2fescape"), { status: 400 });
  assert.equal(await route("GET", "/v1/sessions"), undefined);
});

test("native picker grants the original path for Desktop open across a library restart", async t => {
  const grants = new Set();
  let selected = null;
  const { route, root, reopen } = setup(t, {
    authorizeSource: async file => grants.delete(file),
    pickSource: async () => {
      if (selected) grants.add(selected);
      return selected;
    },
  });
  const token = randomBytes(32).toString("hex");
  const host = await startGateway({ token, readEvents: () => [],
    routes: [request => route(request.method, request.pathname, request.body, request.searchParams)] });
  t.after(() => host.close());
  const origin = `http://127.0.0.1:${host.port}`;
  const headers = { Authorization: `Bearer ${token}` };
  const pick = () => fetch(`${origin}/v1/files/open-disk`, { method: "POST", headers });
  assert.equal(await (await pick()).json(), null);
  const outside = path.join(fs.realpathSync(root), "selected.docx");
  fs.writeFileSync(outside, "original");
  await assert.rejects(route("POST", "/v1/files/import-dropped", { path: outside, authorized: true }), { status: 403 });
  selected = outside;
  const response = await pick();
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.path, outside);
  assert.equal(document.folderId, "folder:default");
  assert.equal(grants.size, 0);
  await assert.rejects(route("POST", "/v1/files/open-disk", { path: outside }), { status: 403 });

  reopen();
  assert.equal(await libraryPath({ origin, token }, document.id), outside);
  const opened = await fetch(`${origin}/v1/files/${document.id}/open`, { method: "POST", headers });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).id, document.id);
  fs.writeFileSync(await libraryPath({ origin, token }, document.id), "edited");
  assert.equal(fs.readFileSync(outside, "utf8"), "edited");
  const { body: renamed } = await route("PATCH", `/v1/files/${document.id}`, { name: "Renamed" });
  assert.equal(renamed.id, document.id);
  assert.equal(await libraryPath({ origin, token }, document.id), path.join(path.dirname(outside), "Renamed.docx"));
  assert.equal(fs.existsSync(outside), false);
  fs.unlinkSync(renamed.path);
  await assert.rejects(route("GET", `/v1/files/${document.id}/path`), { status: 404 });
});

test("an IPC grant cannot open an external symlink or authorize a sibling path", async t => {
  let grant;
  const { route, root } = setup(t, { authorizeSource: file => file === grant });
  const directory = fs.realpathSync(root);
  const selected = path.join(directory, "selected.docx");
  const sibling = path.join(directory, "sibling.docx");
  fs.writeFileSync(sibling, "ungranted");
  fs.symlinkSync(sibling, selected);
  grant = selected;
  for (const filePath of [selected, sibling]) {
    await assert.rejects(route("POST", "/v1/files/import-dropped", { path: filePath }), { status: 403 });
  }
  assert.deepEqual((await route("GET", "/v1/files")).body, []);
});

test("waiting for external file authorization does not hold a SQLite write transaction", async t => {
  const started = Promise.withResolvers();
  const grant = Promise.withResolvers();
  const { route, root, data } = setup(t, { authorizeSource: () => {
    started.resolve();
    return grant.promise;
  } });
  const source = path.join(fs.realpathSync(root), "selected.xlsx");
  fs.writeFileSync(source, "external file");
  const pending = route("POST", "/v1/files/import-dropped", { path: source });
  await started.promise;
  try {
    const db = new DatabaseSync(path.join(data, "v2", "workspace-index.sqlite"));
    try { db.exec("BEGIN IMMEDIATE; ROLLBACK;"); }
    finally { db.close(); }
    assert.equal((await route("POST", "/v1/folders", { name: "Independent" })).status, 201);
  } finally {
    grant.resolve(true);
    await pending;
  }
  assert.equal((await pending).body.path, source);
});

test("the production Host asks its IPC parent to authorize an open-disk selection", { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "officedex-library-ipc-"));
  const source = path.join(fs.realpathSync(root), "picked.xlsx");
  fs.writeFileSync(source, "workbook");
  const token = randomBytes(32).toString("hex");
  const child = fork(new URL("../main.mjs", import.meta.url), { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ready = once(child, "message");
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData: path.join(root, "data") });
  const [startup] = await ready;
  assert.equal(startup.type, "host:ready");
  const origin = `http://127.0.0.1:${startup.port}`;
  const health = await fetch(`${origin}/v1/health`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const selected = once(child, "message");
  const response = fetch(`${origin}/v1/files/open-disk`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  const [message] = await selected;
  assert.equal(message.type, "host:pick-file");
  child.send({ type: "desktop:file-selected", id: message.id, path: source });
  const opened = await response;
  assert.equal(opened.status, 200);
  assert.equal(await libraryPath({ origin, token }, (await opened.json()).id), source);
});
