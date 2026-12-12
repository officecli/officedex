import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { diffOffice, inspectOfficeChange, patchOffice } from "./review-ooxml.mjs";
import { publishDocument, readDocument } from "./attachment-edits.mjs";

const extensions = { doc: ".docx", slides: ".pptx", sheet: ".xlsx" };
const reviewableTools = new Set(["word.replaceSelection", "word.replaceExact", "presentation.runScript", "sheet.setData", "workbook.set_status"]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fail = (status, message) => Object.assign(new Error(message), { status });

function inScope(operation, previous, current) {
  if (operation.tool.startsWith("word.")) {
    const find = operation.args.find ?? operation.args.expectedText;
    const index = find && previous.display.indexOf(find);
    return typeof index === "number" && index >= 0 &&
      previous.display.slice(0, index) + operation.args.text + previous.display.slice(index + find.length) === current.display;
  }
  if (operation.tool === "presentation.runScript") {
    return operation.args.operations.some(op => op.op === "replaceShapeText" &&
      op.expectedText === previous.display && op.text === current.display);
  }
  if (operation.tool === "sheet.setData") {
    const { row, column, data } = operation.args;
    const [, letters, digits] = current.location.address.match(/^([A-Z]+)(\d+)$/);
    const actualColumn = [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
    return Array.isArray(data[Number(digits) - 1 - row]) &&
      Object.hasOwn(data[Number(digits) - 1 - row], actualColumn - column);
  }
  return true;
}

export function createDocumentReviews(root, findFile, withCleanSource = (_id, _path, action) => action()) {
  const updating = new Set();
  function read(session, turn) {
    try { return JSON.parse(readFileSync(path.join(root, session, `${turn}.json`), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  function write(session, turn, record) {
    const dir = path.join(root, session);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
      renameSync(tmp, path.join(dir, `${turn}.json`));
    } finally { rmSync(tmp, { force: true }); }
  }
  function source(file) {
    return file && !file.missing && file.path && extensions[file.type] === path.extname(file.path).toLowerCase() &&
      realpathSync(file.path) === file.path ? file.path : undefined;
  }
  function view(record, hash) {
    return {
      fileId: record.fileId, version: hash ?? null,
      items: record.items.map(({ id, location, before, after, status, comments, beforeVersion, afterVersion }) => ({
        id, location, before: before.text, after: after.text, status, comments, beforeVersion, afterVersion,
      })),
    };
  }
  function resolved(record, hash) {
    if (!record.pending) return record;
    const { id, decision, afterHash } = record.pending;
    return { ...record, pending: undefined, items: hash === afterHash ?
      record.items.map(item => item.id === id ? { ...item, ...decision } : item) : record.items };
  }

  return {
    has(session, turn) { return Boolean(read(session, turn)?.items.length); },
    async capture(file, session, turn, operation) {
      if (!reviewableTools.has(operation.tool)) return;
      let original;
      let filename;
      try {
        filename = source(file);
        if (!filename) return;
        original = await withCleanSource(file.id, filename, () => readDocument(filename));
      } catch { return; }
      return () => {
        try {
          const saved = readDocument(filename);
          if (saved.hash === original.hash) return;
          const changes = diffOffice(original.bytes, saved.bytes, extensions[file.type], (a, b) => inScope(operation, a, b));
          if (!changes.length) return;
          const record = read(session, turn) ?? { fileId: file.id, folderId: file.folderId, path: filename, items: [] };
          if (record.fileId !== file.id || record.path !== filename || record.items.length + changes.length > 200) return;
          for (const change of changes) {
            const existing = record.items.findLast(item => item.key === change.key);
            if (existing && JSON.stringify(existing.after.value) === JSON.stringify(change.before.value)) {
              existing.after = change.after;
              existing.afterVersion = saved.hash;
              existing.location = change.location;
              existing.rowAnchors = change.rowAnchors;
            } else {
              record.items.push({ ...change, id: randomUUID(), status: "pending", comments: [],
                beforeVersion: original.hash, afterVersion: saved.hash });
            }
          }
          record.items = record.items.filter(item => item.before.text !== item.after.text);
          write(session, turn, record);
        } catch {
          // A saved edit can still be opened when its format cannot be reviewed.
        }
      };
    },
    async get(session, turn) {
      const record = read(session, turn);
      if (!record?.items.length) return null;
      let hash;
      try {
        const filename = source(await findFile(record.fileId));
        if (filename === record.path) hash = readDocument(filename).hash;
      } catch { /* Historical text is still available when the file is missing. */ }
      return view(resolved(record, hash), hash);
    },
    async decide(session, turn, id, body, stillIdle) {
      const key = `${session}/${turn}`;
      if (updating.has(key)) throw fail(409, "Another decision is being saved.");
      updating.add(key);
      try {
        const record = read(session, turn);
        if (!record?.items.some(item => item.id === id)) throw fail(404, "Unknown document change.");
        const action = body?.action;
        if (action === "comment") {
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text || text.length > 2000) throw fail(400, "Invalid review comment.");
          const item = record.items.find(item => item.id === id);
          item.comments.push({ id: randomUUID(), text, at: Date.now() });
          write(session, turn, record);
          return await this.get(session, turn);
        }
        if (!["accept", "reject", "undo", "keep-current", "apply-proposal"].includes(action)) throw fail(400, "Invalid review action.");
        const file = await findFile(record.fileId);
        const filename = source(file);
        if (!filename || filename !== record.path || file.folderId !== record.folderId) throw fail(409, "The reviewed file has moved or is unavailable.");
        return await withCleanSource(file.id, filename, () => {
          if (!stillIdle()) throw fail(409, "Wait for the current turn to finish.");
          const current = readDocument(filename);
          const next = resolved(record, current.hash);
          const item = next.items.find(item => item.id === id);
          const extension = extensions[file.type];
          if (action === "keep-current") {
            if (current.hash !== body.version || item.status === "kept") throw fail(409, "The document changed. Refresh and try again.");
            item.status = "kept";
            write(session, turn, next);
            return { ...view(next, current.hash), fileChanged: false };
          }
          const from = item.status === "rejected" ? item.before : item.after;
          const inspectConflict = () => {
            try { return inspectOfficeChange(current.bytes, extension, item); }
            catch { return undefined; }
          };
          const observation = snapshot => digest(JSON.stringify([current.hash, item.id, item.status, snapshot.location, snapshot.value]));
          function conflict() {
            const observed = inspectConflict();
            return { ...view(next, current.hash), conflict: {
              itemId: id,
              ...(observed && { text: observed.text, location: observed.location }),
              ...(observed && item.status === "pending" && { observation: observation(observed) }),
            }, fileChanged: false };
          }
          let expected = from;
          let wanted;
          let decision;
          if (action === "apply-proposal") {
            if (item.status !== "pending") throw fail(409, "The review decision has changed.");
            const observed = inspectConflict();
            if (!observed || body.version !== current.hash || body.observation !== observation(observed)) return conflict();
            expected = observed;
            wanted = item.after;
            decision = { status: "accepted", restoreOnUndo: observed };
          } else if (action === "undo" && ["accepted", "rejected"].includes(item.status)) {
            wanted = item.restoreOnUndo ?? item.after;
            decision = { status: "pending", restoreOnUndo: null };
          } else if (["accept", "reject"].includes(action) && item.status === "pending") {
            wanted = action === "reject" ? item.before : item.after;
            decision = { status: action === "reject" ? "rejected" : "accepted" };
          } else {
            throw fail(409, "The review decision has changed.");
          }
          let bytes;
          try { bytes = patchOffice(current.bytes, extension, item, expected, wanted); }
          catch { /* Unsupported or changed targets resolve explicitly. */ }
          if (!bytes) return conflict();
          if (bytes !== current.bytes) {
            const afterHash = digest(bytes);
            write(session, turn, { ...next, pending: { id, decision, afterHash } });
            publishDocument(filename, { bytes }, current.hash);
            Object.assign(item, decision);
            write(session, turn, next);
            return { ...view(next, afterHash), fileChanged: true };
          }
          Object.assign(item, decision);
          write(session, turn, next);
          return { ...view(next, current.hash), fileChanged: false };
        });
      } finally { updating.delete(key); }
    },
  };
}
