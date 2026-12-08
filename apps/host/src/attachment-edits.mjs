import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isAttachmentEditId } from "../../../packages/contracts/src/editor-bridge.ts";

const maxDocumentBytes = 64 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const conflict = () => Object.assign(new Error("The original document changed. Open it and review the current version."), { status: 409 });

export function readDocument(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxDocumentBytes) throw new Error("Attachment is too large for reversible editing.");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (length === 0) break;
      offset += length;
    }
    const next = fstatSync(fd);
    if (offset !== stat.size || next.size !== stat.size || next.mtimeMs !== stat.mtimeMs || next.ctimeMs !== stat.ctimeMs) {
      throw conflict();
    }
    const document = bytes.subarray(0, offset);
    return { bytes: document, mode: stat.mode & 0o777, hash: digest(document) };
  } finally {
    closeSync(fd);
  }
}

export function publishDocument(file, next, expectedHash) {
  const current = readDocument(file);
  if (current.hash !== expectedHash) throw conflict();
  const dir = mkdtempSync(path.join(path.dirname(file), ".officedex-edit-"));
  try {
    const staged = path.join(dir, "document.docx");
    writeFileSync(staged, next.bytes, { flag: "wx", mode: current.mode, flush: true });
    if (readDocument(file).hash !== expectedHash) throw conflict();
    renameSync(staged, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createAttachmentEdits(root, findFile, withCleanSource = (_fileId, _file, action) => action()) {
  function metadata(id) {
    if (!isAttachmentEditId(id)) return;
    const file = path.join(root, id, "review.json");
    try { return JSON.parse(readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  async function source(fileId, folderId, expectedPath) {
    const file = await findFile?.(fileId);
    if (!file || file.type !== "doc" || file.missing || file.folderId !== folderId ||
        typeof file.path !== "string" || path.extname(file.path).toLowerCase() !== ".docx" ||
        realpathSync(file.path) !== file.path ||
        (expectedPath !== undefined && file.path !== expectedPath)) throw conflict();
    return file.path;
  }

  return {
    metadata,
    async prepare({ file, sessionId, turnId, args }) {
      const originalPath = await source(file.id, file.folderId, file.path);
      const original = await withCleanSource(file.id, originalPath, () => readDocument(originalPath));
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (!lstatSync(root).isDirectory()) throw new Error("Attachment edit storage is unavailable.");
      const id = randomUUID();
      const dir = path.join(root, id);
      mkdirSync(dir, { mode: 0o700 });
      const before = path.join(dir, "before.docx");
      const working = path.join(dir, "working.docx");
      let committed = false;
      const dispose = () => { if (!committed) rmSync(dir, { recursive: true, force: true }); };
      try {
        for (const target of [before, working]) writeFileSync(target, original.bytes, { flag: "wx", mode: 0o600 });
        return {
          id, dispose,
          async commit(signal) {
            const destination = await source(file.id, file.folderId, originalPath);
            signal.throwIfAborted();
            const after = readDocument(working);
            if (original.hash === after.hash) throw new Error("The editor did not save the reviewed change.");
            const record = { sessionId, turnId, fileId: file.id, folderId: file.folderId, originalPath,
              before: original.hash, after: after.hash, find: args.find, text: args.text };
            await withCleanSource(file.id, destination, () => {
              signal.throwIfAborted();
              writeFileSync(path.join(dir, "review.json"), JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
              publishDocument(destination, after, original.hash);
              committed = true;
            });
          },
        };
      } catch (error) {
        dispose();
        throw error;
      }
    },
    async toggle(id, record, applied, complete) {
      const destination = await source(record.fileId, record.folderId, record.originalPath);
      const expected = applied ? record.before : record.after;
      const wanted = applied ? record.after : record.before;
      const entry = readDocument(path.join(root, id, applied ? "working.docx" : "before.docx"));
      if (entry.hash !== wanted) throw new Error("The reviewed document snapshot is unavailable.");
      await withCleanSource(record.fileId, destination, () => complete(() => {
        // A retried request can reconcile the journal after an interrupted response.
        if (readDocument(destination).hash !== wanted) publishDocument(destination, entry, expected);
      }));
    },
  };
}
