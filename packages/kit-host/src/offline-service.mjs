import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { KitClient } from "./client.mjs";
import { backupOriginal, listDrafts, publishFile, restoreDraft, retainDraft } from "./recovery.mjs";

const formats = new Set([".docx", ".xlsx", ".pptx"]);

async function fileIdentity(file) {
  const stat = await lstat(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.size}`;
}

export class OfflineService {
  #sessions = new Map();
  #documents = new Map();
  #queue = Promise.resolve();
  #client;
  #launch;
  #userData;
  #closing;

  constructor({ binary, userData, launch = KitClient.launch }) {
    if (!isAbsolute(userData)) throw new Error("Expected an absolute user data directory");
    this.#userData = userData;
    this.#launch = () => launch(binary, join(userData, "kit"));
  }

  #enqueue(task) {
    if (this.#closing) return Promise.reject(new Error("Office service is closing"));
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #connect() {
    if (this.#client?.failed) {
      await this.#client.close();
      this.#client = undefined;
    }
    this.#client ??= this.#launch();
    await this.#client.ready;
    return this.#client;
  }

  async #bind(client, doc) {
    if (doc.client !== client) {
      // Reopen on the same Kit work root to recover its persisted changes.
      const opened = await client.request("open", { path: doc.file });
      doc.documentId = opened.documentId;
      doc.client = client;
      doc.diskChanged ||= Boolean(opened.diskChanged);
      return opened;
    }
    return client.request("content", { documentId: doc.documentId });
  }

  open(file) {
    return this.#enqueue(async () => {
      if (!isAbsolute(file)) throw new Error("Expected an absolute document path");
      const canonical = await realpath(file);
      if (!formats.has(extname(canonical).toLowerCase())) throw new Error("Unsupported editable document");
      const client = await this.#connect();
      const doc = this.#documents.get(canonical) ?? { file: canonical, identity: await fileIdentity(canonical), views: 0 };
      const opened = await this.#bind(client, doc);
      const sessionId = randomUUID();
      this.#documents.set(canonical, doc);
      this.#sessions.set(sessionId, doc);
      doc.views++;
      return { ...opened, sessionId, diskChanged: doc.diskChanged, blocked: Boolean(doc.blocked) };
    });
  }

  #run(sessionId, operation, mutate = false) {
    return this.#enqueue(async () => {
      const doc = this.#sessions.get(sessionId);
      if (!doc) throw new Error("Unknown document session");
      if (mutate && doc.blocked) throw new Error("Reopen the document to reconcile the failed edit");
      const client = await this.#connect();
      if (client !== doc.client) await this.#bind(client, doc);
      try { return await operation(client, doc, { documentId: doc.documentId }); }
      catch (error) {
        if (mutate && error.unknown) doc.blocked = true;
        throw error;
      }
    });
  }

  content(id) {
    return this.#run(id, (client, doc, fields) => client.request("content", fields)
      .then(reply => ({ ...reply, diskChanged: doc.diskChanged, blocked: Boolean(doc.blocked) })));
  }

  change(id, body) {
    return this.#run(id, async (client, doc, fields) => {
      if (typeof body !== "string") throw new Error("Expected a changeset string");
      try { return await client.request("change", { ...fields, body }); }
      catch (error) { doc.blocked = true; throw error; }
    }, true);
  }

  store(id, { extension, kind }, bytes) {
    return this.#run(id, (client, _doc, fields) => client.store({ ...fields, extension, kind }, bytes), true);
  }

  media(id, { reference, purpose = "display", range }) {
    return this.#run(id, async (client, _doc, fields) => {
      const request = { ...fields, reference, purpose };
      if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) request.range = range;
      try {
        const reply = await client.request("open-media-read", request);
        const headers = { "Content-Type": reply.contentType, "Accept-Ranges": "bytes" };
        if (reply.offset != null) {
          headers["Content-Range"] = `bytes ${reply.offset}-${reply.offset + reply.length - 1}/${reply.totalLength}`;
        }
        return new Response(reply.bytes, { status: reply.offset != null ? 206 : 200, headers });
      } catch (error) {
        if (error.code === "media-range-unsatisfiable") return new Response(null, { status: 416 });
        throw error;
      }
    });
  }

  font(resourceId) {
    return this.#enqueue(async () => {
      const client = await this.#connect();
      const reply = await client.request("font-read", { resourceId });
      return new Response(reply.bytes, { headers: { "Content-Type": reply.contentType } });
    });
  }

  async #preserveConflict(client, doc, fields, conflict) {
    doc.diskChanged = true;
    try {
      conflict.draft = await retainDraft(this.#userData, doc.file, target => client.request("export", { ...fields, target }));
    } catch (cause) {
      conflict.cause = cause;
      if (cause.unknown) doc.blocked = true;
      throw conflict;
    }
  }

  save(id, requestedFile) {
    return this.#run(id, async (client, doc, fields) => {
      const target = requestedFile ?? doc.file;
      const renamed = target !== doc.file;
      if (renamed && (dirname(target) !== dirname(doc.file) || extname(target).toLowerCase() !== extname(doc.file).toLowerCase() ||
          await realpath(target) !== target || await fileIdentity(target) !== doc.identity || this.#documents.has(target))) {
        throw new Error("The renamed document changed on disk.");
      }
      const backup = await backupOriginal(this.#userData, target);
      try {
        const reply = await client.request("save", renamed ? { ...fields, target, overwrite: true } : fields);
        if (renamed) {
          this.#documents.delete(doc.file);
          doc.file = target;
          this.#documents.set(target, doc);
        }
        doc.identity = await fileIdentity(target);
        doc.diskChanged = false;
        return { ...reply, backup };
      } catch (error) {
        if (error.code === "file-changed") {
          await this.#preserveConflict(client, doc, fields, error);
        }
        throw error;
      }
    }, true);
  }

  importDisk(id, { useDisk = false } = {}) {
    return this.#run(id, async (client, doc, fields) => {
      const { unsaved } = await client.request("content", fields);
      if (unsaved) {
        const conflict = Object.assign(new Error("Unsaved edits conflict with disk"), { code: "file-changed" });
        await this.#preserveConflict(client, doc, fields, conflict);
        if (useDisk !== true) throw conflict;
      }
      const reply = await client.request("import", fields);
      doc.diskChanged = false;
      return reply;
    }, true);
  }

  listDrafts() { return listDrafts(this.#userData); }
  restoreDraft(id) { return restoreDraft(this.#userData, id); }

  exportCopy(id, target) {
    return this.#run(id, async (client, doc, fields) => {
      if (!isAbsolute(target) || extname(target).toLowerCase() !== extname(doc.file).toLowerCase()) {
        throw new Error("Choose a copy with the original file extension");
      }
      const destination = join(await realpath(dirname(target)), basename(target));
      if (this.#documents.has(destination)) throw new Error("Cannot overwrite an open document");
      await publishFile(destination, staged => client.request("export", { ...fields, target: staged }));
      return { filePath: destination };
    });
  }

  discard(id) {
    return this.#run(id, async (client, doc, fields) => {
      if (doc.views !== 1) throw new Error("Another editor is using this document");
      await client.request("discard", fields);
      this.#sessions.delete(id);
      this.#documents.delete(doc.file);
    });
  }

  closeSession(id) {
    return this.#enqueue(async () => {
      const doc = this.#sessions.get(id);
      if (!doc) return;
      this.#sessions.delete(id);
      if (--doc.views === 0) {
        this.#documents.delete(doc.file);
        if (doc.client && !doc.client.failed && (await doc.client.ready).capabilities?.includes("documentClose")) {
          await doc.client.request("close", { documentId: doc.documentId });
        }
      }
    });
  }

  close() {
    this.#closing ??= this.#queue.then(async () => {
      this.#sessions.clear();
      this.#documents.clear();
      await this.#client?.close();
    });
    return this.#closing;
  }
}
