import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync, writeSync, readFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { blankOfficeFile } from "./library-blank.mjs";

const defaultId = "folder:default";
const officeTypes = new Map([[".docx", "doc"], [".xlsx", "sheet"], [".pptx", "slides"]]);
const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".tif", ".tiff"]);
const blanks = new Map([["doc", "Untitled document.docx"], ["sheet", "Untitled workbook.xlsx"],
  ["slides", "Untitled presentation.pptx"]]);
const failureReasons = new Set(["permission-denied", "source-changed", "disk-full", "invalid-docx", "too-large", "unknown"]);

function failure(status, message, cause) {
  return Object.assign(new Error(message, { cause }), { status });
}

function stat(file) {
  return lstatSync(file, { throwIfNoEntry: false });
}

function safeName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name === "." || name === ".." || /[<>:"/\\|?*\p{Cc}]/u.test(name) ||
      name.endsWith(".") || Buffer.byteLength(name) > 255 ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(?:\.|$)/i.test(name)) {
    throw failure(400, "Invalid name");
  }
  return name;
}

function recordId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(value)) {
    throw failure(400, "Invalid library ID");
  }
  return value;
}

export function documentId(value) {
  // 1.x encoded the original absolute path in the stable document ID.
  if (typeof value === "string" && value.length <= 12_288 &&
      /^document:(?:[A-Za-z0-9_.~!$&'()*+,:;=@-]|%[0-9a-fA-F]{2})+$/.test(value)) return value;
  return recordId(value);
}

function routeId(value, validate = recordId) {
  try { return validate(decodeURIComponent(value)); }
  catch { throw failure(400, "Invalid library ID"); }
}

function requestBody(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw failure(400, "Expected a JSON object");
  return body;
}

function fileFailure(value) {
  if (value === undefined || value === null) return value;
  const { kind, reason, detail, at } = requestBody(value);
  if ((kind !== "open" && kind !== "save") || !failureReasons.has(reason) ||
      typeof detail !== "string" || !Number.isSafeInteger(at) || at < 0) {
    throw failure(400, "Invalid file failure");
  }
  return { kind, reason, detail, at };
}

function realDirectory(directory) {
  const entry = stat(directory);
  if (!entry) throw failure(404, "Directory is unavailable");
  if (!entry.isDirectory()) throw failure(403, "Expected a real directory");
}

function ensureDirectory(directory) {
  if (!stat(directory)) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  realDirectory(directory);
}

function compensate(action, undo) {
  try { return action(); }
  catch (error) {
    try { undo(); }
    catch (rollbackError) {
      throw failure(500, "Library update and rollback failed", new AggregateError([error, rollbackError]));
    }
    throw error;
  }
}

function renameExclusive(source, destination) {
  // Linking publishes the filename without ever replacing a concurrent writer's file.
  linkSync(source, destination);
  compensate(() => unlinkSync(source), () => unlinkSync(destination));
}

function extensionType(file, allowImages) {
  const ext = path.extname(file).toLowerCase();
  const type = officeTypes.get(ext) ?? (allowImages && imageExtensions.has(ext) ? "image" : undefined);
  if (!type) throw failure(415, "Unsupported file type");
  return type;
}

function absoluteFilePath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") ||
      (path.sep === "/" && value.includes("\\")) || value.split(/[/\\]/).some(part => part === ".." || part === ".")) {
    throw failure(400, "Expected an absolute path without traversal");
  }
  return path.normalize(value);
}

function legacyPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") ||
      (path.sep === "/" && value.includes("\\")) || value.split(/[/\\]/).includes("..")) return;
  return path.resolve(value);
}

function legacyTime(value) {
  const stamp = typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isSafeInteger(stamp) ? stamp : null;
}

function outsideDirectory(relative) {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function regularFile(file) {
  const entry = stat(file);
  if (!entry) throw failure(404, "Document is unavailable");
  if (!entry.isFile() || entry.nlink !== 1) throw failure(403, "Expected a regular, unlinked document file");
  return entry;
}

function copyContents(source, expected, destination, hash) {
  const descriptor = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(descriptor);
    if (!actual.isFile() || actual.nlink !== 1 || expected.dev !== actual.dev || expected.ino !== actual.ino ||
        expected.size !== actual.size) {
      throw failure(403, "Copy source changed");
    }
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let remaining = actual.size;
    while (remaining > 0) {
      const bytes = readSync(descriptor, buffer, 0, Math.min(buffer.length, remaining), null);
      if (bytes === 0) throw failure(409, "Copy source changed");
      hash?.update(buffer.subarray(0, bytes));
      for (let offset = 0; offset < bytes;) {
        const count = writeSync(destination, buffer, offset, bytes - offset);
        if (count === 0) throw failure(500, "Incomplete document copy");
        offset += count;
      }
      remaining -= bytes;
    }
    const after = fstatSync(descriptor);
    if (actual.size !== after.size || actual.mtimeMs !== after.mtimeMs || actual.ctimeMs !== after.ctimeMs) {
      throw failure(409, "Copy source changed");
    }
  } finally {
    closeSync(descriptor);
  }
}

function draftName(id) {
  if (Buffer.byteLength(id) > 255 || !/^[a-f0-9]{16}-/.test(id)) return undefined;
  const name = id.slice(17);
  try {
    if (safeName(name) !== name || !officeTypes.has(path.extname(name).toLowerCase())) return undefined;
  } catch { return undefined; }
  return name;
}

function generatedName(stem, suffix, extension) {
  const available = 255 - Buffer.byteLength(suffix + extension);
  let bytes = 0;
  let prefix = "";
  for (const character of stem) {
    bytes += Buffer.byteLength(character);
    if (bytes > available) break;
    prefix += character;
  }
  return safeName(`${prefix.trimEnd()}${suffix}${extension}`);
}

function grantedPath(file) {
  const directory = path.dirname(file);
  if (realpathSync(directory) !== directory) throw failure(403, "The authorized directory has changed");
  regularFile(file);
  if (realpathSync(file) !== file) throw failure(403, "The grant must identify the canonical document path");
  return file;
}

/** External paths require an exact grant from trusted Host IPC. No request field grants access. */
export function createLibrary(root, { authorizeSource = () => false, pickSource } = {}) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  realDirectory(root);
  const dataRoot = realpathSync(root);
  const workspace = path.join(dataRoot, "workspace");
  const recovery = path.join(dataRoot, "document-recovery");
  const suppliedWorkspace = path.resolve(root, "workspace");
  const versionedRoot = path.join(dataRoot, "v2");
  ensureDirectory(versionedRoot);
  ensureDirectory(workspace);
  const dbPath = path.join(versionedRoot, "workspace-index.sqlite");
  for (const file of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) {
    const entry = stat(file);
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw failure(403, "Invalid library index file");
  }
  const db = new DatabaseSync(dbPath);
  const dirty = new Set();

  function transaction(action, undo = () => {}) {
    // Never yield while the connection holds the write lock, including disk compensation.
    db.exec("BEGIN IMMEDIATE");
    return compensate(() => {
      const result = action();
      if (typeof result?.then === "function") throw new TypeError("Library transactions must be synchronous");
      db.exec("COMMIT");
      return result;
    }, () => {
      try { undo(); }
      finally { if (db.isTransaction) db.exec("ROLLBACK"); }
    });
  }

  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
    transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, fs_identity TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS drive_assets (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, folder_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS retired_project_paths (
        path TEXT PRIMARY KEY, fs_identity TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL CHECK (type IN ('doc', 'sheet', 'slides', 'image')),
        folder_id TEXT NOT NULL REFERENCES folders(id),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_opened_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        external INTEGER NOT NULL DEFAULT 0 CHECK (external IN (0, 1))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS file_failures (
        file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
        payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS files_by_folder ON files(folder_id);
      `);
      if (!db.prepare("PRAGMA table_info(files)").all().some(column => column.name === "artifact_task_id")) {
        db.exec("ALTER TABLE files ADD COLUMN artifact_task_id TEXT");
      }
      if (!db.prepare("PRAGMA table_info(files)").all().some(column => column.name === "pending_grant")) {
        db.exec("ALTER TABLE files ADD COLUMN pending_grant INTEGER NOT NULL DEFAULT 0 CHECK (pending_grant IN (0, 1))");
      }
      for (const table of ["folders", "retired_project_paths"]) {
        if (db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === "fs_identity")) continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN fs_identity TEXT`);
        const update = db.prepare(`UPDATE ${table} SET fs_identity = ? WHERE path = ?`);
        for (const row of db.prepare(`SELECT path FROM ${table}`).all()) {
          const identity = availablePath(() => projectIdentity(row.path, table === "folders" && row.path === workspace));
          if (identity) update.run(identity, row.path);
        }
      }
      const folderColumns = new Set(db.prepare("PRAGMA table_info(folders)").all().map(column => column.name));
      for (const column of ["created_at", "updated_at", "last_active_at"]) {
        if (!folderColumns.has(column)) db.exec(`ALTER TABLE folders ADD COLUMN ${column} INTEGER`);
      }
      db.prepare("INSERT OR IGNORE INTO folders (id, name, path, fs_identity) VALUES (?, ?, ?, ?)")
        .run(defaultId, "OfficeDex", workspace, projectIdentity(workspace, true));
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function workspaceRelative(value) {
    let relative = path.relative(workspace, value);
    if (outsideDirectory(relative)) relative = path.relative(suppliedWorkspace, value);
    return outsideDirectory(relative) ? undefined : relative;
  }

  function confined(value, kind) {
    const relative = workspaceRelative(absoluteFilePath(value));
    if (relative === undefined) throw failure(403, "Path is outside the workspace");
    const components = relative ? relative.split(path.sep) : [];
    for (const component of components) {
      if (component !== safeName(component)) throw failure(400, "Invalid path component");
    }
    // Validate every component and return its canonical spelling for index deduplication.
    realDirectory(dataRoot);
    if (realpathSync(dataRoot) !== dataRoot) throw failure(403, "Library root changed");
    let current = workspace;
    realDirectory(current);
    for (const component of components.slice(0, kind === "file" ? -1 : undefined)) {
      current = path.join(current, component);
      realDirectory(current);
    }
    if (kind === "file") {
      if (!components.length) throw failure(400, "Expected a document path");
      current = path.join(current, components.at(-1));
      regularFile(current);
    }
    const canonical = realpathSync(current);
    if (outsideDirectory(path.relative(workspace, canonical))) throw failure(403, "Path is outside the workspace");
    return canonical;
  }

  function indexedPath(row) {
    if (row.pending_grant) throw failure(403, "Open this external document with the native picker to authorize its path");
    return row.external ? grantedPath(row.path) : confined(row.path, "file");
  }

  async function importSource(value) {
    const requested = absoluteFilePath(value);
    if (workspaceRelative(requested) !== undefined) return { path: confined(requested, "file"), external: false };
    if (await authorizeSource(requested) !== true) throw failure(403, "Path is outside the workspace");
    return { path: grantedPath(requested), external: true };
  }

  function folder(id) {
    const key = recordId(id);
    const row = key === defaultId ? db.prepare("SELECT * FROM folders WHERE path = ?").get(workspace)
      : db.prepare("SELECT * FROM folders WHERE id = ?").get(key);
    if (!row) throw failure(404, "Folder not found");
    return row;
  }

  function file(id) {
    const row = db.prepare("SELECT * FROM files WHERE id = ?").get(documentId(id));
    if (!row) throw failure(404, "Document not found");
    return row;
  }

  function projectIdentity(indexed, isDefault) {
    const root = confined(indexed, "directory");
    if (root !== indexed || (isDefault ? root !== workspace : path.dirname(root) !== workspace)) {
      throw failure(403, "The project folder has changed");
    }
    const entry = lstatSync(root, { bigint: true });
    if (!entry.isDirectory()) throw failure(403, "The project folder has changed");
    return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
  }

  function resolveFsGrant(folderId) {
    const project = folder(folderId);
    const root = project.path;
    const isDefault = root === workspace;
    const rootIdentity = projectIdentity(root, isDefault);
    if (rootIdentity !== project.fs_identity) throw failure(403, "The project folder has changed");
    const withinProject = candidate => {
      const relative = path.relative(root, candidate);
      return relative !== "" && !outsideDirectory(relative);
    };
    const excludedPaths = new Set([versionedRoot, recovery]);
    if (isDefault) {
      const projects = db.prepare(`SELECT path, fs_identity FROM folders WHERE path <> ? AND
        (fs_identity IS NOT NULL OR path NOT IN (SELECT path FROM retired_project_paths))
        UNION SELECT path, fs_identity FROM retired_project_paths`).all(workspace);
      // A missing project may have moved anywhere inside the larger default grant.
      for (const row of projects) {
        if (!withinProject(row.path)) continue;
        if (!row.fs_identity || availablePath(() => projectIdentity(row.path, false)) !== row.fs_identity) {
          throw failure(403, "An indexed project folder is unavailable");
        }
        excludedPaths.add(row.path);
      }
    }
    const protectedPaths = new Set();
    for (const row of db.prepare("SELECT path, folder_id, external FROM files").iterate()) {
      if (!withinProject(row.path)) continue;
      if (row.folder_id !== project.id || row.external) excludedPaths.add(row.path);
      else protectedPaths.add(row.path);
    }
    return {
      root,
      excludedPaths: [...excludedPaths].sort(),
      protectedPaths: [...protectedPaths].sort(),
      rootIdentity,
    };
  }

  function resolveScriptFile(id, folderId) {
    const row = file(id);
    if (!row.external || row.pending_grant || row.folder_id !== folder(folderId).id) return;
    const target = indexedPath(row);
    const relative = path.relative(dataRoot, target);
    if (!outsideDirectory(relative)) return;
    return { id: row.id, name: row.name, path: target };
  }

  function availablePath(validate) {
    try { return validate(); }
    catch (error) {
      if ([400, 403, 404].includes(error.status) ||
          ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return undefined;
      throw error;
    }
  }

  function folderBody(row) {
    const present = availablePath(() => {
      if (workspaceRelative(row.path) !== undefined) return confined(row.path, "directory");
      realDirectory(row.path);
      return row.path;
    });
    return { id: row.id, name: row.name, path: row.path,
      ...(row.path === workspace ? { isDefault: true } : {}),
      ...(!present ? { missing: true } : {}),
      ...(row.created_at == null ? {} : { createdAt: row.created_at }),
      ...(row.updated_at == null ? {} : { updatedAt: row.updated_at }),
      ...(row.last_active_at == null ? {} : { lastActiveAt: row.last_active_at }) };
  }

  function fileBody(row) {
    const validPath = availablePath(() => indexedPath(row));
    const lastFailure = db.prepare("SELECT payload FROM file_failures WHERE file_id = ?").get(row.id);
    return { id: row.id, name: row.name, type: row.type, folderId: row.folder_id,
      ...(validPath ? { path: validPath } : { missing: true }),
      ...(lastFailure ? { failure: JSON.parse(lastFailure.payload) } : {}),
      ...(row.artifact_task_id ? { artifactTaskId: row.artifact_task_id } : {}),
      createdAt: row.created_at, updatedAt: row.updated_at, lastOpenedAt: row.last_opened_at,
      pinned: Boolean(row.pinned), dirty: dirty.has(row.id) };
  }

  // Startup-only import. Existing v2 rows win collisions so a retry keeps their edits and grants.
  function importLegacy(tables) {
    requestBody(tables);
    const rows = name => {
      const value = Object.hasOwn(tables, name) ? tables[name] : [];
      if (!Array.isArray(value)) throw failure(400, `Expected legacy ${name} rows`);
      return value;
    };
    const workspaceRows = rows("workspaces");
    const mergedFiles = new Map();
    const normalizePath = (value, kind) => {
      const absolute = legacyPath(value);
      if (!absolute) return;
      const relative = workspaceRelative(absolute);
      if (relative === undefined) return absolute;
      const target = path.join(workspace, relative);
      return availablePath(() => confined(target, kind)) ?? target;
    };
    for (const row of rows("documents")) {
      const target = normalizePath(row?.file_path, "file");
      if (target && !mergedFiles.has(target)) mergedFiles.set(target, { document: row });
    }
    for (const row of rows("recent_files")) {
      const target = normalizePath(row?.file_path, "file");
      if (!target) continue;
      const entry = mergedFiles.get(target) ?? {};
      if (!entry.recent || (legacyTime(row.last_opened_at) ?? -Infinity) >
          (legacyTime(entry.recent.last_opened_at) ?? -Infinity)) entry.recent = row;
      mergedFiles.set(target, entry);
    }
    for (const row of rows("artifacts")) {
      const entry = mergedFiles.get(normalizePath(row?.file_path, "file"));
      if (entry && !entry.artifact) entry.artifact = row;
    }

    return transaction(() => {
      const counts = { folders: 0, files: 0 };
      const aliases = new Map();
      const folderAt = db.prepare("SELECT * FROM folders WHERE path = ?");
      const folderById = db.prepare("SELECT * FROM folders WHERE id = ?");
      const retired = db.prepare("SELECT 1 FROM retired_project_paths WHERE path = ?");
      const insertFolder = db.prepare(`INSERT INTO folders (id, name, path, fs_identity, created_at, updated_at, last_active_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const row of workspaceRows) {
        const target = normalizePath(row?.path, "directory");
        const id = availablePath(() => recordId(row?.id));
        if (!target || !id || id === defaultId) continue;
        const existing = folderAt.get(target);
        const byId = folderById.get(id);
        const name = typeof row.name === "string" && row.name.trim() ? row.name : path.basename(target) || "Workspace";
        const times = [legacyTime(row.created_at), legacyTime(row.updated_at), legacyTime(row.last_active_at)];
        if (existing?.id === defaultId && !byId) {
          db.exec("PRAGMA defer_foreign_keys = ON");
          db.prepare(`UPDATE folders SET id = ?, name = ?, created_at = ?, updated_at = ?, last_active_at = ?
            WHERE id = ?`).run(id, name, ...times, defaultId);
          db.prepare("UPDATE files SET folder_id = ? WHERE folder_id = ?").run(id, defaultId);
          counts.folders++;
        } else if (existing || byId) {
          aliases.set(id, existing?.id ?? byId.id);
          continue;
        } else {
          const identity = workspaceRelative(target) !== undefined && !retired.get(target)
            ? availablePath(() => projectIdentity(target, false)) ?? null : null;
          insertFolder.run(id, name, target, identity, ...times);
          counts.folders++;
        }
        aliases.set(id, id);
      }
      const defaultFolderId = folder(defaultId).id;
      const insertFile = db.prepare(`INSERT INTO files
        (id, name, path, type, folder_id, created_at, updated_at, last_opened_at, pinned, external, artifact_task_id, pending_grant)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
      for (const [target, { document, recent, artifact }] of mergedFiles) {
        const extension = path.extname(target).toLowerCase();
        const type = officeTypes.get(extension) ?? (imageExtensions.has(extension) ? "image" : undefined);
        if (!type) continue;
        const id = document ? availablePath(() => documentId(document.id))
          : `legacy-file:${createHash("sha256").update(target).digest("hex")}`;
        if (!id) continue;
        const folderId = aliases.get(document?.workspace_id) ?? aliases.get(recent?.workspace_id) ?? defaultFolderId;
        const external = Number(workspaceRelative(target) === undefined);
        const metadata = document ?? recent;
        const name = typeof metadata.file_name === "string" && metadata.file_name.trim() ? metadata.file_name : path.basename(target);
        const opened = legacyTime(recent?.last_opened_at);
        const updated = legacyTime(document?.updated_at) ?? legacyTime(artifact?.synced_at) ?? opened ?? 0;
        const created = legacyTime(document?.created_at) ?? updated;
        const task = document?.current_artifact_task_id || recent?.task_id || artifact?.task_id;
        counts.files += Number(insertFile.run(id, name, target, type, folderId, created, updated, opened,
          Number(document?.pinned === 1 || document?.pinned === true), external,
          typeof task === "string" && task ? task : null, external).changes);
      }
      return counts;
    });
  }

  function addFolder(body) {
    const name = safeName(body.name);
    const target = path.join(confined(workspace, "directory"), name);
    const id = randomUUID();
    let created = false;
    return transaction(() => {
      mkdirSync(target, { mode: 0o700 });
      created = true;
      const canonical = realpathSync(target);
      db.prepare("INSERT INTO folders (id, name, path, fs_identity) VALUES (?, ?, ?, ?)")
        .run(id, name, canonical, projectIdentity(canonical, false));
      return folderBody(folder(id));
    }, () => { if (created) rmdirSync(target); });
  }

  function registerFile(target, type, folderId, opened, external = false, reuseExisting = false, artifactTaskId = null) {
    const now = Date.now();
    db.prepare(`INSERT INTO files (id, name, path, type, folder_id, created_at, updated_at, last_opened_at, external, artifact_task_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${reuseExisting ? "ON CONFLICT(path) DO NOTHING" : ""}`)
      .run(randomUUID(), path.basename(target), target, type, folderId, now, now, opened ? now : null, Number(external), artifactTaskId);
    if (opened) db.prepare("UPDATE files SET last_opened_at = ? WHERE path = ?").run(now, target);
    return fileBody(db.prepare("SELECT * FROM files WHERE path = ?").get(target));
  }

  async function importFile(value, folderId, opened, allowImages) {
    const source = await importSource(value);
    return transaction(() => {
      const target = indexedPath(source);
      if (source.external) db.prepare("UPDATE files SET pending_grant = 0 WHERE path = ? AND pending_grant = 1").run(target);
      return registerFile(target, extensionType(target, allowImages),
        folder(folderId ?? defaultId).id, opened, source.external, true);
    });
  }

  function openFile(id) {
    return transaction(() => {
      const row = file(id);
      indexedPath(row);
      db.prepare("UPDATE files SET last_opened_at = ? WHERE id = ?").run(Date.now(), row.id);
      return fileBody(file(row.id));
    });
  }

  function makeBlank(body) {
    const fallback = blanks.get(body.type);
    if (!fallback) throw failure(415, "Unsupported blank document type");
    const ext = path.extname(fallback);
    const name = body.name === undefined ? fallback : renamedFileName(body.name, ext);
    return createFile(() => {
      const project = folder(body.folderId ?? defaultId);
      const bytes = blankOfficeFile(body.type);
      return { directory: confined(project.path, "directory"), name, type: body.type, folderId: project.id,
        unique: body.name === undefined, write: descriptor => writeFileSync(descriptor, bytes) };
    });
  }

  function createFile(prepare) {
    let created;
    return transaction(() => {
      const { directory, name, type, folderId, external, unique, write, artifactTaskId } = prepare();
      const ext = path.extname(name);
      const stem = path.basename(name, ext);
      for (let i = 1; i <= (unique ? 999 : 1); i++) {
        const candidate = path.join(directory, i === 1 ? name : generatedName(stem, ` ${i}`, ext));
        if (db.prepare("SELECT 1 FROM files WHERE path = ?").get(candidate)) {
          continue;
        }
        let descriptor;
        try { descriptor = openSync(candidate, "wx", 0o600); }
        catch (error) {
          if (error.code === "EEXIST") continue;
          throw error;
        }
        created = candidate;
        try { write(descriptor); }
        finally { closeSync(descriptor); }
        if (type === "pdf") {
          const id = randomUUID();
          db.prepare("INSERT INTO drive_assets VALUES (?, ?, ?, ?)").run(id, path.basename(candidate), candidate, folderId);
          return { id, name: path.basename(candidate), path: candidate, folderId };
        }
        return registerFile(realpathSync(candidate), type, folderId, false, external, false, artifactTaskId);
      }
      throw failure(409, "No free document name");
    }, () => { if (created) unlinkSync(created); });
  }

  function duplicateFile(id) {
    return createFile(() => {
      const row = file(id);
      const source = indexedPath(row);
      const expected = regularFile(source);
      const ext = path.extname(source);
      return {
        directory: path.dirname(source), name: generatedName(path.basename(source, ext), " copy", ext),
        type: row.type, folderId: row.folder_id, external: Boolean(row.external), unique: true,
        write: descriptor => copyContents(source, expected, descriptor),
      };
    });
  }

  function authorizedBaseImage(id, project) {
    const row = file(id);
    if (row.folder_id !== project.id || row.pending_grant) throw failure(403, "Reference image is not authorized for this project");
    const source = indexedPath(row);
    const grant = resolveFsGrant(project.id);
    if (row.external ? !outsideDirectory(path.relative(dataRoot, source)) :
      outsideDirectory(path.relative(grant.root, source)) ||
      grant.excludedPaths.some(excluded => !outsideDirectory(path.relative(excluded, source)))) {
      throw failure(403, "Reference image is outside this project's grant");
    }
    return { row, source };
  }

  function baseImageTaskId(id, folderId) {
    // An unavailable base still gets a turn so snapshot validation can report its failure.
    return availablePath(() => {
      const { row } = authorizedBaseImage(id, folder(folderId));
      return row.type === "image" ? row.artifact_task_id : undefined;
    });
  }

  function snapshotBaseImage(id, project, stagingRoot) {
    const { row, source } = authorizedBaseImage(id, project);
    const extension = path.extname(source).toLowerCase();
    if (row.type !== "image" || ![".png", ".jpg", ".jpeg", ".webp"].includes(extension)) {
      throw failure(415, "Reference image must be PNG, JPEG or WebP");
    }
    const expected = regularFile(source);
    if (expected.size > 10 * 1024 * 1024) throw failure(413, "Reference image exceeds 10 MiB");
    const snapshot = path.join(stagingRoot, `reference${extension}`);
    const descriptor = openSync(snapshot, "wx+", 0o600);
    try {
      copyContents(source, expected, descriptor);
      const header = Buffer.alloc(12);
      const length = readSync(descriptor, header, 0, header.length, 0);
      const matches = extension === ".png" ? length >= 8 && header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
        : extension === ".webp" ? length === 12 && header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8) === "WEBP"
        : length >= 3 && header.readUIntBE(0, 3) === 0xffd8ff;
      if (!matches) throw failure(415, "Reference image content does not match its file type");
    } finally {
      closeSync(descriptor);
    }
    return snapshot;
  }

  function stageGeneration(folderId, turnId, baseFileId, appendId) {
    const project = folder(folderId);
    const artifactTaskId = recordId(turnId);
    confined(project.path, "directory");
    realDirectory(versionedRoot);
    const stagingRoot = mkdtempSync(path.join(versionedRoot, ".generation-"));
    const close = () => rmSync(stagingRoot, { recursive: true, force: true });
    const directory = baseFileId === undefined ? stagingRoot : path.join(stagingRoot, "output");
    const referenceImage = baseFileId === undefined ? undefined : compensate(() => {
      mkdirSync(directory, { mode: 0o700 });
      return snapshotBaseImage(baseFileId, project, stagingRoot);
    }, close);
    const workbook = appendId === undefined ? undefined : compensate(() => {
      const { row, source } = authorizedBaseImage(appendId, project);
      if (row.type !== "sheet" || path.extname(source).toLowerCase() !== ".xlsx") throw failure(415, "Choose an XLSX workbook");
      if (dirty.has(appendId)) throw failure(409, "Save the workbook before adding a worksheet");
      const snapshot = path.join(stagingRoot, "base.xlsx");
      const hash = createHash("sha256");
      const fd = openSync(snapshot, "wx", 0o600);
      try { copyContents(source, regularFile(source), fd, hash); } finally { closeSync(fd); }
      return { source, snapshot, digest: hash.digest("hex") };
    }, close);
    return {
      directory, referenceImage, appendWorkbook: workbook?.snapshot,
      register(filePath, documentType) {
        const source = absoluteFilePath(filePath);
        const relative = path.relative(directory, source);
        if (!relative || outsideDirectory(relative) || realpathSync(source) !== source) {
          throw failure(403, "Generated output is outside its staging directory");
        }
        const expected = regularFile(source);
        if (!expected.size) throw failure(422, "Generated output is empty");
        const name = safeName(path.basename(source));
        const type = extensionType(name, true);
        const expectedType = { docx: "doc", report: "doc", xlsx: "sheet", pptx: "slides", img: "image", gif: "image" }[documentType];
        if (!expectedType || type !== expectedType || (documentType === "gif" && path.extname(name).toLowerCase() !== ".gif")) {
          throw failure(415, "Generated output has the wrong file type");
        }
        const hash = createHash("sha256");
        if (workbook) {
          const { row, source: current } = authorizedBaseImage(appendId, project);
          if (current !== workbook.source || dirty.has(appendId) || documentType !== "xlsx" || source === workbook.snapshot) {
            throw failure(409, "The original workbook changed during generation");
          }
          const temporary = path.join(path.dirname(current), `.officedex-${randomUUID()}.xlsx`);
          const fd = openSync(temporary, "wx", regularFile(current).mode & 0o777);
          try {
            try { copyContents(source, expected, fd, hash); } finally { closeSync(fd); }
            if (createHash("sha256").update(readFileSync(current)).digest("hex") !== workbook.digest) {
              throw failure(409, "The original workbook changed during generation");
            }
            renameSync(temporary, current);
          } finally { rmSync(temporary, { force: true }); }
          return { artifact: fileBody(row), sha256: hash.digest("hex") };
        }
        const artifact = createFile(() => ({
          directory: confined(folder(project.id).path, "directory"), name, type, folderId: project.id, unique: true, artifactTaskId,
          write: descriptor => copyContents(source, expected, descriptor, hash),
        }));
        return { artifact, sha256: hash.digest("hex") };
      },
      close,
    };
  }

  function recoveryDirectory() {
    realDirectory(dataRoot);
    if (realpathSync(dataRoot) !== dataRoot) throw failure(403, "Library root changed");
    realDirectory(recovery);
    return recovery;
  }

  function listDrafts() {
    let directory;
    try { directory = recoveryDirectory(); }
    catch (error) { if (error.status === 404) return []; throw error; }
    const drafts = [];
    for (const id of readdirSync(directory)) {
      const name = draftName(id);
      if (!name) continue;
      const entry = stat(path.join(directory, id));
      if (entry?.isFile() && entry.nlink === 1) drafts.push({ id, name, updatedAt: entry.mtime.toISOString() });
    }
    return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  function restoreDraft(segment) {
    let id;
    try { id = decodeURIComponent(segment); }
    catch { throw failure(400, "Invalid draft ID"); }
    const name = draftName(id);
    if (!name) throw failure(400, "Invalid draft ID");
    return createFile(() => {
      const source = path.join(recoveryDirectory(), id);
      const expected = regularFile(source);
      const ext = path.extname(name);
      return {
        directory: confined(workspace, "directory"),
        name: generatedName(path.basename(name, ext), `-recovered-${Date.now()}`, ext),
        type: extensionType(name, false), folderId: folder(defaultId).id, unique: true,
        write: descriptor => copyContents(source, expected, descriptor),
      };
    });
  }

  function renamedFileName(value, ext) {
    const requested = safeName(value);
    const stem = path.extname(requested).toLowerCase() === ext.toLowerCase()
      ? requested.slice(0, -ext.length) : requested;
    return safeName(`${safeName(stem)}${ext}`);
  }

  function updateFile(id, body) {
    const nextFailure = fileFailure(body.failure);
    const saved = body.saved === true || nextFailure === null;
    let relocated;
    const result = transaction(() => {
      const row = file(id);
      const folderId = body.folderId === undefined ? row.folder_id : folder(body.folderId).id;
      if (body.pinned !== undefined && typeof body.pinned !== "boolean") throw failure(400, "Invalid pinned state");
      if (body.dirty !== undefined && typeof body.dirty !== "boolean") throw failure(400, "Invalid dirty state");
      if (body.saved !== undefined && body.saved !== true) throw failure(400, "Invalid saved state");
      let target = row.path;
      let name = row.name;
      if (body.name !== undefined) {
        const source = indexedPath(row);
        name = renamedFileName(body.name, path.extname(source));
        target = path.join(path.dirname(source), name);
        if (target !== row.path) {
          if (db.prepare("SELECT 1 FROM files WHERE path = ? AND id != ?").get(target, row.id)) {
            throw failure(409, "Document name is already indexed");
          }
          renameExclusive(source, target);
          relocated = { source, target };
          target = realpathSync(target);
          name = path.basename(target);
        }
      }
      if (target !== row.path || name !== row.name || folderId !== row.folder_id || saved ||
          (body.pinned !== undefined && body.pinned !== Boolean(row.pinned))) {
        db.prepare(`UPDATE files SET name = ?, path = ?, folder_id = ?, pinned = ?, updated_at = ? WHERE id = ?`)
          .run(name, target, folderId, Number(body.pinned ?? Boolean(row.pinned)), Date.now(), row.id);
      }
      if (nextFailure) {
        db.prepare(`INSERT INTO file_failures (file_id, payload) VALUES (?, ?)
          ON CONFLICT(file_id) DO UPDATE SET payload = excluded.payload`).run(row.id, JSON.stringify(nextFailure));
      } else if (saved) {
        db.prepare("DELETE FROM file_failures WHERE file_id = ?").run(row.id);
      }
      return file(row.id);
    }, () => {
      if (relocated) renameExclusive(relocated.target, relocated.source);
    });
    if (saved || body.dirty === false) dirty.delete(id);
    else if (body.dirty === true) dirty.add(id);
    return fileBody(result);
  }

  return {
    close() { db.close(); },
    importLegacy,
    stageGeneration,
    baseImageTaskId,
    resolveFsGrant,
    workspaceBridge: {
      saveExportedFile({ fileName, buffer, folderId = defaultId }) {
        const name = safeName(fileName);
        const type = path.extname(name).toLowerCase() === ".pdf" ? "pdf" : extensionType(name, true);
        const saved = createFile(() => ({ name, type, unique: true, folderId: folder(folderId).id,
          directory: resolveFsGrant(folderId).root, write: fd => writeFileSync(fd, buffer) }));
        return { fileId: saved.id, name: saved.name, folderId: saved.folderId, path: saved.path };
      },
      readWorkspaceFile(id, folderId = defaultId) {
        const row = db.prepare("SELECT * FROM drive_assets WHERE id = ?").get(documentId(id)) ?? file(id);
        const grant = resolveFsGrant(folderId);
        if (row.external || row.folder_id !== folder(folderId).id || outsideDirectory(path.relative(grant.root, row.path)) ||
            grant.excludedPaths.some(p => !outsideDirectory(path.relative(p, row.path)))) throw failure(403, "Invalid workspace asset");
        const fd = openSync(indexedPath(row), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw failure(400, "Invalid workspace file");
          return { name: row.name, buffer: readFileSync(fd) };
        } finally { closeSync(fd); }
      },
    },
    resolveScriptFile,
    async route({ method, pathname, body, searchParams }) {
      const drafts = /^\/v1\/files\/drafts(?:\/([^/]+)\/restore)?\/?$/.exec(pathname);
      const fileAction = /^\/v1\/files\/([^/]+)\/(path|open|duplicate)\/?$/.exec(pathname);
      const match = /^\/v1\/(folders|files)(?:\/([^/]+))?\/?$/.exec(pathname);
      if (!match && !fileAction && !drafts) return undefined;
      try {
        if (drafts) {
          const [, draft] = drafts;
          if (draft === undefined && method === "GET") return { status: 200, body: listDrafts() };
          if (draft !== undefined && method === "POST") return { status: 201, body: restoreDraft(draft) };
          throw failure(405, "Method not allowed");
        }
        if (fileAction) {
          const [, segment, action] = fileAction;
          const id = routeId(segment, documentId);
          if (action === "path" && method === "GET") return { status: 200, body: indexedPath(file(id)) };
          if (action === "open" && method === "POST") return { status: 200, body: openFile(id) };
          if (action === "duplicate" && method === "POST") return { status: 201, body: duplicateFile(id) };
          throw failure(405, "Method not allowed");
        }
        const [, resource, segment] = match;
        if (resource === "files" && (segment === "open-disk" || segment === "import-dropped")) {
          if (method !== "POST") throw failure(405, "Method not allowed");
          if (segment === "open-disk" && body === undefined) {
            if (!pickSource) throw failure(501, "Native picker is unavailable");
            const selected = await pickSource();
            return { status: 200, body: selected === null ? null : await importFile(selected, defaultId, true, true) };
          }
          body = requestBody(body);
          if (segment === "open-disk" && body.path === null && body.id === undefined) return { status: 200, body: null };
          if (segment === "open-disk" && body.path === undefined) {
            return { status: 200, body: openFile(body.id) };
          }
          return { status: 200, body: await importFile(body.path, defaultId, true, true) };
        }
        const id = segment === undefined ? undefined : routeId(segment, resource === "files" ? documentId : recordId);
        if (method === "GET") {
          if (resource === "folders") return { status: 200, body: id ? folderBody(folder(id)) :
            db.prepare("SELECT * FROM folders ORDER BY (path = ?) DESC, name, id").all(workspace).map(folderBody) };
          if (id) return { status: 200, body: fileBody(file(id)) };
          const filter = searchParams?.get("folderId");
          const order = " ORDER BY last_opened_at DESC, updated_at DESC, id";
          const rows = filter === undefined || filter === null
            ? db.prepare("SELECT * FROM files" + order).all()
            : db.prepare("SELECT * FROM files WHERE folder_id = ?" + order).all(folder(filter).id);
          return { status: 200, body: rows.map(fileBody) };
        }
        if (method === "POST" && !id) {
          body = requestBody(body);
          if (resource === "folders") return { status: 201, body: addFolder(body) };
          const document = body.path === undefined ? makeBlank(body) : await importFile(body.path, body.folderId, false, true);
          return { status: 201, body: document };
        }
        if (method === "PATCH" || method === "DELETE") {
          if (method === "PATCH" || !id) body = requestBody(body);
          const key = id ?? (resource === "files" ? documentId(body.id) : recordId(body.id));
          if (resource === "folders") {
            return transaction(() => {
              const project = folder(key);
              if (project.path === workspace) throw failure(409, "The default folder is fixed");
              if (method === "PATCH") {
                db.prepare("UPDATE folders SET name = ? WHERE id = ?").run(safeName(body.name), key);
                return { status: 200, body: folderBody(folder(key)) };
              }
              // Removing a project from the library leaves its directory on disk.
              db.prepare("INSERT OR IGNORE INTO retired_project_paths (path, fs_identity) VALUES (?, ?)")
                .run(project.path, project.fs_identity);
              db.prepare("UPDATE files SET folder_id = ? WHERE folder_id = ?").run(folder(defaultId).id, key);
              db.prepare("DELETE FROM folders WHERE id = ?").run(key);
              return { status: 204, body: undefined };
            });
          }
          if (method === "PATCH") return { status: 200, body: updateFile(key, body) };
          if (!db.prepare("DELETE FROM files WHERE id = ?").run(key).changes) throw failure(404, "Document not found");
          dirty.delete(key);
          return { status: 204, body: undefined };
        }
        throw failure(405, "Method not allowed");
      } catch (error) {
        if (Number.isInteger(error.status)) throw error;
        if (error.code === "EEXIST") throw failure(409, "Destination already exists", error);
        if (error.code === "ENOENT") throw failure(404, "File or folder is unavailable", error);
        if (error.code === "EACCES" || error.code === "EPERM") throw failure(403, "File access denied", error);
        throw failure(500, "Library operation failed", error);
      }
    },
  };
}
