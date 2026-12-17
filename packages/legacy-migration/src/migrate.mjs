import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const tables = ["workspaces", "documents", "recent_files", "conversations", "tasks", "task_events",
  "task_answers", "artifacts", "task_credit_records"];
const filename = "officedex.sqlite";
const inputs = [filename, `${filename}-wal`, `${filename}-journal`, "settings.json"];
const markerName = ".migration-v1-done.json";

async function entry(path) {
  return lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function digest(path) {
  const stat = await entry(path);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Invalid legacy migration input");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally { await file.close(); }
}

async function fingerprint(root) {
  return Object.fromEntries(await Promise.all(inputs.map(async name => [name, await digest(join(root, name))])));
}

async function completed(marker) {
  const stat = await entry(marker);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid legacy migration marker");
  const value = JSON.parse(await readFile(marker, "utf8"));
  if (value.version !== 1 || !value.statistics || !value.source) throw new Error("Invalid legacy migration marker");
  return value;
}

// A private SQLite snapshot keeps WAL reads and rollback recovery away from 1.x files.
function readTables(snapshot) {
  const db = new DatabaseSync(join(snapshot, filename), { readOnly: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    for (const name of tables) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) {
        throw new Error(`Missing legacy migration table: ${name}`);
      }
    }
    return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()]));
  } finally { db.close(); }
}

export async function migrateLegacy(root, { importLibrary, importArchives, importSettings }) {
  const v2 = join(root, "v2");
  const directoryEntry = await entry(v2);
  if (directoryEntry && !directoryEntry.isDirectory()) throw new Error("Invalid migration directory");
  const marker = join(v2, markerName);
  const done = await completed(marker);
  if (done) return done;
  if (!await entry(join(root, filename)) && !await entry(join(root, "settings.json"))) return;
  await mkdir(v2, { recursive: true, mode: 0o700 });
  if (!(await lstat(v2)).isDirectory()) throw new Error("Invalid migration directory");
  const lockFile = join(v2, ".migration-v1-lock.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = await entry(lockFile + suffix);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid migration lock");
  }
  // SQLite releases this writer lock if the Host dies, including during an awaited import.
  const lock = new DatabaseSync(lockFile);
  const work = join(v2, ".migration-v1-work");
  try {
    lock.exec("BEGIN IMMEDIATE");
    const previous = await completed(marker);
    if (previous) return previous;
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { mode: 0o700 });
    const snapshot = await mkdtemp(join(work, "snapshot-"));
    const source = await fingerprint(root);
    for (const name of inputs.filter(name => name !== "settings.json" && source[name])) {
      await copyFile(join(root, name), join(snapshot, name), constants.COPYFILE_EXCL);
      if (await digest(join(snapshot, name)) !== source[name]) throw new Error("Legacy data changed during snapshot");
    }
    let settings;
    if (source["settings.json"]) {
      const bytes = await readFile(join(root, "settings.json"));
      if (createHash("sha256").update(bytes).digest("hex") !== source["settings.json"]) throw new Error("Legacy settings changed");
      settings = JSON.parse(bytes);
    }
    const rows = source[filename] ? readTables(snapshot) : Object.fromEntries(tables.map(name => [name, []]));
    await importLibrary(rows);
    await importArchives(root, rows);
    if (settings) await importSettings(settings);
    if (JSON.stringify(await fingerprint(root)) !== JSON.stringify(source)) throw new Error("Legacy data changed during migration");
    const statistics = Object.fromEntries(tables.map(name => [name, rows[name].length]));
    const result = { version: 1, sourceSha256: source[filename], source, statistics };
    const temporary = join(work, markerName);
    await writeFile(temporary, JSON.stringify(result), { mode: 0o600, flush: true });
    await rename(temporary, marker);
    // Windows rejects fsync on a directory handle. The marker itself was flushed before rename.
    if (process.platform !== "win32") {
      const directory = await open(v2, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
    return result;
  } finally {
    try { if (lock.isTransaction) await rm(work, { recursive: true, force: true }); }
    finally { lock.close(); }
  }
}
