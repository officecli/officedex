import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { maxPresentationPreviewSlides } from "../../packages/contracts/src/preview-image-validator.mjs";

export function parseLiveStageSeedCommand(command) {
  if (command?.method !== "stage.seedPlaceholders") return null;
  const { totalSlides, slides } = command;
  if (!Number.isSafeInteger(totalSlides) || totalSlides < 1 || totalSlides > maxPresentationPreviewSlides ||
      !Array.isArray(slides) || slides.length > totalSlides || typeof command.badgeText !== "string") return null;
  const text = value => typeof value === "string"
    ? Array.from(value.slice(0, 240).replace(/\s+/gu, " ").trim()).slice(0, 120).join("") : "";
  const seen = new Set();
  const pages = [];
  for (const page of slides) {
    if (!Number.isSafeInteger(page?.slide) || page.slide < 1 || page.slide > totalSlides || seen.has(page.slide)) return null;
    seen.add(page.slide);
    pages.push({ slide: page.slide, title: text(page.title),
      bullets: Array.isArray(page.bullets) ? page.bullets.slice(0, 3).map(text).filter(Boolean) : [] });
  }
  const theme = {};
  for (const key of ["background", "accent", "text", "muted", "divider"]) {
    const value = command.theme?.[key];
    if (typeof value === "string" && /^#[\da-f]{6}$/i.test(value)) theme[key] = value;
  }
  return { method: command.method, totalSlides, badgeText: text(command.badgeText), slides: pages, theme };
}

const staleScratchPrefix = /^(?:deck-(?:live-stage|demo)|live-stage-(?:presentation|sheet|document))-/;
const mib = 1024 * 1024;
export const maxLiveStageSessionDrawBytes = Math.max(32, Math.min(256, maxPresentationPreviewSlides * 2)) * mib;
export const maxLiveStageDrawsPerSecond = 30;
export const maxLiveStageSheetCells = 200_000;
export const maxLiveStageDocBytes = 32 * mib;
export const maxLiveStageDocBlocks = 5_000;
export const defaultLiveStageCloseTimeoutMs = 2_000;

function stageError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function quotaError(key, message, untouched = true) {
  return Object.assign(stageError("LIVE_STAGE_QUOTA_EXCEEDED", message), { key, untouched });
}

export function sheetQuota(region) {
  if (region.kind === "reset") return { reset: true };
  if (!("index" in region)) return {};
  const key = `sheet:${region.index}`;
  if (!("rows" in region)) return {};
  return { key, cells: region.rows.map((row, i) => [`${region.kind}:${region.start + i}`, row.length]) };
}

/**
 * Atomic single-slot lifecycle controller for the desktop live presentation
 * stage (`idle -> opening -> open -> closing -> idle`).
 *
 * - Reserves the slot synchronously before the first `await`.
 * - Propagates an `AbortSignal` to `createSession(signal)` so open timeouts and
 *   `cancelOpen(requestId)` immediately release the stage slot and return on time
 *   without waiting on a stalled underlying open.
 * - Tracks every late-open cleanup and active-session close in a unified drain set
 *   so `closeAndDrain()` and `beginShutdown()` never return before cleanup completes,
 *   while late cleanups are isolated by opening token and never mutate a newer session.
 * - Scopes in-flight `runDraw()` occupancy to an operation token so a late
 *   settlement from a closed session can NEVER release a newer session's lock.
 * - Charges the newest version of each slide, sheet region and Word block.
 */
export function createLiveStageController({ now = () => performance.now() } = {}) {
  let state = "idle";
  let sessionId = null;
  let activeRequestId = null;
  let closingRequestId = null;
  let activeDrawToken = null;
  let activeOpen = null;
  let closingPromise = null;
  let shuttingDown = false;
  let generation = 0;
  const usage = new Map();
  const totals = { slide: 0, sheet: 0, block: 0 };
  let docBlocks = 0;
  let rate = maxLiveStageDrawsPerSecond;
  let rateAt = now();
  const pendingCleanups = new Set();
  const cleanupErrors = [];

  function resetSessionCounters() {
    usage.clear();
    totals.slide = totals.sheet = totals.block = 0;
    docBlocks = 0;
    rate = maxLiveStageDrawsPerSecond;
    rateAt = now();
  }

  function reserve({ key, approxBytes = 0, cells, pace }) {
    if (!key) return undefined;
    const suite = key.split(":", 1)[0];
    const prior = usage.get(key);
    const rowCells = cells ? prior?.rowCells ?? new Map() : undefined;
    let size = cells ? prior?.size ?? 0 : approxBytes;
    for (const [row, count] of cells ?? []) size += count - (rowCells.get(row) ?? 0);
    const docBlock = suite === "block" && key !== "block:metadata";
    const limit = suite === "slide" ? maxLiveStageSessionDrawBytes : suite === "sheet" ? maxLiveStageSheetCells : maxLiveStageDocBytes;
    if (!Number.isSafeInteger(size) || size < 0 || totals[suite] - (prior?.size ?? 0) + size > limit ||
        (docBlock && !prior && docBlocks >= maxLiveStageDocBlocks)) {
      throw quotaError(key, "Live stage content quota exceeded");
    }
    const at = now();
    rate = Math.min(maxLiveStageDrawsPerSecond, rate + (at - rateAt) * maxLiveStageDrawsPerSecond / 1000);
    rateAt = at;
    const delay = rate < 1 ? Math.ceil((1 - rate) * 1000 / maxLiveStageDrawsPerSecond) : 0;
    if (delay && !pace) throw quotaError(key, "Live stage update rate exceeded");
    rate -= 1;
    return { key, suite, size, prior, rowCells, cells, docBlock, storedBytes: 0, delay };
  }

  function account(entry) {
    if (!entry) return;
    const { key, suite, size, prior, rowCells, cells, docBlock } = entry;
    totals[suite] += size - (prior?.size ?? 0);
    if (docBlock && !prior) docBlocks++;
    for (const [row, count] of cells ?? []) rowCells.set(row, count);
    usage.set(key, { size, rowCells });
  }

  function trackCleanup(promise, { recordError = true } = {}) {
    const tracked = Promise.resolve(promise).catch(error => {
      if (recordError) cleanupErrors.push(error);
    });
    pendingCleanups.add(tracked);
    tracked.finally(() => pendingCleanups.delete(tracked));
    return tracked;
  }

  function abortActiveOpen(entry, reasonError, { timedOut = false } = {}) {
    if (!entry || entry.canceled) return;
    entry.canceled = true;
    if (timedOut) entry.timedOut = true;
    clearTimeout(entry.timer);
    if (activeOpen === entry) {
      activeOpen = null;
      if (state === "opening") {
        state = "idle";
        sessionId = null;
        activeRequestId = null;
        activeDrawToken = null;
        resetSessionCounters();
      }
    }
    entry.abortController.abort(reasonError);
    entry.rejectEarly?.(reasonError);
  }

  return {
    get state() { return state; },
    get sessionId() { return sessionId; },
    get drawing() { return activeDrawToken !== null && activeDrawToken.sessionId === sessionId; },
    get generation() { return generation; },
    get shuttingDown() { return shuttingDown; },
    get liveUsage() { return { ...totals, docBlocks }; },
    get pendingCleanupCount() { return pendingCleanups.size; },

    async open(createSession, cleanupSession, { requestId, timeoutMs } = {}) {
      if (shuttingDown) {
        throw stageError("LIVE_STAGE_SESSION_CLOSED", "Application is shutting down");
      }
      if (activeOpen || (state !== "idle" && state !== "closing")) {
        throw stageError("LIVE_STAGE_SESSION_CLOSED", "A live presentation stage is already active");
      }

      const abortController = new AbortController();
      let rejectEarly;
      const openCanceled = new Promise((_, reject) => { rejectEarly = reject; });
      openCanceled.catch(() => {});
      const entry = {
        token: Symbol("live-stage-open"),
        requestId: typeof requestId === "string" && requestId ? requestId : undefined,
        abortController,
        canceled: false,
        timedOut: false,
        timer: undefined,
        rejectEarly,
      };
      // Reserve the single open slot synchronously (even while an outgoing session is finishing `closing`)
      // so concurrent opens are rejected atomically and a slow close (>1.5s) hands off cleanly instead of failing.
      activeOpen = entry;

      const deadlineAt = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
      if (deadlineAt !== undefined) {
        entry.timer = setTimeout(() => {
          abortActiveOpen(entry, stageError("LIVE_STAGE_TIMEOUT", "Opening live stage timed out"), { timedOut: true });
        }, timeoutMs);
      }

      if (state === "closing" && closingPromise) {
        try {
          await Promise.race([closingPromise.catch(() => {}), openCanceled]);
        } catch (error) {
          clearTimeout(entry.timer);
          if (activeOpen === entry) activeOpen = null;
          throw error;
        }
        if (entry.canceled || shuttingDown || activeOpen !== entry) {
          clearTimeout(entry.timer);
          if (activeOpen === entry) activeOpen = null;
          throw entry.timedOut
            ? stageError("LIVE_STAGE_TIMEOUT", "Opening live stage timed out")
            : shuttingDown
              ? stageError("LIVE_STAGE_SESSION_CLOSED", "Application is shutting down")
              : stageError("LIVE_STAGE_CANCELLED", "Live presentation stage was closed while opening");
        }
        if (state !== "idle") {
          clearTimeout(entry.timer);
          if (activeOpen === entry) activeOpen = null;
          throw stageError("LIVE_STAGE_SESSION_CLOSED", "A live presentation stage is already active");
        }
      }

      state = "opening";
      generation += 1;
      resetSessionCounters();

      const recordCleanupError = err => {
        if (err !== undefined) cleanupErrors.push(err);
      };
      const creation = Promise.resolve().then(() =>
        createSession(abortController.signal, { recordCleanupError, deadlineAt }),
      );

      // Attach a token-scoped settlement handler that cleans up late openings
      // independently without ever mutating a newer session's slot or state.
      const settledCreation = creation.then(
        async opened => {
          clearTimeout(entry.timer);
          if (entry.canceled || shuttingDown || activeOpen !== entry) {
            await trackCleanup(Promise.resolve().then(() => cleanupSession(opened)), { recordError: true });
            return { aborted: true, reason: entry.timedOut ? "timeout" : "canceled" };
          }
          activeOpen = null;
          sessionId = opened.sessionId;
          activeRequestId = entry.requestId ?? null;
          state = "open";
          return { aborted: false, opened };
        },
        error => {
          clearTimeout(entry.timer);
          if (activeOpen === entry) {
            activeOpen = null;
            state = "idle";
            sessionId = null;
            activeRequestId = null;
            activeDrawToken = null;
            resetSessionCounters();
          }
          throw error;
        },
      );
      // Track abandoned/late creation+cleanup lifecycle so closeAndDrain()/beginShutdown() always wait for it
      // (expected cancellation rejections of createSession are not cleanup failures; cleanupSession errors are recorded above).
      const lifecycleTracker = settledCreation.catch(() => {});
      trackCleanup(lifecycleTracker, { recordError: false });

      const result = await Promise.race([settledCreation, openCanceled]);
      if (result.aborted) {
        throw result.reason === "timeout"
          ? stageError("LIVE_STAGE_TIMEOUT", "Opening live stage timed out")
          : stageError("LIVE_STAGE_CANCELLED", "Live presentation stage was closed while opening");
      }
      return result.opened;
    },

    async cancelOpen(requestId, performClose) {
      if (activeOpen && (requestId === undefined || activeOpen.requestId === requestId)) {
        abortActiveOpen(activeOpen, stageError("LIVE_STAGE_CANCELLED", "Live stage open cancelled"));
        return true;
      }
      // Handle the IPC reply race: the open already completed in Main and occupied the slot,
      // but the renderer switched away before receiving the open reply and cancelled by requestId.
      if (
        state === "open" &&
        sessionId &&
        requestId !== undefined &&
        activeRequestId === requestId &&
        typeof performClose === "function"
      ) {
        await this.close(sessionId, performClose);
        return true;
      }
      if (state === "closing" && closingPromise && requestId !== undefined && closingRequestId === requestId) {
        await closingPromise;
        return true;
      }
      return false;
    },

    async close(id, performClose) {
      if (state === "opening" && activeOpen) {
        abortActiveOpen(activeOpen, stageError("LIVE_STAGE_CANCELLED", "Live stage closed while opening"));
        return;
      }
      if (state === "closing" && closingPromise) {
        await closingPromise;
        return;
      }
      if (state !== "open" || (id !== undefined && sessionId !== id)) {
        return;
      }
      state = "closing";
      const closingId = sessionId;
      closingRequestId = activeRequestId;
      const priorDraw = activeDrawToken;
      generation += 1;
      const runClose = (async () => {
        try {
          await performClose(closingId, priorDraw?.promise);
        } catch (error) {
          // Record active-session teardown failures once so a pre-quit disconnect close error
          // is still surfaced by beginShutdown() / closeAndDrain() rather than lost.
          cleanupErrors.push(error);
          throw error;
        } finally {
          if (activeDrawToken === priorDraw) activeDrawToken = null;
          state = "idle";
          sessionId = null;
          activeRequestId = null;
          closingRequestId = null;
          resetSessionCounters();
          closingPromise = null;
        }
      })();
      closingPromise = runClose;
      trackCleanup(runClose, { recordError: false });
      await runClose;
    },

    async closeAndDrain(performClose, { retainErrorsForShutdown = false, timeoutMs } = {}) {
      const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined;
      const deadlineAt = boundedTimeout !== undefined ? Date.now() + boundedTimeout : undefined;
      const errors = [];
      const addUniqueError = error => {
        if (error !== undefined && !errors.includes(error)) errors.push(error);
      };
      const raceDeadline = async (promise, timeoutMessage) => {
        if (deadlineAt === undefined) return { timedOut: false, value: await promise };
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          addUniqueError(stageError("LIVE_STAGE_TIMEOUT", timeoutMessage));
          return { timedOut: true };
        }
        let timer;
        const raced = await Promise.race([
          promise.then(
            value => ({ timedOut: false, value }),
            error => ({ timedOut: false, error }),
          ),
          new Promise(resolve => {
            timer = setTimeout(() => resolve({ timedOut: true }), remaining);
          }),
        ]).finally(() => clearTimeout(timer));
        if (raced.timedOut) {
          addUniqueError(stageError("LIVE_STAGE_TIMEOUT", timeoutMessage));
          return { timedOut: true };
        }
        if ("error" in raced) throw raced.error;
        return raced;
      };
      try {
        if (activeOpen) {
          abortActiveOpen(activeOpen, stageError("LIVE_STAGE_CANCELLED", "Live stage drained while opening"));
        }
        if (state === "closing" && closingPromise) {
          await raceDeadline(closingPromise, "Live stage shutdown timed out while closing active session");
        } else if (state === "open" && sessionId) {
          await raceDeadline(this.close(sessionId, performClose), "Live stage shutdown timed out while closing active session");
        }
      } catch (error) {
        addUniqueError(error);
      } finally {
        while (pendingCleanups.size > 0) {
          const { timedOut } = await raceDeadline(
            Promise.allSettled([...pendingCleanups]),
            `Live stage shutdown timed out with ${pendingCleanups.size} pending cleanup(s); residual scratch directories will be swept on next launch`,
          );
          if (timedOut) break;
        }
        if (cleanupErrors.length > 0) {
          const snapshot = retainErrorsForShutdown ? [...cleanupErrors] : cleanupErrors.splice(0, cleanupErrors.length);
          for (const err of snapshot) {
            addUniqueError(err);
          }
        }
        if (retainErrorsForShutdown) {
          for (const err of errors) {
            if (!cleanupErrors.includes(err)) cleanupErrors.push(err);
          }
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, errors.map(err => err?.message ?? String(err)).join("; "));
      }
    },

    async beginShutdown(performClose, { timeoutMs = 3_000 } = {}) {
      shuttingDown = true;
      await this.closeAndDrain(performClose, { timeoutMs });
    },

    /**
     * Tracks a detached background cleanup promise (such as a slow or hung
     * scratch directory removal) so `beginShutdown()` accounts for it without
     * keeping the live-stage slot locked in `closing`.
     */
    trackBackgroundCleanup(promise, { recordError = true } = {}) {
      return trackCleanup(promise, { recordError });
    },

    chargeMedia(id, byteLength) {
      if (state !== "open" || sessionId !== id) {
        throw stageError("LIVE_STAGE_SESSION_CLOSED", "Live presentation stage is not open");
      }
      const entry = activeDrawToken?.entry;
      if (entry?.suite !== "slide") throw stageError("LIVE_STAGE_SLIDE_ERROR", "Media must belong to an active slide draw");
      const stored = entry.storedBytes + byteLength;
      const size = Math.max(entry.size, stored);
      if (!Number.isSafeInteger(byteLength) || byteLength < 0 ||
          totals.slide - (entry.prior?.size ?? 0) + size > maxLiveStageSessionDrawBytes) {
        throw quotaError(entry.key, "Live stage media quota exceeded", false);
      }
      entry.storedBytes = stored;
      entry.size = size;
      return stored;
    },

    async runDraw(id, run, options = {}) {
      if (state !== "open" || sessionId !== id) {
        throw stageError("LIVE_STAGE_SESSION_CLOSED", "Live presentation stage is not open");
      }
      if (activeDrawToken && activeDrawToken.sessionId === id) {
        throw stageError("LIVE_STAGE_SLIDE_ERROR", "A live stage draw is already in progress");
      }
      const token = { sessionId: id, generation, promise: null, entry: reserve(options) };
      activeDrawToken = token;
      const execution = Promise.resolve().then(async () => {
        if (token.entry?.delay) await new Promise(resolve => setTimeout(resolve, token.entry.delay));
        if (activeDrawToken !== token || sessionId !== id || generation !== token.generation) {
          throw stageError("LIVE_STAGE_CANCELLED", "Live stage write was superseded");
        }
        return run(token.generation);
      });
      token.promise = execution.catch(() => {});
      try {
        const result = await execution;
        if (activeDrawToken === token && sessionId === id && generation === token.generation) {
          if (options.reset) resetSessionCounters();
          if (options.remove) {
            const prior = usage.get(options.remove);
            if (prior) totals.slide -= prior.size;
            usage.delete(options.remove);
          }
          account(token.entry);
        }
        return result;
      } catch (error) {
        if (error?.code === "LIVE_STAGE_QUOTA_EXCEEDED" && token.entry && !error.key) error.key = token.entry.key;
        throw error;
      } finally {
        // Token-scoped release: a late draw from a closed session NEVER clears a newer session's lock.
        if (activeDrawToken === token) {
          activeDrawToken = null;
        }
      }
    },

    cancel(id) {
      if (state !== "open" || sessionId !== id) return undefined;
      generation += 1;
      return generation;
    },
  };
}

async function removeDirectoryBounded(directory, rmFn, { timeoutMs, onPending } = {}) {
  const rmPromise = Promise.resolve().then(() => rmFn(directory, { recursive: true, force: true }));
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    await rmPromise;
    return;
  }
  let timer;
  const raced = await Promise.race([
    rmPromise.then(
      () => ({ timedOut: false }),
      error => ({ timedOut: false, error }),
    ),
    new Promise(resolve => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (raced.timedOut) {
    onPending?.(rmPromise);
    rmPromise.catch(() => {});
    throw stageError(
      "LIVE_STAGE_TIMEOUT",
      "Scratch directory removal timed out; continuing in background and sweeping on next launch",
    );
  }
  if ("error" in raced) throw raced.error;
}

/**
 * Independently closes a Kit session and removes an optional scratch directory,
 * aggregating BOTH failures (if both fail) into an `AggregateError` so neither
 * failure ever masks the other. When `rmTimeoutMs` is provided, a wedged `rmFn`
 * is detached via `onPending` so the live-stage slot releases promptly after
 * Kit closes, while `beginShutdown` tracks the pending removal.
 */
export async function closeSessionAndDirectory(
  service,
  sessionId,
  directory,
  rmFn = rm,
  { closeTimeoutMs, rmTimeoutMs, onPendingRm } = {},
) {
  const errors = [];
  try {
    await (closeTimeoutMs !== undefined
      ? service.closeSession(sessionId, { timeoutMs: closeTimeoutMs })
      : service.closeSession(sessionId));
  } catch (closeErr) {
    errors.push(closeErr);
  }
  if (directory) {
    try {
      await removeDirectoryBounded(directory, rmFn, { timeoutMs: rmTimeoutMs, onPending: onPendingRm });
    } catch (rmErr) {
      errors.push(rmErr);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, errors.map(err => err?.message ?? String(err)).join("; "));
  }
}

/**
 * Builds the production `createSession`, `teardownSession`, and late-open
 * `cleanupLateSession` callbacks used by Desktop Main. Every cleanup failure
 * (`closeSession` and scratch `rm`) is aggregated and reported separately from
 * expected open cancellation so `beginShutdown()` / `closeAndDrain()` never
 * drops or masks a cleanup error.
 */
export function createLiveStageSessionHandlers({
  dataDir,
  blankPptxUrl,
  blankXlsxUrl,
  blankDocxUrl,
  service,
  docs,
  liveStageController,
  closeTimeoutMs = defaultLiveStageCloseTimeoutMs,
  rmTimeoutMs = Math.min(closeTimeoutMs, 100),
  mkdtempFn = mkdtemp,
  readFileFn = readFile,
  writeFileFn = writeFile,
  rmFn = rm,
}) {
  const trackPendingRm = promise => {
    liveStageController?.trackBackgroundCleanup?.(promise, { recordError: true });
  };
  const suiteAssets = {
    presentation: { url: blankPptxUrl, fileName: "LiveStage.pptx", prefix: "deck-live-stage-" },
    sheet: { url: blankXlsxUrl, fileName: "LiveStage.xlsx", prefix: "live-stage-sheet-" },
    document: { url: blankDocxUrl, fileName: "LiveStage.docx", prefix: "live-stage-document-" },
  };
  async function createSession(signal, { recordCleanupError = () => {}, deadlineAt, suite = "presentation" } = {}) {
    const template = suiteAssets[suite];
    if (!template?.url) {
      throw stageError("LIVE_STAGE_SLIDE_ERROR", `Unsupported live stage suite: ${suite}`);
    }
    const directory = await mkdtempFn(path.join(dataDir, template.prefix));
    try {
      signal?.throwIfAborted();
      const file = path.join(directory, template.fileName);
      await writeFileFn(file, await readFileFn(template.url), { flag: "wx", mode: 0o600 });
      signal?.throwIfAborted();
      const sessionInfo = await service.open(file, { signal, ...(deadlineAt !== undefined ? { deadlineAt } : {}) });
      if (signal?.aborted) {
        try {
          await service.closeSession(sessionInfo.sessionId, { timeoutMs: closeTimeoutMs });
        } catch (closeErr) {
          recordCleanupError(closeErr);
        }
        throw signal.reason ?? new DOMException("Live stage open was cancelled", "AbortError");
      }
      docs.set(sessionInfo.sessionId, {
        file,
        opened: sessionInfo,
        toolbar: "compact",
        liveStage: directory,
        chargeLiveStageMedia: byteLength => liveStageController.chargeMedia(sessionInfo.sessionId, byteLength),
      });
      return { fileId: sessionInfo.sessionId, sessionId: sessionInfo.sessionId, suite: sessionInfo.suite, directory };
    } catch (error) {
      try {
        await removeDirectoryBounded(directory, rmFn, { timeoutMs: rmTimeoutMs, onPending: trackPendingRm });
      } catch (rmErr) {
        recordCleanupError(rmErr);
      }
      throw error;
    }
  }

  async function cleanupLateSession(late) {
    docs.delete(late.sessionId);
    await closeSessionAndDirectory(service, late.sessionId, late.directory, rmFn, {
      closeTimeoutMs,
      rmTimeoutMs,
      onPendingRm: trackPendingRm,
    });
  }

  async function teardownActiveSession(id, { beforeClose } = {}) {
    const doc = docs.get(id);
    const temporary = doc?.liveStage;
    docs.delete(id);
    await beforeClose?.();
    await closeSessionAndDirectory(service, id, temporary, rmFn, {
      closeTimeoutMs,
      rmTimeoutMs,
      onPendingRm: trackPendingRm,
    });
  }

  return { createSession, cleanupLateSession, teardownActiveSession };
}

/**
 * Safely removes stale `deck-live-stage-*` and `deck-demo-*` scratch
 * directories left directly under `dataDir` by a prior crashed instance.
 * Refuses symlinks and ignores missing/unreadable entries.
 */
export async function sweepStaleScratchDirs(dataDir) {
  let entries;
  try {
    entries = await readdir(dataDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!staleScratchPrefix.test(name)) continue;
    const candidate = path.join(dataDir, name);
    try {
      const info = await lstat(candidate);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      await rm(candidate, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort startup hygiene; never block app startup.
    }
  }
  return removed;
}
