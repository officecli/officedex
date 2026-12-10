import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { KitClient } from "./client.mjs";
import { backupOriginal, listDrafts, publishFile, restoreDraft, retainDraft } from "./recovery.mjs";

const formats = new Set([".docx", ".xlsx", ".pptx"]);

function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException("Document open was cancelled", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("Document open was cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function fileIdentity(file, statFile = lstat) {
  const stat = await statFile(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.size}`;
}

export class OfflineService {
  #sessions = new Map();
  #documents = new Map();
  #closingSessions = new Map();
  #activeSessionOp;
  #queue = Promise.resolve();
  #client;
  #launch;
  #resolvePath;
  #statFile;
  #userData;
  #exclusive;
  #closing;

  constructor({ binary, userData, launch = KitClient.launch, resolvePath = realpath, statFile = lstat, exclusive = false }) {
    if (!isAbsolute(userData)) throw new Error("Expected an absolute user data directory");
    this.#userData = userData;
    this.#exclusive = Boolean(exclusive);
    this.#launch = () => launch(binary, join(userData, "kit"));
    this.#resolvePath = resolvePath;
    this.#statFile = statFile;
  }

  #enqueue(task) {
    if (this.#closing) return Promise.reject(new Error("Office service is closing"));
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #connect({ shouldAbort } = {}) {
    if (this.#client?.failed) {
      await this.#client.close();
      this.#client = undefined;
    }
    if (shouldAbort?.()) {
      const err = new Error("LIVE_STAGE_TIMEOUT: Document operation timed out while closing session");
      err.code = "LIVE_STAGE_TIMEOUT";
      throw err;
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

  async open(file, { signal, deadlineAt, cancelGraceMs = 2_000 } = {}) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
    }
    if (this.#closing) {
      throw new Error("Office service is closing");
    }
    if (!isAbsolute(file)) throw new Error("Expected an absolute document path");
    // Perform read-only filesystem checks (`realpath`, `fileIdentity`) OUTSIDE the shared `#queue`
    // and abortably so a slow or wedged filesystem check can be cancelled immediately without
    // stalling subsequent `font()` / `open()` operations or closing a healthy shared `KitClient`.
    const canonical = await raceAbort(this.#resolvePath(file), signal);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
    }
    if (!formats.has(extname(canonical).toLowerCase())) throw new Error("Unsupported editable document");
    // Always compute fileIdentity outside `#queue` (even if the path is currently open) so a queued
    // `closeSession()` racing with a same-path reopen can NEVER force `lstat` back inside `#queue`.
    const preIdentity = await raceAbort(fileIdentity(canonical, this.#statFile), signal);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
    }

    return this.#enqueue(async () => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
      }
      if (this.#exclusive && this.#sessions.size > 0) {
        throw new Error("Exclusive OfflineService already has an active session");
      }
      const existing = this.#documents.get(canonical);
      const doc = existing ?? { file: canonical, identity: preIdentity, views: 0 };
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
      }
      // Recycle the shared KitClient immediately on timeout aborts (`LIVE_STAGE_TIMEOUT` / `TimeoutError`).
      // On normal user cancels (`LIVE_STAGE_CANCELLED` / `AbortError`), keep a healthy shared KitClient
      // alive for open normal documents, but arm a bounded in-flight grace deadline (`min(cancelGraceMs,
      // remainingOriginalDeadline)`) so a genuinely wedged `#connect`/`#bind`/`close` STILL recycles Kit
      // and never blocks the final PPTX or other documents for Kit's 60s RPC timeout.
      let occupyingKit = false;
      let recycleTimer;
      const recycleStuckClient = () => {
        if (!occupyingKit) return;
        const stuck = this.#client;
        if (stuck && !stuck.failed) void stuck.close().catch(() => {});
      };
      const abortActiveClient = () => {
        if (!occupyingKit) return;
        const reason = signal?.reason;
        const isTimeout = reason?.code === "LIVE_STAGE_TIMEOUT" || reason?.name === "TimeoutError";
        if (isTimeout) {
          recycleStuckClient();
          return;
        }
        if (recycleTimer !== undefined) return;
        const boundedGrace = Number.isFinite(cancelGraceMs) && cancelGraceMs >= 0 ? cancelGraceMs : 2_000;
        const remaining = Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : boundedGrace;
        const graceMs = Math.min(boundedGrace, remaining);
        if (graceMs <= 0) {
          recycleStuckClient();
          return;
        }
        recycleTimer = setTimeout(recycleStuckClient, graceMs);
      };
      signal?.addEventListener("abort", abortActiveClient, { once: true });
      try {
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
        }
        occupyingKit = true;
        const client = await this.#connect({ shouldAbort: () => Boolean(signal?.aborted) });
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
        }
        const opened = await this.#bind(client, doc);
        if (signal?.aborted) {
          if (!existing && doc.views === 0 && doc.documentId) {
            await client.request("close", { documentId: doc.documentId }).catch(() => {});
          }
          throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
        }
        occupyingKit = false;
        const sessionId = randomUUID();
        this.#documents.set(canonical, doc);
        this.#sessions.set(sessionId, doc);
        doc.views++;
        return { ...opened, sessionId, diskChanged: doc.diskChanged, blocked: Boolean(doc.blocked) };
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("Document open was cancelled", "AbortError");
        }
        throw error;
      } finally {
        occupyingKit = false;
        clearTimeout(recycleTimer);
        signal?.removeEventListener("abort", abortActiveClient);
      }
    });
  }

  #run(sessionId, operation, mutate = false, { bindDocument = true } = {}) {
    return this.#enqueue(async () => {
      if (this.#closingSessions.has(sessionId)) {
        throw new Error("Document session is closing");
      }
      const doc = this.#sessions.get(sessionId);
      if (!doc) throw new Error("Unknown document session");
      if (mutate && doc.blocked) throw new Error("Reopen the document to reconcile the failed edit");
      let opTimer;
      let timedOut = false;
      let boundClient;
      const activeOp = {
        sessionId,
        armTimeout: (ms, onTimeout) => {
          if (opTimer !== undefined || !Number.isFinite(ms) || ms <= 0) return;
          opTimer = setTimeout(() => {
            timedOut = true;
            onTimeout?.();
            // Bounded timeouts are exclusively permitted on single-session `exclusive: true`
            // services (dedicated KitClient), so force-recycling here releases the real RPC queue
            // without ever disturbing normal documents on the shared OfflineService.
            if (this.#exclusive) {
              const target = boundClient ?? this.#client ?? doc.client;
              if (target && !target.failed) void target.close().catch(() => {});
            }
          }, ms);
        },
      };
      this.#activeSessionOp = activeOp;
      const pendingClose = this.#closingSessions.get(sessionId);
      if (pendingClose) {
        const remaining = Number.isFinite(pendingClose.deadlineAt)
          ? Math.max(1, pendingClose.deadlineAt - Date.now())
          : pendingClose.timeoutMs;
        activeOp.armTimeout(remaining, pendingClose.onTimeout);
      }
      try {
        const client = await this.#connect({
          shouldAbort: () => timedOut || this.#closingSessions.has(sessionId),
        });
        boundClient = client;
        if (timedOut) {
          const err = new Error("LIVE_STAGE_TIMEOUT: Document operation timed out while closing session");
          err.code = "LIVE_STAGE_TIMEOUT";
          throw err;
        }
        if (this.#closingSessions.has(sessionId)) {
          throw new Error("Document session is closing");
        }
        if (bindDocument && client !== doc.client) await this.#bind(client, doc);
        if (timedOut) {
          const err = new Error("LIVE_STAGE_TIMEOUT: Document operation timed out while closing session");
          err.code = "LIVE_STAGE_TIMEOUT";
          throw err;
        }
        if (this.#closingSessions.has(sessionId)) {
          throw new Error("Document session is closing");
        }
        return await operation(client, doc, { documentId: doc.documentId });
      } catch (error) {
        if (mutate && error.unknown) doc.blocked = true;
        if (timedOut) {
          const err = new Error("LIVE_STAGE_TIMEOUT: Document operation timed out while closing session");
          err.code = "LIVE_STAGE_TIMEOUT";
          throw err;
        }
        throw error;
      } finally {
        clearTimeout(opTimer);
        if (this.#activeSessionOp === activeOp) this.#activeSessionOp = undefined;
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

  fontCatalog({ sessionId } = {}) {
    if (sessionId) {
      return this.#run(sessionId, client => client.request("font-catalog"), false, { bindDocument: false });
    }
    return this.#enqueue(async () => {
      const client = await this.#connect();
      return client.request("font-catalog");
    });
  }

  font(resourceId, { sessionId } = {}) {
    if (sessionId) {
      return this.#run(sessionId, async client => {
        const reply = await client.request("font-read", { resourceId });
        return new Response(reply.bytes, { headers: { "Content-Type": reply.contentType } });
      }, false, { bindDocument: false });
    }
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

  closeSession(id, { timeoutMs } = {}) {
    const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined;
    if (boundedTimeout !== undefined && !this.#exclusive) {
      return Promise.reject(new Error("Bounded closeSession timeout requires an exclusive OfflineService"));
    }
    const deadlineAt = boundedTimeout !== undefined ? Date.now() + boundedTimeout : undefined;
    let preCloseTimedOut = false;
    let queueTimedOut = false;
    const onPreCloseTimeout = () => {
      preCloseTimedOut = true;
    };
    if (boundedTimeout !== undefined) {
      this.#closingSessions.set(id, { timeoutMs: boundedTimeout, deadlineAt, onTimeout: onPreCloseTimeout });
      if (this.#activeSessionOp?.sessionId === id) {
        this.#activeSessionOp.armTimeout(boundedTimeout, onPreCloseTimeout);
      }
    }
    const queuedClose = this.#enqueue(async () => {
      try {
        const doc = this.#sessions.get(id);
        if (!doc) {
          if (preCloseTimedOut && !queueTimedOut) {
            const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
            err.code = "LIVE_STAGE_TIMEOUT";
            throw err;
          }
          return;
        }
        this.#sessions.delete(id);
        if (--doc.views === 0) {
          this.#documents.delete(doc.file);
          const client = doc.client;
          if (client && !client.failed) {
            const runClose = async () => {
              if ((await client.ready).capabilities?.includes("documentClose")) {
                await client.request("close", { documentId: doc.documentId });
              }
            };
            if (queueTimedOut) {
              if (this.#exclusive && !client.failed) void client.close().catch(() => {});
              return;
            }
            if (boundedTimeout !== undefined) {
              const remainingMs = Math.max(0, deadlineAt - Date.now());
              if (remainingMs === 0) {
                if (this.#exclusive && !client.failed) void client.close().catch(() => {});
                const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
                err.code = "LIVE_STAGE_TIMEOUT";
                throw err;
              }
              let closeTimer;
              let timedOut = false;
              const timeoutPromise = new Promise((_, reject) => {
                closeTimer = setTimeout(() => {
                  timedOut = true;
                  if (this.#exclusive && !client.failed) void client.close().catch(() => {});
                  const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
                  err.code = "LIVE_STAGE_TIMEOUT";
                  reject(err);
                }, remainingMs);
              });
              try {
                const closePromise = runClose();
                closePromise.catch(() => {});
                await Promise.race([closePromise, timeoutPromise]);
              } catch (error) {
                if (timedOut) {
                  const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
                  err.code = "LIVE_STAGE_TIMEOUT";
                  throw err;
                }
                throw error;
              } finally {
                clearTimeout(closeTimer);
              }
            } else {
              await runClose();
            }
          }
        }
        if (preCloseTimedOut && !queueTimedOut) {
          const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
          err.code = "LIVE_STAGE_TIMEOUT";
          throw err;
        }
      } finally {
        this.#closingSessions.delete(id);
      }
    });

    if (boundedTimeout === undefined) return queuedClose;

    let deadlineTimer;
    const deadlinePromise = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => {
        queueTimedOut = true;
        if (this.#exclusive && this.#client && !this.#client.failed) {
          void this.#client.close().catch(() => {});
        }
        queuedClose.catch(() => {});
        const err = new Error("LIVE_STAGE_TIMEOUT: Closing document session timed out");
        err.code = "LIVE_STAGE_TIMEOUT";
        reject(err);
      }, boundedTimeout);
    });
    return Promise.race([queuedClose, deadlinePromise]).finally(() => {
      clearTimeout(deadlineTimer);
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
