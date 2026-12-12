import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

function recoveryName(file) {
  return `${createHash("sha256").update(file).digest("hex").slice(0, 16)}-${basename(file)}`;
}

export async function publishFile(destination, produce, exclusive = false) {
  const directory = dirname(destination);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, ".pending-"));
  try {
    const file = join(staging, basename(destination));
    await produce(file);
    await chmod(file, 0o600);
    const handle = await open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    if (exclusive) await link(file, destination);
    else await rename(file, destination);
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function backupOriginal(userData, canonicalPath) {
  const dest = join(userData, "document-backups", `${randomUUID()}-${recoveryName(canonicalPath)}`);
  return publishFile(dest, temp => copyFile(canonicalPath, temp, constants.COPYFILE_EXCL));
}

export function retainDraft(userData, canonicalPath, exportTo) {
  return publishFile(join(userData, "document-recovery", recoveryName(canonicalPath)), exportTo);
}

export async function listDrafts(userData) {
  const directory = join(userData, "document-recovery");
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const drafts = [];
  for (const entry of entries) {
    if (entry.isFile() && /^[a-f0-9]{16}-.+$/s.test(entry.name)) {
      let current;
      try { current = await lstat(join(directory, entry.name)); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      if (current.isFile()) drafts.push({ id: entry.name, name: entry.name.slice(17), updatedAt: current.mtime.toISOString() });
    }
  }
  return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function restoreDraft(userData, id) {
  const draft = (await listDrafts(userData)).find(item => item.id === id);
  if (!draft) throw new Error("Recovery draft not found");
  const ext = extname(draft.name);
  const name = `${basename(draft.name, ext)}-recovered-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
  return publishFile(join(userData, "workspace", name),
    temp => copyFile(join(userData, "document-recovery", id), temp, constants.COPYFILE_EXCL), true);
}
