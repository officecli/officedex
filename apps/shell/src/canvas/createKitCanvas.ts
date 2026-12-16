import {
  attachmentEditorOpenTimeoutMs,
  isAttachmentEditId,
  isLiveStageErrorCode,
  isReadOnlyEditorTool,
  liveStageErrorCodes,
  type KitViewEvent,
  type KitViewPort,
  type KitViewSession,
  type LiveStageCommandEnvelope,
  type LiveStageDrawResult,
  type LiveStageErrorCode,
  type LiveStageViewPosition,
  type ToolbarMode,
} from "@officedex/contracts/editor-bridge";
import { describeFailure } from "@officedex/contracts/fileFailure";
import { translate } from "@officedex/ui-shared/i18n";
import type { DocStreamBlock, PreviewImageAsset, SheetRegionV2 } from "@officedex/contracts/stream-protocol";
import type { FileMeta, ImagePort } from "../shared/uiPort";
import type {
  CanvasAdapter,
  CanvasLiveDisplayState,
  CanvasLiveDocumentStage,
  CanvasLivePresentationSlide,
  CanvasLivePresentationStage,
  CanvasLiveSlideFailureMeta,
  CanvasLiveWorkbookStage,
  CanvasSelection,
  CanvasShowOptions,
  CanvasZoom,
} from "../shell/editor/canvasContract";
import { canvasLocaleTag, readCanvasLocale, subscribeCanvasLocale } from "../shell/editor/canvasLocale";
import { liveStageTraceFor } from "../shell/editor/liveStageTrace";
import { nextLiveSlide } from "../shell/editor/liveStageCamera";
import { KitFrames } from "./KitFrames";
import { loadNexaEdgeOps, readNexaEdgeImage } from "../renderer/presentation/bundledPptxDemo";
import "./canvas.css";

interface KitCanvasOptions {
  editor: KitViewPort | undefined;
  connect(sessionId: string): void;
  activate(sessionId: string | null): void;
  images?: ImagePort;
  onError(message: string): void;
}

// The rollout only exposes this command on the presentation scratch-session port.
type PresentationScratchPort = KitViewPort & {
  command(sessionId: string, command: NonNullable<CanvasLivePresentationStage["outlinePlaceholders"]> & {
    id: string; method: "stage.seedPlaceholders";
  }): Promise<unknown>;
};

interface View {
  file: FileMeta;
  session?: KitViewSession;
  preview?: KitViewSession;
  previewRequest?: symbol;
  image?: HTMLImageElement;
  imageRead?: symbol;
  imageBlob?: Blob;
  url?: string;
  ready: boolean;
  painted?: boolean;
  dirty: boolean;
  selection: CanvasSelection | null;
  revision: number;
  refreshPending?: "any" | "clean";
  refreshing?: Promise<void>;
  toolbar: ToolbarMode;
  appliedToolbar?: ToolbarMode;
  appliedLanguage?: string;
  changingToolbar?: boolean;
}

export function createKitCanvas(options: KitCanvasOptions): CanvasAdapter {
  const { editor, images } = options;
  const views = new Map<string, View>();
  const sessions = new Map<string, View>();
  const selectionListeners = new Set<(selection: CanvasSelection | null) => void>();
  const dirtyListeners = new Set<(dirty: boolean) => void>();
  const zoomListeners = new Set<(id: string, zoom: CanvasZoom) => void>();
  const failureListeners = new Set<Parameters<NonNullable<CanvasAdapter["onFileFailure"]>>[0]>();
  let active: View | undefined;
  let element: HTMLElement | undefined;
  let frames: KitFrames | undefined;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeLocale: (() => void) | undefined;
  let demo: { startedAt: string | null; stage: HTMLElement; stop: AbortController } | undefined;
  let demoFinished = Promise.resolve();
  interface LiveStageQueueEntry {
    slide: CanvasLivePresentationSlide;
    fingerprint: string;
    receiptKey: string;
  }
  interface LiveStageState {
    taskId: string;
    epoch?: number;
    attemptId?: string;
    stageKey: string;
    prewarmPending?: boolean;
    recovering?: boolean;
    handingOff?: boolean;
    pendingReset?: boolean;
    camera?: CanvasLivePresentationStage["camera"];
    resumeCamera?: boolean;
    liveFocus?: number;
    stage: HTMLElement;
    note: HTMLElement;
    warning: HTMLElement;
    stop: AbortController;
    snapshot: Map<number, LiveStageQueueEntry>;
    desired: Map<number, LiveStageQueueEntry>;
    attempted: Map<number, string>;
    decodeRetriedFingerprints: Map<number, string>;
    drawn: Map<number, string>;
    /** Slide indices currently holding an intact native draw in Kit (independent of current-revision receipts). */
    kitDrawnSlides: Set<number>;
    /** Receipt key of the content currently physically rendered in Kit on each slide (chunk 1 or full draw). */
    kitRenderedReceiptBySlide: Map<number, string>;
    dirtySlides: Set<number>;
    placeholderSlides: Set<number>;
    outlinePlaceholders?: CanvasLivePresentationStage["outlinePlaceholders"];
    seededOutline?: string;
    evictedSlides: ReadonlySet<number>;
    orderedCamera?: boolean;
    pendingClears: Set<number>;
    clearRetries: Map<number, number>;
    inFlightSlide?: {
      slideIndex: number;
      receiptKey: string;
      drawId: string;
      frameId?: string;
      awaitingCoverAck?: boolean;
      needsStaticCover?: boolean;
      cameraFollow: boolean;
    };
    lastSelectedSlideIndex?: number;
    lastSelectedSlideBlank?: boolean;
    openRequestId?: string;
    cancelOpenPromise?: Promise<void>;
    activeSessionId?: string;
    wake?: () => void;
    onSessionFallback?: CanvasLivePresentationStage["onSessionFallback"];
    onFrameOmitted?: CanvasLivePresentationStage["onFrameOmitted"];
    onFirstFrame?: () => void;
    firstFrameWritten?: boolean;
    onSessionRecovered?: () => void;
    onDisplayChange?: (display: CanvasLiveDisplayState) => void;
    onCoverAckSettled?: (ackId: string) => void;
    deferCoverAck?: boolean;
    onSlideFailure?: (slideIndex: number, reason: string, revision?: number, meta?: CanvasLiveSlideFailureMeta) => void;
    onSlideWarning?: (slideIndex: number, missingAssets: readonly string[], revision?: number) => void;
    onSlideSuccess?: (slideIndex: number, revision?: number) => void;
  }
  let liveStage: LiveStageState | undefined;
  let liveStageFinished = Promise.resolve();
  let stuckLiveStageCleanup: Promise<void> | undefined;
  const liveStageCleanupTimeoutMs = Math.min(attachmentEditorOpenTimeoutMs, 2_000);

  async function withScratchEditor<T>(
    container: HTMLElement,
    opening: Promise<KitViewSession>,
    title: string,
    signal: AbortSignal,
    run: (session: KitViewSession, sessionFailure: Promise<never>) => Promise<T>,
    openTimeout?: number,
    onCancelOpen?: () => Promise<void> | void,
    onSessionError?: (error: unknown) => void,
  ) {
    const scratchFrames = frames;
    let cancelAck: Promise<void> | undefined;
    const triggerCancelOpen = () => {
      if (!cancelAck && onCancelOpen) {
        // Await the real Main-side cancelOpen/close confirmation without an artificial short timeout;
        // UI fallback timing for the next task is governed by `liveStageCleanupTimeoutMs`.
        cancelAck = Promise.resolve().then(() => onCancelOpen()).catch(() => {});
      }
      return cancelAck;
    };
    const session = await new Promise<KitViewSession>((resolve, reject) => {
      if (signal.aborted) {
        void opening.then(opened => editor!.close(opened.sessionId).catch(() => {}), () => {});
        void Promise.resolve(triggerCancelOpen()).finally(() => reject(signal.reason));
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finishOpen = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        cb();
      };
      const onAbort = () => finishOpen(() => {
        // Wait for bounded Main-side cancelOpen confirmation before settling so a rapid
        // follow-up live stage open never collides with an already-opened Main slot whose
        // IPC reply had not yet reached the renderer.
        void Promise.resolve(triggerCancelOpen()).finally(() => reject(signal.reason));
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (openTimeout) {
        timer = setTimeout(() => finishOpen(() => {
          const timeoutError = new Error(`${liveStageErrorCodes.timeout}: The editor did not open in time`);
          onSessionError?.(timeoutError);
          void Promise.resolve(triggerCancelOpen()).finally(() => reject(timeoutError));
        }), openTimeout);
      }
      void opening.then(opened => {
        if (settled) {
          void editor!.close(opened.sessionId).catch(() => {});
          return;
        }
        finishOpen(() => resolve(opened));
      }, error => {
        finishOpen(() => reject(error));
      });
    });

    let releaseLifecycle: (() => void) | undefined;
    let failSession!: (error: Error) => void;
    const sessionFailure = new Promise<never>((_resolve, reject) => { failSession = reject; });
    // Prevent unhandled rejection if session closes cleanly before a failure occurs.
    sessionFailure.catch(() => {});
    try {
      signal.throwIfAborted();
      if (!scratchFrames || scratchFrames !== frames) {
        throw new Error(`${liveStageErrorCodes.sessionClosed}: The editor canvas closed`);
      }
      await new Promise<void>((resolve, reject) => {
        let readySettled = false;
        const timeout = setTimeout(() => {
          if (readySettled) return;
          readySettled = true;
          reject(new Error(`${liveStageErrorCodes.timeout}: The editor did not become ready`));
        }, attachmentEditorOpenTimeoutMs);
        const onAbort = () => {
          if (readySettled) return;
          readySettled = true;
          reject(signal.reason);
        };
        const onSessionLost = (detail: string) => {
          const err = new Error(`${liveStageErrorCodes.sessionClosed}: ${detail}`);
          if (!readySettled) {
            readySettled = true;
            clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            reject(err);
          } else failSession(err);
        };
        const unsubscribeLifecycle = editor!.onEvent(event => {
          if (event.sessionId !== session.sessionId) return;
          if (event.type === "state" && !readySettled) {
            readySettled = true;
            clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            resolve();
            return;
          }
          if (event.type === "failure") onSessionLost(event.detail);
        });
        const frame = scratchFrames.add(session, title, canvasLocaleTag(readCanvasLocale()) ?? "en", container);
        const observer = new MutationObserver(() => {
          if (!signal.aborted && !container.contains(frame)) onSessionLost("Editor frame disconnected");
        });
        observer.observe(container, { childList: true });
        releaseLifecycle = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", onAbort);
          unsubscribeLifecycle();
          observer.disconnect();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      signal.throwIfAborted();
      return await run(session, sessionFailure);
    } catch (error) {
      // Notify immediate fallback BEFORE awaiting editor.close() so a wedged Kit close never leaves
      // the user staring at a blank canvas; liveStageFinished still awaits editor.close() in finally.
      if (!signal.aborted) {
        onSessionError?.(error);
      }
      throw error;
    } finally {
      releaseLifecycle?.();
      scratchFrames?.remove(session.sessionId);
      await editor!.close(session.sessionId);
    }
  }

  function stopDemo() {
    demo?.stop.abort();
    demo?.stage.remove();
    demo = undefined;
  }

  function fnv1aHash(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  /** Compact (~48-byte) content fingerprint so `drawn`/`attempted` never retain multi-MB SVG/base64 strings. */
  function slideFingerprint(slide: CanvasLivePresentationSlide): string {
    const assetSig = slide.assets
      ? Object.entries(slide.assets)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}:${v.mimeType}:${v.data.length}:${fnv1aHash(v.data)}`)
          .join(",")
      : "";
    return `${slide.epoch ?? ""}|${slide.revision ?? ""}|${slide.svg.length}:${fnv1aHash(slide.svg)}|${assetSig}`;
  }

  function slideReceiptKey(state: Pick<LiveStageState, "epoch">, slide: CanvasLivePresentationSlide, fingerprint: string): string {
    return `${slide.epoch ?? state.epoch ?? ""}|${slide.revision ?? ""}|${slide.slideIndex}|${fingerprint}`;
  }

  function stopLiveStage() {
    stopOfficeLiveStage();
    finishHandoffLiveStage();
    stopPresentationLiveStage();
  }

  function stopPresentationLiveStage() {
    if (!liveStage) return;
    const current = liveStage;
    liveStage = undefined;
    teardownPresentationLiveStage(current);
  }

  function teardownPresentationLiveStage(current: LiveStageState) {
    if (current.activeSessionId && editor) {
      void editor.command(current.activeSessionId, { id: crypto.randomUUID(), method: "stage.cancel" }).catch(() => {});
    } else if (current.openRequestId && editor?.cancelLiveStageOpen) {
      // Keep the real Main-side cancelOpen/close confirmation in `liveStageFinished` (no artificial 1.5s cutoff)
      // so a follow-up task B waits at most `liveStageCleanupTimeoutMs` (2s) and falls back to static preview
      // instead of bypassing the cleanup wait and blocking on Main's 20s open queue.
      current.cancelOpenPromise ??= Promise.resolve()
        .then(() => editor.cancelLiveStageOpen!(current.openRequestId!))
        .catch(() => {});
      const cancelPromise = current.cancelOpenPromise;
      liveStageFinished = liveStageFinished.then(() => cancelPromise);
    }
    current.snapshot.clear();
    current.desired.clear();
    current.kitDrawnSlides.clear();
    current.kitRenderedReceiptBySlide.clear();
    current.dirtySlides.clear();
    current.placeholderSlides.clear();
    current.pendingClears.clear();
    current.clearRetries.clear();
    current.stop.abort();
    current.wake?.();
    current.stage.remove();
  }

  let prewarmFailedTask: string | undefined;

  function installPrewarm(stage: HTMLElement, prewarm?: boolean) {
    if (!prewarm) return;
    stage.classList.add("shell-live-deck--prewarm");
    stage.dataset.liveStagePrewarming = "true";
    stage.inert = true;
    stage.setAttribute("aria-hidden", "true");
  }

  function revealPrewarm(stage: HTMLElement) {
    if (!stage.dataset.liveStagePrewarming) return;
    delete stage.dataset.liveStagePrewarming;
    stage.inert = false;
    stage.removeAttribute("aria-hidden");
  }

  function classifyLiveStageCode(code: LiveStageErrorCode): "cancelled" | "slide" | "session" {
    if (code === liveStageErrorCodes.cancelled) return "cancelled";
    if (code === liveStageErrorCodes.slideError) return "slide";
    return "session";
  }

  function classifyLiveStageError(error: unknown): { kind: "cancelled" | "slide" | "session"; message: string } {
    if (error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError") {
      return { kind: "cancelled", message: error instanceof Error ? error.message : String(error) };
    }
    const maybeCode = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (isLiveStageErrorCode(maybeCode)) {
      const prefix = `${maybeCode}:`;
      return {
        kind: classifyLiveStageCode(maybeCode),
        message: message.startsWith(prefix) ? message.slice(prefix.length).trim() : message,
      };
    }
    if (message.startsWith(`${liveStageErrorCodes.cancelled}:`)) {
      return { kind: "cancelled", message: message.slice(liveStageErrorCodes.cancelled.length + 1).trim() };
    }
    if (message.startsWith(`${liveStageErrorCodes.slideError}:`)) {
      return { kind: "slide", message: message.slice(liveStageErrorCodes.slideError.length + 1).trim() };
    }
    // Structured session codes (and any unclassified transport/runtime failure) fall back at session level.
    return { kind: "session", message };
  }

  function isLiveStageEnvelope<Result = LiveStageDrawResult>(value: unknown): value is LiveStageCommandEnvelope<Result> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    return typeof (value as { ok?: unknown }).ok === "boolean";
  }

  async function assertScratchSnapshot(sessionId: string, suite: KitViewSession["suite"]) {
    const raw = await editor!.command(sessionId, { id: crypto.randomUUID(), method: "stage.snapshot" });
    if (!isLiveStageEnvelope<{ suite?: unknown; content?: unknown }>(raw) || !raw.ok ||
        raw.result?.suite !== suite || raw.result.content !== 0) {
      throw new Error(`${liveStageErrorCodes.sessionClosed}: Recovery session is not an empty scratch document`);
    }
  }

  async function applyOfficeFrame(
    state: OfficeLiveStageState,
    sessionId: string,
    seq: number,
    key: string,
    command: Parameters<KitViewPort["command"]>[1] | {
      id: string; method: "stage.applyDocBlock"; op: DocStreamBlock & { placeholderText?: string };
      focus: boolean; camera?: { follow: boolean };
    },
  ) {
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      if (state.stop.signal.aborted || state.writeStop.signal.aborted) return;
      const result = await editor!.command(sessionId, { ...command, id: crypto.randomUUID() });
      if (!isLiveStageEnvelope(result) || result.ok) return result;
      const code = result.error.code;
      if (code === liveStageErrorCodes.quotaExceeded && result.error.key) {
        state.onFrameOmitted?.({ seq, key, code });
        return result;
      }
      if (code === liveStageErrorCodes.sessionClosed || code === liveStageErrorCodes.timeout ||
          code === liveStageErrorCodes.cancelled) return result;
      if (attempt === 0) await new Promise<void>(resolve => setTimeout(resolve, 300));
      else {
        if (state.recovering) {
          throw new Error(`${liveStageErrorCodes.sessionClosed}: Recovery could not replay a frame`);
        }
        state.onFrameOmitted?.({ seq, key, code });
        return result;
      }
    }
  }

  function updateWarningBanner(banner: HTMLElement, warningText?: string) {
    if (warningText) {
      banner.textContent = warningText;
      banner.hidden = false;
      banner.setAttribute("role", "alert");
    } else {
      banner.textContent = "";
      banner.hidden = true;
      banner.removeAttribute("role");
    }
  }

  function syncDesiredSlides(state: LiveStageState, slides: readonly CanvasLivePresentationSlide[],
    evictedIndexes?: readonly number[]) {
    const nextSnapshot = new Map<number, LiveStageQueueEntry>();
    const nextDesired = new Map<number, LiveStageQueueEntry>();
    const evicted = new Set(evictedIndexes);
    state.evictedSlides = evicted;
    for (const slide of slides) {
      const fingerprint = slideFingerprint(slide);
      const entry: LiveStageQueueEntry = {
        slide,
        fingerprint,
        receiptKey: slideReceiptKey(state, slide, fingerprint),
      };
      nextSnapshot.set(slide.slideIndex, entry);
      state.pendingClears.delete(slide.slideIndex);
      state.clearRetries.delete(slide.slideIndex);
      const priorDrawn = state.drawn.get(slide.slideIndex);
      if (priorDrawn !== undefined && priorDrawn !== fingerprint) {
        // Content/revision changed -> old drawn receipt no longer represents the current revision,
        // while `kitDrawnSlides` continues tracking Kit's physical slide until cleared/overwritten.
        state.drawn.delete(slide.slideIndex);
      }
      if (state.attempted.get(slide.slideIndex) === fingerprint) continue;
      nextDesired.set(slide.slideIndex, entry);
    }
    // Any slide that may have mutated the native Kit canvas (drawn, failed mid-chunk, or currently in-flight)
    // and has been removed from the new snapshot (evicted) must be cleared via `stage.clearSlide`.
    for (const dirtyIndex of [...state.dirtySlides]) {
      if (nextSnapshot.has(dirtyIndex)) continue;
      if (state.placeholderSlides.has(dirtyIndex)) continue;
      if (evicted.has(dirtyIndex)) {
        state.pendingClears.delete(dirtyIndex);
        state.clearRetries.delete(dirtyIndex);
        continue;
      }
      state.drawn.delete(dirtyIndex);
      state.attempted.delete(dirtyIndex);
      state.pendingClears.add(dirtyIndex);
    }
    state.stage.dataset.drawnSlides = String(state.drawn.size);

    if (state.inFlightSlide) {
      const inFlightIndex = state.inFlightSlide.slideIndex;
      if (evicted.has(inFlightIndex) && !nextSnapshot.has(inFlightIndex)) {
        const inFlight = state.snapshot.get(inFlightIndex);
        if (inFlight) nextSnapshot.set(inFlightIndex, inFlight);
      }
      const nextEntry = nextSnapshot.get(inFlightIndex);
      if (!nextEntry) {
        state.dirtySlides.add(inFlightIndex);
        state.pendingClears.add(inFlightIndex);
        state.attempted.delete(inFlightIndex);
        if (state.drawn.delete(inFlightIndex)) {
          state.stage.dataset.drawnSlides = String(state.drawn.size);
        }
        if (state.activeSessionId && editor) {
          void editor.command(state.activeSessionId, { id: crypto.randomUUID(), method: "stage.cancel" }).catch(() => {});
        }
      } else if (
        state.inFlightSlide.awaitingCoverAck &&
        nextEntry.receiptKey !== state.inFlightSlide.receiptKey &&
        state.activeSessionId &&
        editor
      ) {
        // The in-flight draw was superseded by a newer revision while still awaiting cover ACK:
        // cancel it immediately so Main settles its pending ACK instead of waiting for timeout.
        state.inFlightSlide.awaitingCoverAck = false;
        void editor.command(state.activeSessionId, { id: crypto.randomUUID(), method: "stage.cancel" }).catch(() => {});
      }
    }
    state.snapshot = nextSnapshot;
    state.desired = nextDesired;

    // Immediately re-evaluate whether Kit's currently selected slide still matches the updated
    // snapshot: if a new revision replaced (or evicted) the displayed slide, cover the stale
    // Kit content once the new revision's preview decodes (keeping intact native content visible
    // underneath if decode fails).
    if (state.lastSelectedSlideIndex !== undefined) {
      const selectedIdx = state.lastSelectedSlideIndex;
      const snapshotEntry = state.snapshot.get(selectedIdx);
      const renderedKey = state.kitRenderedReceiptBySlide.get(selectedIdx);
      if ((!snapshotEntry || renderedKey !== snapshotEntry.receiptKey) &&
          !state.placeholderSlides.has(selectedIdx) &&
          !(evicted.has(selectedIdx) && state.kitDrawnSlides.has(selectedIdx))) {
        const staleOnly = Boolean(snapshotEntry && state.kitDrawnSlides.has(selectedIdx));
        state.onDisplayChange?.({
          selectedSlideIndex: selectedIdx,
          blank: true,
          ...(staleOnly ? { staleOnly: true } : {}),
        });
      }
    }
  }

  function showLiveStage(next: CanvasLivePresentationStage | null) {
    if (!next || !element || !editor?.openLiveStage || (!next.prewarm && !next.slides.length && !next.reset)) {
      stopPresentationLiveStage();
      return;
    }
    if (next.prewarm && prewarmFailedTask === next.taskId) return;
    const stageKey = `${next.taskId}|${next.epoch ?? ""}|${next.attemptId ?? ""}`;
    const resetInPlace = liveStage && !liveStage.prewarmPending && liveStage.taskId === next.taskId &&
      liveStage.stageKey !== stageKey && (next.reset || liveStage.orderedCamera);
    if (liveStage && (resetInPlace || liveStage.stageKey === stageKey ||
      (liveStage.prewarmPending && liveStage.taskId === next.taskId))) {
      if (next.prewarm) return;
      liveStage.prewarmPending = false;
      liveStage.stageKey = stageKey;
      liveStage.epoch = next.epoch;
      liveStage.attemptId = next.attemptId;
      if (next.attemptId) liveStage.stage.dataset.liveStageAttempt = next.attemptId;
      liveStage.note.textContent = next.statusText;
      liveStage.outlinePlaceholders = next.outlinePlaceholders;
      updateWarningBanner(liveStage.warning, next.warningText);
      liveStage.onSessionFallback = next.onSessionFallback;
      liveStage.onFrameOmitted = next.onFrameOmitted;
      liveStage.onFirstFrame = next.onFirstFrame;
      if (liveStage.camera?.mode === "paused" && next.camera?.mode === "following") liveStage.resumeCamera = true;
      liveStage.camera = next.camera;
      liveStage.orderedCamera ||= next.orderedCamera;
      liveStage.onSessionRecovered = next.onSessionRecovered;
      liveStage.onDisplayChange = next.onDisplayChange;
      liveStage.onCoverAckSettled = next.onCoverAckSettled;
      liveStage.deferCoverAck = next.deferCoverAck;
      liveStage.onSlideFailure = next.onSlideFailure;
      liveStage.onSlideWarning = next.onSlideWarning;
      liveStage.onSlideSuccess = next.onSlideSuccess;
      if (resetInPlace) {
        liveStage.pendingReset = true;
        liveStage.attempted.clear();
        liveStage.drawn.clear();
      }
      syncDesiredSlides(liveStage, next.slides, next.evictedSlideIndexes);
      liveStage.wake?.();
      return;
    }
    display();
    stopDemo();
    stopLiveStage();
    // If the previous live stage's `editor.close()` is already known to be hung, preserve
    // Main's single-slot lock and temporarily fall back to static preview; once the prior
    // cleanup settles, notify `onSessionRecovered` so the current task can re-enter native stage.
    if (stuckLiveStageCleanup && stuckLiveStageCleanup === liveStageFinished) {
      if (next.prewarm) return;
      const pendingCleanup = stuckLiveStageCleanup;
      const notifyRecovered = next.onSessionRecovered;
      if (notifyRecovered) {
        void pendingCleanup.finally(() => notifyRecovered());
      }
      if (next.onSessionFallback) next.onSessionFallback({ recoverable: true });
      else options.onError(`${liveStageErrorCodes.timeout}: Previous live stage cleanup is still pending`);
      return;
    }
    const doc = element.ownerDocument;
    const stage = doc.createElement("div");
    stage.className = "shell-live-deck";
    installPrewarm(stage, next.prewarm || next.recovering);
    stage.dataset.stageKind = "slides";
    stage.dataset.testid = "shell-live-deck";
    stage.dataset.liveStageTask = next.taskId;
    if (next.attemptId) stage.dataset.liveStageAttempt = next.attemptId;
    const note = doc.createElement("p");
    note.className = "shell-live-deck-note";
    note.setAttribute("role", "status");
    note.textContent = next.statusText;
    const warning = doc.createElement("p");
    warning.className = "shell-live-deck-note";
    warning.dataset.testid = "shell-live-deck-warning";
    updateWarningBanner(warning, next.warningText);
    const frame = doc.createElement("div");
    frame.className = "shell-live-deck-frame";
    const lock = doc.createElement("div");
    lock.className = "shell-live-deck-lock";
    lock.setAttribute("aria-hidden", "true");
    lock.dataset.testid = "shell-live-deck-lock";
    frame.append(lock);
    stage.append(note, warning, frame);
    // Paint the scratch editor below the Shell controls in normal DOM order.
    element.prepend(stage);

    const stop = new AbortController();
    const signal = stop.signal;
    const openRequestId = crypto.randomUUID();
    const state: LiveStageState = {
      taskId: next.taskId,
      epoch: next.epoch,
      attemptId: next.attemptId,
      stageKey,
      prewarmPending: next.prewarm,
      recovering: next.recovering,
      camera: next.camera,
      stage,
      note,
      warning,
      stop,
      snapshot: new Map(),
      desired: new Map(),
      attempted: new Map(),
      decodeRetriedFingerprints: new Map(),
      drawn: new Map(),
      kitDrawnSlides: new Set(),
      kitRenderedReceiptBySlide: new Map(),
      dirtySlides: new Set(),
      placeholderSlides: new Set(),
      outlinePlaceholders: next.outlinePlaceholders,
      evictedSlides: new Set(),
      orderedCamera: next.orderedCamera,
      pendingClears: new Set(),
      clearRetries: new Map(),
      onSessionFallback: next.onSessionFallback,
      onFrameOmitted: next.onFrameOmitted,
      onFirstFrame: next.onFirstFrame,
      onSessionRecovered: next.onSessionRecovered,
      onDisplayChange: next.onDisplayChange,
      onCoverAckSettled: next.onCoverAckSettled,
      deferCoverAck: next.deferCoverAck,
      onSlideFailure: next.onSlideFailure,
      onSlideWarning: next.onSlideWarning,
      onSlideSuccess: next.onSlideSuccess,
    };
    syncDesiredSlides(state, next.slides, next.evictedSlideIndexes);
    liveStage = state;

    let fallbackHandled = false;
    const handleSessionFailure = (error: unknown, info?: { recoverable?: boolean }) => {
      if (fallbackHandled || signal.aborted) return;
      fallbackHandled = true;
      if (liveStage === state) stopPresentationLiveStage();
      if (state.prewarmPending) {
        prewarmFailedTask = state.taskId;
        return;
      }
      const retrySession = [liveStageErrorCodes.timeout, liveStageErrorCodes.sessionClosed]
        .some(code => String(error).includes(code));
      if (state.onSessionFallback) state.onSessionFallback({ ...info, ...(retrySession && !info?.recoverable && { retrySession }) });
      else options.onError(String(error));
    };

    const previousFinish = liveStageFinished;
    const waitPreviousCleanup = async (): Promise<"ready" | "timeout" | "aborted"> => {
      if (signal.aborted) return "aborted";
      return await new Promise<"ready" | "timeout" | "aborted">(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (outcome: "ready" | "timeout" | "aborted") => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const onAbort = () => finish("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish("timeout"), liveStageCleanupTimeoutMs);
        void previousFinish.then(() => finish("ready"), () => finish("ready"));
      });
    };

    void waitPreviousCleanup().then(async outcome => {
      if (outcome === "aborted" || signal.aborted) return;
      if (outcome === "timeout") {
        // Keep `liveStageFinished` pointing to the still-pending cleanup so subsequent opens
        // never violate Main's single-slot invariant; clear the stuck marker and signal recovery
        // once it settles so the active task is not permanently locked into static fallback.
        stuckLiveStageCleanup = previousFinish;
        const notifyRecovered = state.onSessionRecovered;
        void previousFinish.finally(() => {
          if (stuckLiveStageCleanup === previousFinish) stuckLiveStageCleanup = undefined;
          notifyRecovered?.();
        });
        handleSessionFailure(
          new Error(`${liveStageErrorCodes.timeout}: Previous live stage cleanup timed out`),
          { recoverable: true },
        );
        return;
      }
      state.openRequestId = openRequestId;
      const trace = liveStageTraceFor(doc);
      trace.mark(next.taskId, "prewarm.requested");
      const runStage = withScratchEditor(
        frame,
        editor.openLiveStage!(openRequestId),
        translate("shell.liveStage.frame.presentation"),
        signal,
        async (session, sessionFailure) => {
          trace.mark(next.taskId, "prewarm.ready");
          state.openRequestId = undefined;
          state.activeSessionId = session.sessionId;
          if (state.recovering) await assertScratchSnapshot(session.sessionId, "presentation");
          const revealFirstNativeFrame = () => {
            if (state.firstFrameWritten || state.recovering) return;
            state.firstFrameWritten = true;
            trace.mark(next.taskId, "first_native_frame");
            revealPrewarm(state.stage);
            state.onFirstFrame?.();
          };
          const drawLoop = async () => {
            const retriedDraws = new Map<number, string>();
            const viewedSlides = new Set<number>();
            let viewedAt = -Infinity;
            let lastInspectionAttempt: number | undefined;
            const isKitSlideCurrent = (targetIndex: number) => {
              const snapshotEntry = state.snapshot.get(targetIndex);
              return Boolean(
                snapshotEntry ? state.kitRenderedReceiptBySlide.get(targetIndex) === snapshotEntry.receiptKey :
                  state.evictedSlides.has(targetIndex) && state.kitDrawnSlides.has(targetIndex),
              );
            };
            const positionCamera = async (target: number) => {
              const receipt = await editor.command(session.sessionId, {
                id: crypto.randomUUID(), method: "stage.camera", slide: target + 1,
              });
              if (signal.aborted || !isLiveStageEnvelope<{ positioned: boolean }>(receipt) ||
                  !receipt.ok || receipt.result?.positioned !== true) return false;
              state.lastSelectedSlideIndex = target;
              state.lastSelectedSlideBlank = false;
              state.stage.dataset.liveStageCameraSlide = String(target + 1);
              state.onDisplayChange?.({ selectedSlideIndex: target, blank: false });
              return true;
            };
            const syncKitDisplay = (
              source: { selectedSlide?: unknown; selectedSlideBlank?: unknown } | null | undefined,
            ) => {
              if (signal.aborted || !source || typeof source !== "object") return false;
              if (
                typeof source.selectedSlide === "number" &&
                Number.isInteger(source.selectedSlide) &&
                source.selectedSlide >= 1
              ) {
                const selectedSlideIndex = source.selectedSlide - 1;
                // Only strictly boolean `false` (or omitted) may be treated as non-blank;
                // `true` or any non-boolean value keeps the static cover conservatively up.
                const kitBlank = source.selectedSlideBlank !== undefined && source.selectedSlideBlank !== false;
                state.lastSelectedSlideIndex = selectedSlideIndex;
                // Only lift the static cover when Kit is non-blank AND the content physically rendered on
                // `selectedSlideIndex` matches the current snapshot's `receiptKey`.
                const effectiveBlank = kitBlank || !isKitSlideCurrent(selectedSlideIndex);
                state.lastSelectedSlideBlank = effectiveBlank;
                // Derive `staleOnly` purely from the selected slide's physical Kit state rather than
                // whether an unrelated command/receipt carried `untouched`, so clearing an evicted
                // other slide never downgrades an intact older native slide into a blank slide (R60 P2).
                const staleOnly = Boolean(
                  effectiveBlank &&
                  !kitBlank &&
                  state.kitDrawnSlides.has(selectedSlideIndex) &&
                  state.snapshot.has(selectedSlideIndex),
                );
                state.onDisplayChange?.({
                  selectedSlideIndex,
                  blank: effectiveBlank,
                  ...(staleOnly ? { staleOnly: true } : {}),
                });
                return true;
              }
              if (source.selectedSlideBlank === true) {
                state.lastSelectedSlideIndex = undefined;
                state.lastSelectedSlideBlank = true;
                state.onDisplayChange?.({ selectedSlideIndex: null, blank: true });
                return true;
              }
              return false;
            };
            const isValidCanceledReceipt = (result: unknown, expectedSlide: number): boolean => {
              if (!result || typeof result !== "object" || Array.isArray(result)) return false;
              const r = result as Record<string, unknown>;
              if (r.canceled !== true) return false;
              if (r.cleared !== undefined && r.cleared !== false) return false;
              if (r.slide !== undefined && r.slide !== expectedSlide) return false;
              if (
                r.objects !== undefined &&
                (typeof r.objects !== "number" || !Number.isInteger(r.objects) || r.objects < 0)
              ) {
                return false;
              }
              if (
                r.selectedSlide !== undefined &&
                (typeof r.selectedSlide !== "number" || !Number.isInteger(r.selectedSlide) || r.selectedSlide < 1)
              ) {
                return false;
              }
              if (r.selectedSlideBlank !== undefined && typeof r.selectedSlideBlank !== "boolean") {
                return false;
              }
              return true;
            };
            const isValidClearReceipt = (result: unknown, expectedSlide: number): boolean => {
              if (!result || typeof result !== "object" || Array.isArray(result)) return false;
              const r = result as Record<string, unknown>;
              if (r.cleared !== true || r.slide !== expectedSlide) return false;
              if (r.canceled !== undefined && r.canceled !== false) return false;
              if (r.objects !== undefined && r.objects !== 0) return false;
              if (
                r.selectedSlide !== undefined &&
                (typeof r.selectedSlide !== "number" || !Number.isInteger(r.selectedSlide) || r.selectedSlide < 1)
              ) {
                return false;
              }
              if (r.selectedSlideBlank !== undefined && typeof r.selectedSlideBlank !== "boolean") {
                return false;
              }
              if (r.selectedSlide === expectedSlide && r.selectedSlideBlank === false) {
                return false;
              }
              return true;
            };
            while (!signal.aborted) {
              if (state.handingOff) {
                await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
                return;
              }
              if (state.pendingReset) {
                state.pendingReset = false;
                const reply = await editor.command(session.sessionId, {
                  id: crypto.randomUUID(), method: "stage.reset", suite: "presentation", reason: "retry",
                });
                if (!isLiveStageEnvelope(reply) || !reply.ok) {
                  throw new Error(`${liveStageErrorCodes.sessionClosed}: Presentation reset failed`);
                }
                state.pendingClears.clear();
                state.clearRetries.clear();
                state.dirtySlides.clear();
                state.placeholderSlides.clear();
                state.seededOutline = undefined;
                state.kitDrawnSlides.clear();
                state.kitRenderedReceiptBySlide.clear();
                state.drawn.clear();
                state.attempted.clear();
                state.lastSelectedSlideIndex = 0;
                state.lastSelectedSlideBlank = true;
                state.liveFocus = undefined;
                lastInspectionAttempt = undefined;
                state.stage.dataset.drawnSlides = "0";
                delete state.stage.dataset.liveStageCameraSlide;
                viewedSlides.clear();
                viewedAt = -Infinity;
                syncDesiredSlides(state, [...state.snapshot.values()].map(item => item.slide), [...state.evictedSlides]);
                continue;
              }
              const outline = state.outlinePlaceholders;
              if (outline && (state.firstFrameWritten || state.recovering)) {
                const fingerprint = JSON.stringify(outline);
                if (state.seededOutline !== fingerprint) {
                  state.seededOutline = fingerprint;
                  const seedReply = await (editor as PresentationScratchPort).command(session.sessionId, {
                    id: crypto.randomUUID(), method: "stage.seedPlaceholders", ...outline,
                  });
                  if (signal.aborted) return;
                  if (isLiveStageEnvelope<{ seeded: number[] }>(seedReply) && seedReply.ok &&
                      Array.isArray(seedReply.result?.seeded)) {
                    for (const slide of seedReply.result.seeded) {
                      if (!Number.isInteger(slide) || slide < 1 || slide > outline.totalSlides) continue;
                      state.dirtySlides.add(slide - 1);
                      state.placeholderSlides.add(slide - 1);
                    }
                  }
                  continue;
                }
              }
              if (state.pendingClears.size > 0) {
                const toClear = [...state.pendingClears].sort((a, b) => a - b);
                for (const clearIndex of toClear) {
                  if (signal.aborted) return;
                  if (state.snapshot.has(clearIndex)) {
                    state.pendingClears.delete(clearIndex);
                    state.clearRetries.delete(clearIndex);
                    continue;
                  }
                  let clearSucceeded = false;
                  let clearFatalSession = false;
                  let clearDisplaySynced = false;
                  let clearErrorMessage = "Failed to clear evicted slide";
                  const expectedSlide = clearIndex + 1;
                  const validDrawnIndices = [...state.kitDrawnSlides]
                    .filter(idx => idx !== clearIndex && state.snapshot.has(idx) && !state.pendingClears.has(idx))
                    .sort((a, b) => a - b);
                  const fallbackSlide = validDrawnIndices.length > 0 ? validDrawnIndices.at(-1)! + 1 : undefined;
                  try {
                    const raw = await editor.command(session.sessionId, {
                      id: crypto.randomUUID(),
                      method: "stage.clearSlide",
                      slide: expectedSlide,
                      ...(fallbackSlide !== undefined ? { fallbackSlide } : {}),
                    });
                    if (isLiveStageEnvelope(raw)) {
                      if (raw.ok) {
                        const res = raw.result as {
                          cleared?: unknown;
                          slide?: unknown;
                          canceled?: unknown;
                          selectedSlide?: unknown;
                          selectedSlideBlank?: unknown;
                        } | undefined;
                        if (isValidClearReceipt(res, expectedSlide)) {
                          clearSucceeded = true;
                          state.kitDrawnSlides.delete(clearIndex);
                          state.kitRenderedReceiptBySlide.delete(clearIndex);
                          clearDisplaySynced = syncKitDisplay(res);
                        } else if (isValidCanceledReceipt(res, expectedSlide)) {
                          clearErrorMessage = "Evicted slide clear was cancelled";
                          clearDisplaySynced = syncKitDisplay(res);
                        } else {
                          clearErrorMessage = "Missing clearSlide confirmation receipt";
                        }
                      } else {
                        if (raw.error?.slideCleared === true) {
                          state.kitDrawnSlides.delete(clearIndex);
                          state.kitRenderedReceiptBySlide.delete(clearIndex);
                        }
                        syncKitDisplay(raw.error);
                        const code = isLiveStageErrorCode(raw.error?.code) ? raw.error.code : liveStageErrorCodes.sessionClosed;
                        clearErrorMessage = `${code}: ${raw.error?.message ?? "Failed to clear evicted slide"}`;
                        // Session-level faults (IPC timeout, closed session, quota, unsupported) indicate
                        // an unresponsive or gone editor — fall back immediately instead of retrying!
                        if (classifyLiveStageCode(code) === "session") {
                          clearFatalSession = true;
                        }
                      }
                    } else {
                      const res = raw as {
                        cleared?: unknown;
                        slide?: unknown;
                        canceled?: unknown;
                        selectedSlide?: unknown;
                        selectedSlideBlank?: unknown;
                      } | undefined;
                      if (isValidClearReceipt(res, expectedSlide)) {
                        clearSucceeded = true;
                        state.kitDrawnSlides.delete(clearIndex);
                        state.kitRenderedReceiptBySlide.delete(clearIndex);
                        clearDisplaySynced = syncKitDisplay(res);
                      } else if (isValidCanceledReceipt(res, expectedSlide)) {
                        clearErrorMessage = "Evicted slide clear was cancelled";
                        clearDisplaySynced = syncKitDisplay(res);
                      } else {
                        clearErrorMessage = "Missing clearSlide confirmation receipt";
                      }
                    }
                  } catch (error) {
                    if (signal.aborted) return;
                    if ((error as { slideCleared?: unknown } | null)?.slideCleared === true) {
                      state.kitDrawnSlides.delete(clearIndex);
                      state.kitRenderedReceiptBySlide.delete(clearIndex);
                    }
                    syncKitDisplay(error as { selectedSlide?: unknown; selectedSlideBlank?: unknown });
                    const classified = classifyLiveStageError(error);
                    clearErrorMessage = classified.message || clearErrorMessage;
                    if (classified.kind === "session") {
                      clearFatalSession = true;
                    }
                  }
                  if (signal.aborted) return;
                  if (clearSucceeded) {
                    state.kitDrawnSlides.delete(clearIndex);
                    state.kitRenderedReceiptBySlide.delete(clearIndex);
                    state.pendingClears.delete(clearIndex);
                    state.dirtySlides.delete(clearIndex);
                    state.clearRetries.delete(clearIndex);
                    if (!clearDisplaySynced && state.lastSelectedSlideIndex === clearIndex) {
                      if (fallbackSlide !== undefined) {
                        const fbIndex = fallbackSlide - 1;
                        state.lastSelectedSlideIndex = fbIndex;
                        state.lastSelectedSlideBlank = !isKitSlideCurrent(fbIndex);
                        state.onDisplayChange?.({ selectedSlideIndex: fbIndex, blank: state.lastSelectedSlideBlank });
                      } else {
                        state.lastSelectedSlideBlank = true;
                        state.onDisplayChange?.({ selectedSlideIndex: clearIndex, blank: true });
                      }
                    }
                    continue;
                  }
                  if (clearFatalSession) {
                    throw new Error(`${liveStageErrorCodes.sessionClosed}: ${clearErrorMessage}`);
                  }
                  // For responsive editor retries (transient slide error, cancel, or missing receipt),
                  // enforce a bounded retry cap so clearing cannot spin forever and starve subsequent slides.
                  const attempts = (state.clearRetries.get(clearIndex) ?? 0) + 1;
                  state.clearRetries.set(clearIndex, attempts);
                  if (attempts >= 3) {
                    // Could not guarantee evicted slide was cleared from Kit; tear down and fall back cleanly.
                    throw new Error(`${liveStageErrorCodes.sessionClosed}: ${clearErrorMessage}`);
                  }
                }
                continue;
              }
              const inspecting = state.camera?.mode === "paused" ? state.camera.inspectingSlide : undefined;
              if (inspecting === undefined) lastInspectionAttempt = undefined;
              else if (lastInspectionAttempt !== inspecting &&
                       (isKitSlideCurrent(inspecting) || state.placeholderSlides.has(inspecting))) {
                lastInspectionAttempt = inspecting;
                await positionCamera(inspecting);
                continue;
              }
              const indices = [...state.desired.keys()].sort((a, b) => a - b);
              if (state.resumeCamera && state.camera?.mode === "following") {
                state.resumeCamera = false;
                const latest = state.liveFocus !== undefined && isKitSlideCurrent(state.liveFocus) ? state.liveFocus :
                  Math.max(-1, ...[...state.drawn.keys()].filter(isKitSlideCurrent));
                if (latest >= 0 && state.lastSelectedSlideIndex !== latest && await positionCamera(latest)) {
                  state.liveFocus = latest;
                  viewedAt = performance.now();
                }
                continue;
              }
              const nextCamera = state.orderedCamera && state.camera?.mode !== "paused"
                ? nextLiveSlide([...state.drawn.keys()].filter(isKitSlideCurrent), viewedSlides, viewedAt, performance.now())
                : undefined;
              if (nextCamera && nextCamera.wait === 0) {
                const { target } = nextCamera;
                viewedSlides.add(target);
                if (await positionCamera(target)) {
                  state.liveFocus = target;
                  viewedAt = performance.now();
                }
                continue;
              }
              if (!indices.length) {
                if (state.recovering && state.snapshot.size > 0 &&
                    [...state.snapshot.keys()].every(isKitSlideCurrent) && !state.firstFrameWritten) {
                  state.recovering = false;
                  state.firstFrameWritten = true;
                  revealPrewarm(state.stage);
                  state.onFirstFrame?.();
                }
                await new Promise<void>(resolve => {
                  const timer = nextCamera ? setTimeout(() => state.wake?.(), nextCamera.wait) : undefined;
                  state.wake = () => { clearTimeout(timer); resolve(); };
                  if (signal.aborted || state.pendingClears.size > 0 || state.desired.size > 0) state.wake();
                });
                state.wake = undefined;
                continue;
              }
              const needsSeedTurn = state.outlinePlaceholders && !state.firstFrameWritten;
              for (const slideIndex of state.orderedCamera || needsSeedTurn ? indices.slice(0, 1) : indices) {
                if (signal.aborted) return;
                if (state.handingOff) break;
                // Always prioritize clearing evicted/half-drawn slides before dispatching any new slide draw.
                if (state.pendingClears.size > 0) break;
                // Re-read current entry before dispatch so evicted/replaced slides are never drawn stale.
                const currentEntry = state.desired.get(slideIndex);
                if (!currentEntry || state.attempted.get(slideIndex) === currentEntry.fingerprint) {
                  state.desired.delete(slideIndex);
                  continue;
                }
                const { slide: item, fingerprint, receiptKey } = currentEntry;
                const receiptStillCurrent = () => state.snapshot.get(slideIndex)?.receiptKey === receiptKey;
                let drawResult: LiveStageDrawResult | undefined;
                let slideFailureMessage: string | undefined;
                let slideFailureMeta: CanvasLiveSlideFailureMeta | undefined;
                let slideCancelled = false;
                let quotaRejected = false;
                const extractFailureMeta = (
                  source: {
                    selectedSlide?: unknown;
                    selectedSlideBlank?: unknown;
                    untouched?: unknown;
                    coverAckTimeout?: unknown;
                    staticPreviewFallback?: unknown;
                  } | null | undefined,
                  message?: string,
                ): CanvasLiveSlideFailureMeta | undefined => {
                  const meta: CanvasLiveSlideFailureMeta = {};
                  if (source && typeof source === "object") {
                    if (typeof source.selectedSlide === "number" && Number.isInteger(source.selectedSlide) && source.selectedSlide >= 1) {
                      const selectedSlideIndex = source.selectedSlide - 1;
                      meta.selectedSlideIndex = selectedSlideIndex;
                      meta.selectedSlideBlank =
                        (source.selectedSlideBlank !== undefined && source.selectedSlideBlank !== false) ||
                        !isKitSlideCurrent(selectedSlideIndex);
                    } else if (typeof source.selectedSlideBlank === "boolean") {
                      meta.selectedSlideBlank = source.selectedSlideBlank;
                    }
                    if (source.untouched === true) {
                      meta.untouched = true;
                    }
                    if (source.coverAckTimeout === true) {
                      meta.coverAckTimeout = true;
                    }
                    if (source.staticPreviewFallback === true) {
                      meta.staticPreviewFallback = true;
                    }
                  }
                  if (
                    !meta.coverAckTimeout &&
                    typeof message === "string" &&
                    /Static cover was not acknowledged \(timeout\)/i.test(message)
                  ) {
                    meta.coverAckTimeout = true;
                  }
                  return Object.keys(meta).length > 0 ? meta : undefined;
                };
                const invalidateDrawnIfCleared = (
                  source: { slideCleared?: unknown; selectedSlide?: unknown; selectedSlideBlank?: unknown } | null | undefined,
                ) => {
                  if (signal.aborted || !source || typeof source !== "object") return;
                  const clearedTarget =
                    source.slideCleared === true ||
                    (source.selectedSlide === item.slideIndex + 1 && source.selectedSlideBlank === true);
                  if (clearedTarget) {
                    state.kitDrawnSlides.delete(slideIndex);
                    state.kitRenderedReceiptBySlide.delete(slideIndex);
                    if (state.drawn.delete(slideIndex)) {
                      stage.dataset.drawnSlides = String(state.drawn.size);
                    }
                  }
                };
                const expectedSlide = item.slideIndex + 1;
                const isValidCompletedDrawReceipt = (result: unknown): boolean => {
                  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
                  const r = result as Record<string, unknown>;
                  if (r.canceled !== undefined && r.canceled !== false) return false;
                  if (r.cleared !== undefined && r.cleared !== false) return false;
                  if (r.slide !== expectedSlide) return false;
                  if (typeof r.objects !== "number" || !Number.isInteger(r.objects) || r.objects < 0) return false;
                  if (r.selectedSlide !== undefined && r.selectedSlide !== expectedSlide) return false;
                  if (r.selectedSlideBlank !== undefined && r.selectedSlideBlank !== false) return false;
                  if (r.partial !== undefined && typeof r.partial !== "boolean") return false;
                  if (
                    r.missingAssets !== undefined &&
                    (!Array.isArray(r.missingAssets) || !r.missingAssets.every(m => typeof m === "string"))
                  ) {
                    return false;
                  }
                  return true;
                };
                const purgeTempDrawStateAndCover = () => {
                  state.kitDrawnSlides.delete(slideIndex);
                  state.kitRenderedReceiptBySlide.delete(slideIndex);
                  if (state.drawn.delete(slideIndex)) {
                    stage.dataset.drawnSlides = String(state.drawn.size);
                  }
                  state.lastSelectedSlideIndex = slideIndex;
                  state.lastSelectedSlideBlank = true;
                  state.onDisplayChange?.({ selectedSlideIndex: slideIndex, blank: true });
                };
                const handleSuccessDrawResult = (result: LiveStageDrawResult | undefined) => {
                  if (isValidCompletedDrawReceipt(result)) {
                    recordPhysicalKitDraw(result);
                    if (!cameraFollow && state.lastSelectedSlideIndex !== slideIndex) return;
                    if (!syncKitDisplay(result)) {
                      state.lastSelectedSlideIndex = slideIndex;
                      state.lastSelectedSlideBlank = !isKitSlideCurrent(slideIndex);
                      state.onDisplayChange?.({ selectedSlideIndex: slideIndex, blank: state.lastSelectedSlideBlank });
                    }
                    return;
                  }
                  if (isValidCanceledReceipt(result, expectedSlide)) {
                    slideCancelled = true;
                    if (state.kitRenderedReceiptBySlide.get(slideIndex) === receiptKey) {
                      state.kitRenderedReceiptBySlide.delete(slideIndex);
                      state.kitDrawnSlides.delete(slideIndex);
                    }
                    syncKitDisplay(result as { selectedSlide?: unknown; selectedSlideBlank?: unknown });
                    return;
                  }
                  // Reject invalid/contradictory completion receipt BEFORE syncing display:
                  // clear any temporary `firstChunk` physical state and restore the static cover.
                  purgeTempDrawStateAndCover();
                };
                const recordPhysicalKitDraw = (result: LiveStageDrawResult | undefined) => {
                  if (!signal.aborted && isValidCompletedDrawReceipt(result)) {
                    state.kitDrawnSlides.add(slideIndex);
                    state.kitRenderedReceiptBySlide.set(slideIndex, receiptKey);
                  }
                };
                const drawId = crypto.randomUUID();
                // Only mount an opaque static cover before Kit mutates when overwriting an already-drawn
                // slide (to hide `shape.delete()`) or recovering from a blank/failed slide. Brand-new
                // slides stay directly inside the live PowerPoint editor so the user watches each slide
                // arrive and draw chunk-by-chunk with `focusAttention` instead of flashing a static PNG.
                const cameraFollow = state.camera?.mode !== "paused" && (!state.orderedCamera || viewedSlides.size === 0);
                const cover = state.kitDrawnSlides.has(slideIndex) || state.dirtySlides.has(slideIndex) ||
                  state.lastSelectedSlideBlank === true;
                const needsStaticCover = cover && (cameraFollow || state.lastSelectedSlideIndex === slideIndex);
                const pace = isMotionReduced(stage) ? "instant" :
                  !state.firstFrameWritten || [...state.desired].some(([index, queued]) => index !== slideIndex &&
                    state.attempted.get(index) !== queued.fingerprint) ? "compressed" : "full";
                state.inFlightSlide = { slideIndex, receiptKey, drawId, frameId: item.frameId, needsStaticCover, cameraFollow };
                state.dirtySlides.add(slideIndex);
                try {
                  const raw = await editor.command(session.sessionId, {
                    id: crypto.randomUUID(),
                    method: "stage.drawSlide",
                    slide: expectedSlide,
                    drawId,
                    svg: item.svg,
                    pace,
                    cover,
                    ...(state.camera && { camera: { follow: cameraFollow } }),
                    ...(item.assets ? { assets: item.assets } : {}),
                  });
                  if (isLiveStageEnvelope(raw)) {
                    if (raw.ok) {
                      drawResult = raw.result;
                      handleSuccessDrawResult(drawResult);
                    } else {
                      // Synchronize Kit's physical selection/blank/cleared state BEFORE revision fencing.
                      // `syncKitDisplay` checks `isKitSlideCurrent(selectedSlideIndex)` so stale physical
                      // content can never lift an active cover even on a current-revision pre-check failure.
                      invalidateDrawnIfCleared(raw.error);
                      syncKitDisplay(raw.error);
                      const code = isLiveStageErrorCode(raw.error?.code) ? raw.error.code : liveStageErrorCodes.sessionClosed;
                      quotaRejected = code === liveStageErrorCodes.quotaExceeded && Boolean(raw.error?.key);
                      const kind = quotaRejected ? "slide" : classifyLiveStageCode(code);
                      if (kind === "cancelled") {
                        slideCancelled = true;
                      } else if (kind === "slide") {
                        // Fence superseded/evicted slide failures BEFORE recording state or warnings.
                        if (!receiptStillCurrent()) continue;
                        slideFailureMessage = raw.error?.message || "Slide could not be drawn";
                        slideFailureMeta = extractFailureMeta(raw.error, slideFailureMessage);
                      } else {
                        throw new Error(`${code}: ${raw.error?.message ?? "Live stage session error"}`);
                      }
                    }
                  } else {
                    drawResult = raw as LiveStageDrawResult | undefined;
                    handleSuccessDrawResult(drawResult);
                  }
                } catch (error) {
                  if (signal.aborted) return;
                  invalidateDrawnIfCleared(error as { slideCleared?: unknown; selectedSlide?: unknown; selectedSlideBlank?: unknown });
                  syncKitDisplay(error as { selectedSlide?: unknown; selectedSlideBlank?: unknown });
                  const classified = classifyLiveStageError(error);
                  if (classified.kind === "cancelled") {
                    slideCancelled = true;
                  } else if (classified.kind === "slide") {
                    if (!receiptStillCurrent()) continue;
                    slideFailureMessage = classified.message;
                    slideFailureMeta = extractFailureMeta(
                      error as {
                        selectedSlide?: unknown;
                        selectedSlideBlank?: unknown;
                        untouched?: unknown;
                        coverAckTimeout?: unknown;
                        staticPreviewFallback?: unknown;
                      },
                      slideFailureMessage,
                    );
                  } else {
                    throw error;
                  }
                } finally {
                  if (state.inFlightSlide?.receiptKey === receiptKey) {
                    state.inFlightSlide = undefined;
                  }
                  state.onCoverAckSettled?.(drawId);
                }
                if (signal.aborted) return;
                if (slideCancelled || isValidCanceledReceipt(drawResult, expectedSlide)) {
                  // If cancelled while the stage is still alive (e.g. in-flight evicted slide),
                  // ensure any partial native objects are cleared and continue drawing remaining slides.
                  if (!state.snapshot.has(slideIndex)) {
                    state.pendingClears.add(slideIndex);
                  }
                  continue;
                }

                // Validate receipt against the live snapshot by {epoch, revision, slideIndex, fingerprint}.
                // Evicted or superseded in-flight receipts MUST NOT mutate stage state or warnings;
                // if evicted (not replaced), schedule stage.clearSlide to remove already-written objects.
                if (!receiptStillCurrent()) {
                  if (!state.snapshot.has(slideIndex)) {
                    state.pendingClears.add(slideIndex);
                  }
                  continue;
                }

                const invalidReceipt = !drawResult || !isValidCompletedDrawReceipt(drawResult);
                // Cover/asset safety failures retain their existing static fallback behavior.
                const retryableDraw = !quotaRejected && (slideFailureMessage !== undefined || invalidReceipt) &&
                  !slideFailureMeta?.coverAckTimeout && !slideFailureMeta?.staticPreviewFallback;
                if (retryableDraw && retriedDraws.get(slideIndex) !== receiptKey) {
                  retriedDraws.set(slideIndex, receiptKey);
                  await new Promise<void>(resolve => setTimeout(resolve, 300));
                  break;
                }
                if (slideFailureMessage !== undefined || invalidReceipt) {
                  if (state.recovering && !quotaRejected) {
                    throw new Error(`${liveStageErrorCodes.sessionClosed}: Recovery could not replay a slide`);
                  }
                  if (retryableDraw) {
                    state.onFrameOmitted?.({ seq: item.frameId ?? receiptKey, key: `slide:${slideIndex}`, code: liveStageErrorCodes.slideError });
                  }
                  if (quotaRejected) {
                    state.onFrameOmitted?.({ seq: item.frameId ?? receiptKey, key: `slide:${slideIndex}`, code: liveStageErrorCodes.quotaExceeded });
                  }
                }
                state.attempted.set(slideIndex, fingerprint);
                if (state.desired.get(slideIndex)?.receiptKey === receiptKey) {
                  state.desired.delete(slideIndex);
                }

                if (slideFailureMessage !== undefined) {
                  // Failed slides are recorded as attempted (never as drawn) and surface a page-level warning.
                  if (slideFailureMeta) {
                    state.onSlideFailure?.(slideIndex, slideFailureMessage, item.revision, slideFailureMeta);
                  } else {
                    state.onSlideFailure?.(slideIndex, slideFailureMessage, item.revision);
                  }
                  continue;
                }

                // Require a valid slide-matched, non-blank draw receipt before counting the slide as drawn or clearing warnings.
                if (!drawResult || !isValidCompletedDrawReceipt(drawResult)) {
                  state.onSlideFailure?.(slideIndex, "Invalid slide draw receipt", item.revision);
                  continue;
                }

                state.drawn.set(slideIndex, fingerprint);
                state.placeholderSlides.delete(slideIndex);
                if (cameraFollow && state.lastSelectedSlideIndex === slideIndex) {
                  state.liveFocus = slideIndex;
                  state.stage.dataset.liveStageCameraSlide = String(slideIndex + 1);
                  if (state.orderedCamera) {
                    viewedSlides.add(slideIndex);
                    viewedAt = performance.now();
                  }
                }
                stage.dataset.drawnSlides = String(state.drawn.size);
                revealFirstNativeFrame();
                if (drawResult.partial && drawResult.missingAssets?.length) {
                  state.onSlideWarning?.(slideIndex, drawResult.missingAssets, item.revision);
                } else {
                  state.onSlideSuccess?.(slideIndex, item.revision);
                }
              }
            }
          };
          const unsubscribeStageProgress = editor.onEvent(event => {
            if (
              signal.aborted ||
              liveStage !== state ||
              event.sessionId !== session.sessionId ||
              event.type !== "stageProgress"
            ) {
              return;
            }
            const inFlight = state.inFlightSlide;
            if (!inFlight || inFlight.drawId !== event.drawId || inFlight.slideIndex !== event.slide - 1) {
              return;
            }
            if (event.phase === "preparing") {
              if (state.snapshot.get(inFlight.slideIndex)?.receiptKey !== inFlight.receiptKey) {
                // Newer revision (or eviction) already superseded this draw BEFORE `preparing` arrived:
                // cancel immediately so Main releases the pending ACK instead of waiting for timeout.
                void editor.command(session.sessionId, { id: crypto.randomUUID(), method: "stage.cancel" }).catch(() => {});
                return;
              }
              if (!inFlight.needsStaticCover) {
                inFlight.awaitingCoverAck = false;
                void editor.command(session.sessionId, {
                  id: crypto.randomUUID(),
                  method: "stage.ackCover",
                  drawId: event.drawId,
                }).catch(() => {});
                return;
              }
              inFlight.awaitingCoverAck = true;
              // Pre-check passed; prepare static cover image while keeping previous Kit frame visible,
              // then acknowledge only after the cover `<img>` is committed & decoded in DOM.
              state.onDisplayChange?.({
                selectedSlideIndex: inFlight.slideIndex,
                blank: true,
                preparing: true,
                ackId: event.drawId,
                ...(inFlight.frameId ? { ackFrameId: inFlight.frameId } : {}),
              });
              if (!state.deferCoverAck) {
                inFlight.awaitingCoverAck = false;
                void editor.command(session.sessionId, {
                  id: crypto.randomUUID(),
                  method: "stage.ackCover",
                  drawId: event.drawId,
                }).catch(() => {});
              }
              return;
            }
            if (event.phase === "selected") {
              inFlight.awaitingCoverAck = false;
              // Kit switched to and cleared `inFlight.slideIndex` before chunk 1 committed: invalidate
              // prior physical draw state; only raise the static cover when protecting a redraw/blank
              // recovery so brand-new slides stay directly visible inside the live PowerPoint editor.
              state.kitDrawnSlides.delete(inFlight.slideIndex);
              state.kitRenderedReceiptBySlide.delete(inFlight.slideIndex);
              state.lastSelectedSlideIndex = inFlight.slideIndex;
              if (!inFlight.needsStaticCover) {
                return;
              }
              state.lastSelectedSlideBlank = true;
              // Only attach `drawId` when this `selected` event is still for the current snapshot revision
              // (matching `firstChunk`), so a stale superseded draw's `selected` never tears down a
              // decoded cover while a newer revision is already queued (R57 P2-1).
              const isCurrentRevision = state.snapshot.get(inFlight.slideIndex)?.receiptKey === inFlight.receiptKey;
              state.onDisplayChange?.({
                selectedSlideIndex: inFlight.slideIndex,
                blank: true,
                ...(isCurrentRevision ? { drawId: event.drawId } : {}),
              });
              return;
            }
            // `firstChunk` (default): ONLY lift the cover for the exact current slide & revision once Kit committed chunk 1.
            if (state.snapshot.get(inFlight.slideIndex)?.receiptKey !== inFlight.receiptKey) {
              return;
            }
            state.kitRenderedReceiptBySlide.set(inFlight.slideIndex, inFlight.receiptKey);
            if ((!inFlight.cameraFollow || state.camera?.mode === "paused") &&
                state.lastSelectedSlideIndex !== inFlight.slideIndex) return;
            state.lastSelectedSlideIndex = inFlight.slideIndex;
            state.lastSelectedSlideBlank = false;
            state.onDisplayChange?.({ selectedSlideIndex: inFlight.slideIndex, blank: false, drawId: event.drawId });
            revealFirstNativeFrame();
          });
          let finish!: () => void;
          const stopped = new Promise<void>(resolve => { finish = resolve; });
          const onAbort = () => {
            state.wake?.();
            finish();
          };
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            await Promise.race([stopped, sessionFailure, drawLoop()]);
          } finally {
            unsubscribeStageProgress();
            signal.removeEventListener("abort", onAbort);
            state.activeSessionId = undefined;
          }
        },
        attachmentEditorOpenTimeoutMs,
        () => {
          if (!editor.cancelLiveStageOpen) return;
          state.cancelOpenPromise ??= Promise.resolve()
            .then(() => editor.cancelLiveStageOpen!(openRequestId))
            .catch(() => {});
          return state.cancelOpenPromise;
        },
        handleSessionFailure,
      ).catch(handleSessionFailure);
      liveStageFinished = previousFinish.then(() => runStage);
      await runStage;
    });
  }

  async function replayDemo(session: KitViewSession, stage: HTMLElement, signal: AbortSignal) {
    for (const entry of await loadNexaEdgeOps()) {
      signal.throwIfAborted();
      const { op, slide, seq, shape, background } = entry;
      if ((op !== "slide.begin" && op !== "shape.add") || !slide) continue;
      const digest = shape?.kind === "picture" && shape.imageRef?.digest;
      const image = digest ? await readNexaEdgeImage(digest) : undefined;
      signal.throwIfAborted();
      await editor!.command(session.sessionId, { id: crypto.randomUUID(), method: "demo.step", slide, seq, shape,
        background: typeof background === "string" ? background : undefined, image });
      await new Promise(resolve => setTimeout(resolve, 35));
    }
    signal.throwIfAborted();
    stage.dataset.replayComplete = "true";
  }

  function showDemo(startedAt: string | null) {
    if (demo?.startedAt === startedAt || !element || !editor?.openDemo) return;
    stopDemo();
    const stage = element.ownerDocument.createElement("div");
    stage.className = "shell-live-deck";
    stage.dataset.testid = "shell-live-deck";
    const frame = element.ownerDocument.createElement("div");
    frame.className = "shell-live-deck-frame";
    const lock = element.ownerDocument.createElement("div");
    lock.className = "shell-live-deck-lock";
    frame.append(lock);
    stage.append(frame);
    element.append(stage);
    const stop = new AbortController();
    const signal = stop.signal;
    demo = { startedAt, stage, stop };
    // Desktop allows a single recording session. Wait for its close, including
    // when the previous open is still pending, before starting the next one.
    demoFinished = demoFinished.then(async () => {
      if (signal.aborted) return;
      await withScratchEditor(frame, editor.openDemo!(), "NexaEdge AI Fabric", signal, async session => {
        let finish!: () => void;
        const stopped = new Promise<void>(resolve => { finish = resolve; });
        signal.addEventListener("abort", finish, { once: true });
        try {
          // Keep a completed recording visible. On cancel, close the session
          // even if an IPC command is still waiting on the removed frame.
          await Promise.race([stopped, replayDemo(session, stage, signal).then(() => stopped)]);
        } finally {
          signal.removeEventListener("abort", finish);
        }
      });
    }).catch(error => { if (!stop.signal.aborted) options.onError(String(error)); });
  }

  function fail(view: View, reason: unknown) {
    if (views.get(view.file.id) !== view) return;
    if (active === view) finishHandoffLiveStage();
    view.ready = false;
    view.selection = null;
    if (active === view) for (const listener of selectionListeners) listener(null);
    const failure = describeFailure("open", reason);
    for (const listener of failureListeners) listener(view.file.id, failure);
    if (!failureListeners.size) options.onError(failure.detail);
  }
  function ready(view: View) {
    if (view.ready) return;
    view.ready = true;
    for (const listener of failureListeners) listener(view.file.id, null);
  }
  async function syncToolbar(view: View) {
    if (!editor || !view.ready || !view.session || view.changingToolbar) return;
    view.changingToolbar = true;
    try {
      while (views.get(view.file.id) === view) {
        const mode = view.toolbar;
        const language = canvasLocaleTag() ?? "en-US";
        if (view.appliedLanguage !== language) {
          await editor.command(view.session.sessionId, { method: "setLanguage", language, id: crypto.randomUUID() });
          view.appliedLanguage = language;
        } else if (view.toolbar !== view.appliedToolbar) {
          await editor.command(view.session.sessionId, { method: "setToolbar", mode, id: crypto.randomUUID() });
          view.appliedToolbar = mode;
        } else break;
        view.selection = null;
        view.revision = -1;
        if (active === view) for (const listener of selectionListeners) listener(null);
      }
    } catch (error) {
      if (views.get(view.file.id) === view) options.onError(String(error));
    } finally { view.changingToolbar = false; }
  }
  function refresh(view: View) {
    const session = view.session;
    if (view.refreshing || !view.ready || !session || !editor || !view.refreshPending) return view.refreshing;
    if (view.refreshPending === "clean" && view.dirty) {
      view.refreshPending = undefined;
      return;
    }
    view.refreshing = (async () => {
      while (view.refreshPending && views.get(view.file.id) === view && view.ready) {
        const mode = view.refreshPending;
        view.refreshPending = undefined;
        if (mode === "clean" && view.dirty) continue;
        if (mode === "clean") await editor.importDisk(session.sessionId, { whenClean: true });
        else await editor.importDisk(session.sessionId);
      }
    })().catch(error => {
      if (views.get(view.file.id) === view) options.onError(String(error));
    }).finally(() => {
      view.refreshing = undefined;
      return refresh(view);
    });
    return view.refreshing;
  }
  // ── Unified Kit Sheet & Kit Writer Live Stages ──────────────────────────────
  interface OfficeLiveStageState {
    taskId: string;
    kind: "sheet" | "doc";
    suite: "sheet" | "document";
    stageKey: string;
    prewarmPending?: boolean;
    recovering?: boolean;
    onFrameOmitted?: CanvasLiveWorkbookStage["onFrameOmitted"];
    camera?: CanvasLiveWorkbookStage["camera"];
    stage: HTMLDivElement;
    note: HTMLDivElement;
    noteText: HTMLSpanElement;
    noteActions: HTMLSpanElement;
    stop: AbortController;
    writeStop: AbortController;
    openRequestId?: string;
    activeSessionId?: string;
    cancelOpenPromise?: Promise<void>;
    failed: boolean;
    openingFinalText?: string;
    onRetry?: () => void;
    onClose?: () => void;
    onSessionFallback?: (info?: { recoverable?: boolean }) => void;
    onFirstFrame?: () => void;
    firstFrameWritten?: boolean;
    wake?: () => void;
    enqueuedSeq: number;
    onFallbackPainted?: CanvasLiveDocumentStage["onFallbackPainted"];
    // Sheet-specific bucketed queue (prevents multi-sheet tab thrashing).
    sheetPriority: Array<{ sequence: number; region: SheetRegionV2 }>;
    sheetBuckets: Map<number, Array<{ sequence: number; region: SheetRegionV2 }>>;
    activeSheetBucket?: number;
    // Document-specific ordered queue.
    docQueue: Array<{ sequence: number; op: DocStreamBlock; focus?: boolean }>;
    deferredPartials: Map<string, { sequence: number; op: Extract<DocStreamBlock, { kind: "block" }> }>;
    readySections: Set<number>;
    sectionCount: number;
    docFingerprints: Map<string, string>;
  }

  let officeLiveStage: OfficeLiveStageState | undefined;
  let handoffLiveStage: {
    fileId: string;
    dispose: () => void;
    stage?: HTMLElement;
    timer: ReturnType<typeof setTimeout>;
    complete: () => void;
    position?: Promise<LiveStageViewPosition | null>;
    revealing?: boolean;
  } | undefined;

  function isMotionReduced(node: HTMLElement): boolean {
    if (node.closest(".dx-reduced")) return true;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
    return false;
  }

  function updateOfficeBanner(
    state: OfficeLiveStageState,
    opts: {
      statusText: string;
      openingFinalText?: string;
      failureText?: string;
      retryLabel?: string;
      closeLabel?: string;
      onRetry?: () => void;
      onClose?: () => void;
    },
  ) {
    state.openingFinalText = opts.openingFinalText;
    state.onRetry = opts.onRetry;
    state.onClose = opts.onClose;
    state.failed = Boolean(opts.failureText);
    const doc = state.stage.ownerDocument;
    if (opts.failureText) {
      state.note.classList.add("shell-live-stage-note--error");
      state.note.setAttribute("role", "alert");
      state.noteText.textContent = opts.failureText;
      state.noteActions.replaceChildren();
      if (opts.onRetry) {
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "dx-btn";
        retryBtn.dataset.act = "live-stage-retry";
        retryBtn.textContent = opts.retryLabel ?? "Retry";
        retryBtn.addEventListener("click", () => state.onRetry?.());
        state.noteActions.append(retryBtn);
      }
      if (opts.onClose) {
        const closeBtn = doc.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "dx-btn";
        closeBtn.dataset.act = "live-stage-close";
        closeBtn.textContent = opts.closeLabel ?? "Close";
        closeBtn.addEventListener("click", () => state.onClose?.());
        state.noteActions.append(closeBtn);
      }
    } else {
      state.note.classList.remove("shell-live-stage-note--error");
      state.note.setAttribute("role", "status");
      state.noteText.textContent = opts.statusText;
      state.noteActions.replaceChildren();
    }
  }

  function teardownOfficeLiveStage(target: OfficeLiveStageState) {
    if (target.activeSessionId && editor) {
      void editor.command(target.activeSessionId, { id: crypto.randomUUID(), method: "stage.cancel" }).catch(() => {});
    } else if (target.openRequestId && editor?.cancelLiveStageOpen) {
      target.cancelOpenPromise ??= Promise.resolve()
        .then(() => editor.cancelLiveStageOpen!(target.openRequestId!))
        .catch(() => {});
      const cancelPromise = target.cancelOpenPromise;
      liveStageFinished = liveStageFinished.then(() => cancelPromise);
    }
    target.writeStop.abort();
    target.stop.abort();
    target.wake?.();
    target.stage.remove();
  }

  function stopOfficeLiveStage() {
    if (!officeLiveStage) return;
    const current = officeLiveStage;
    officeLiveStage = undefined;
    teardownOfficeLiveStage(current);
  }

  function finishHandoffLiveStage() {
    if (!handoffLiveStage) return;
    const current = handoffLiveStage;
    handoffLiveStage = undefined;
    clearTimeout(current.timer);
    current.dispose();
    const session = views.get(current.fileId)?.session;
    if (session) frames?.setPending(session.sessionId, false);
  }

  function beginHandoffLiveStage(file: FileMeta, metadata: CanvasShowOptions["liveStageHandoff"]) {
    if (handoffLiveStage?.fileId === file.id) return;
    finishHandoffLiveStage();
    let stage: HTMLElement | undefined;
    let note: HTMLElement | undefined;
    let sourceSession: string | undefined;
    let dispose = () => {};
    const office = officeLiveStage;
    const deck = liveStage;
    if (metadata && office && !office.failed && office.taskId === metadata.taskId && office.firstFrameWritten &&
        ((file.type === "sheet" && office.kind === "sheet") || (file.type === "doc" && office.kind === "doc"))) {
      officeLiveStage = undefined;
      office.writeStop.abort();
      office.wake?.();
      stage = office.stage;
      sourceSession = office.activeSessionId;
      note = office.noteText;
      office.noteActions.replaceChildren();
      dispose = () => teardownOfficeLiveStage(office);
    } else if (metadata && deck && deck.taskId === metadata.taskId && deck.firstFrameWritten && file.type === "slides") {
      liveStage = undefined;
      deck.handingOff = true;
      deck.wake?.();
      stage = deck.stage;
      sourceSession = deck.activeSessionId;
      note = deck.note;
      dispose = () => teardownPresentationLiveStage(deck);
    }
    stopOfficeLiveStage();
    stopPresentationLiveStage();
    if (!metadata || !element) return;
    if (stage) stage.dataset.liveStageHandoff = "true";
    if (note) note.textContent = metadata.openingText;
    const trace = liveStageTraceFor(element.ownerDocument);
    trace.mark(metadata.taskId, "handoff.start");
    const timer = setTimeout(() => {
      if (note) note.textContent = metadata.stillOpeningText;
    }, 10_000);
    const position = sourceSession && editor ? editor.command(sourceSession, {
      id: crypto.randomUUID(), method: "stage.captureCamera",
    }).then(value => value as LiveStageViewPosition | null, () => null) : undefined;
    handoffLiveStage = { fileId: file.id, stage, position, timer, dispose, complete: () => {
      trace.mark(metadata.taskId, "handoff.done");
      metadata.onReady();
    } };
  }

  async function revealFinalFile(view: View) {
    const handoff = handoffLiveStage;
    if (!handoff || handoff.fileId !== view.file.id || handoff.revealing || !view.session || !element) return;
    handoff.revealing = true;
    const sessionId = view.session.sessionId;
    const position = await handoff.position;
    await view.refreshing;
    if (handoffLiveStage !== handoff) return;
    if (position && editor) {
      await editor.command(sessionId, { id: crypto.randomUUID(), method: "view.restoreCamera", position }).catch(() => {});
      if (handoffLiveStage !== handoff) return;
    }
    frames?.setPending(sessionId, false);
    if (handoff.stage) handoff.stage.dataset.liveStageHandoff = "leaving";
    const complete = () => {
      if (handoffLiveStage !== handoff) return;
      finishHandoffLiveStage();
      handoff.complete();
    };
    clearTimeout(handoff.timer);
    if (!handoff.stage || isMotionReduced(element)) complete();
    else handoff.timer = setTimeout(complete, 200);
  }

  function enqueueSheetRegions(
    state: OfficeLiveStageState,
    regions: ReadonlyArray<{ sequence: number; region: SheetRegionV2 }>,
  ) {
    let added = false;
    let start = 0;
    let end = regions.length;
    while (start < end) {
      const middle = (start + end) >>> 1;
      if (regions[middle]!.sequence <= state.enqueuedSeq) start = middle + 1;
      else end = middle;
    }
    for (let i = start; i < regions.length; i++) {
      const entry = regions[i]!;
      state.enqueuedSeq = entry.sequence;
      added = true;
      if (entry.region.kind === "reset") {
        state.sheetPriority.length = 0;
        state.sheetBuckets.clear();
        state.activeSheetBucket = undefined;
      }
      if (entry.region.kind === "reset" || entry.region.kind === "workbook_meta" || entry.region.kind === "header") {
        state.sheetPriority.push(entry);
      } else {
        const idx = entry.region.index;
        let bucket = state.sheetBuckets.get(idx);
        if (!bucket) {
          bucket = [];
          state.sheetBuckets.set(idx, bucket);
        }
        bucket.push(entry);
      }
    }
    if (added) state.wake?.();
  }

  function nextSheetItem(state: OfficeLiveStageState): { item: { sequence: number; region: SheetRegionV2 }; pending: number } | null {
    const countPending = () => {
      let n = state.sheetPriority.length;
      for (const bucket of state.sheetBuckets.values()) n += bucket.length;
      return n;
    };
    if (state.sheetPriority.length > 0) {
      const first = state.sheetPriority[0]!.region;
      if (first.kind === "reset" && first.reason === "fallback" && state.firstFrameWritten &&
          !state.sheetPriority.some(({ region }) => region.kind === "header") && state.sheetBuckets.size === 0) return null;
      const item = state.sheetPriority.shift()!;
      return { item, pending: countPending() };
    }
    const idx = state.activeSheetBucket !== undefined && state.sheetBuckets.has(state.activeSheetBucket)
      ? state.activeSheetBucket : Math.min(...state.sheetBuckets.keys());
    const bucket = state.sheetBuckets.get(idx);
    if (!bucket?.length) return null;
    state.activeSheetBucket = idx;
    const first = bucket.shift()!;
    const region = first.region;
    let item = first;
    if (region.kind === "rows" && !region.isTotalsRow) {
      const rows = region.rows.slice();
      while (bucket.length) {
        const next = bucket[0]!.region;
        if (next.kind !== "rows" || next.index !== idx || next.isTotalsRow || next.sheet !== region.sheet ||
            next.start !== region.start + rows.length || rows.length + next.rows.length > 64) break;
        rows.push(...next.rows);
        bucket.shift();
      }
      item = { ...first, region: { ...region, rows } };
    }
    if (!bucket.length) state.sheetBuckets.delete(idx);
    return { item, pending: countPending() };
  }

  function enqueueDocBlocks(
    state: OfficeLiveStageState,
    blocks: ReadonlyArray<{ sequence: number; key?: string; op: DocStreamBlock }>,
  ) {
    let added = false;
    for (const entry of blocks) {
      if (entry.key === undefined && entry.sequence <= state.enqueuedSeq) continue;
      if (entry.key === undefined) state.enqueuedSeq = entry.sequence;
      if (entry.op.kind === "reset") {
        state.docFingerprints.clear();
        state.deferredPartials.clear();
        state.readySections.clear();
        state.sectionCount = 0;
        state.docQueue.length = 0;
      } else {
        const id = entry.op.kind === "meta" ? "meta" : `block:${entry.op.blockId}`;
        const fingerprint = JSON.stringify(entry.op);
        if (state.docFingerprints.get(id) === fingerprint) continue;
        state.docFingerprints.set(id, fingerprint);
        const pending = state.docQueue.findIndex(({ op }) => op.kind === "meta" ? id === "meta" :
          op.kind === "block" && id === `block:${op.blockId}`);
        if (pending !== -1) state.docQueue.splice(pending, 1);
      }
      if (entry.op.kind === "meta") state.sectionCount = entry.op.outline?.length ?? 0;
      if (entry.op.kind === "block" && state.sectionCount) {
        const op = entry.op;
        const section = Math.floor(op.index / 1000);
        const focus = () => {
          let index = 0;
          while (index < state.sectionCount - 1 && state.readySections.has(index)) index++;
          return index;
        };
        state.deferredPartials.delete(op.blockId);
        if (op.partial && section > focus()) {
          state.deferredPartials.set(op.blockId, { sequence: entry.sequence, op });
          continue;
        }
        state.docQueue.push({ ...entry, focus: section <= focus() });
        if (!op.partial && op.index % 1000 !== 0) state.readySections.add(section);
        for (const [id, pending] of state.deferredPartials) {
          if (Math.floor(pending.op.index / 1000) > focus()) continue;
          state.docQueue.push(pending);
          state.deferredPartials.delete(id);
        }
      } else state.docQueue.push(entry);
      added = true;
    }
    if (added) state.wake?.();
  }

  function startOfficeLiveStage(
    kind: "sheet" | "doc",
    stageKey: string,
    title: string,
    bannerOpts: {
      taskId: string;
      prewarm?: boolean;
      recovering?: boolean;
      onFrameOmitted?: CanvasLiveWorkbookStage["onFrameOmitted"];
      camera?: CanvasLiveWorkbookStage["camera"];
      statusText: string;
      openingFinalText?: string;
      failureText?: string;
      retryLabel?: string;
      closeLabel?: string;
      onRetry?: () => void;
      onClose?: () => void;
      onSessionFallback?: (info?: { recoverable?: boolean }) => void;
      onFirstFrame?: () => void;
      onFallbackPainted?: CanvasLiveDocumentStage["onFallbackPainted"];
    },
    seed: (state: OfficeLiveStageState) => void,
  ) {
    if (!element || !editor?.openLiveStage) return;
    display();
    stopDemo();
    stopLiveStage();
    if (stuckLiveStageCleanup && stuckLiveStageCleanup === liveStageFinished) {
      bannerOpts.onSessionFallback?.({ recoverable: true });
      return;
    }
    const suite = kind === "sheet" ? "sheet" : "document";
    const doc = element.ownerDocument;
    const stage = doc.createElement("div");
    stage.className = "shell-live-deck";
    installPrewarm(stage, bannerOpts.prewarm || bannerOpts.recovering);
    stage.dataset.stageKind = kind;
    stage.dataset.testid = kind === "sheet" ? "shell-live-sheet" : "shell-live-doc";
    stage.dataset.liveStageTask = stageKey;

    const note = doc.createElement("div");
    note.className = "shell-live-stage-note";
    note.setAttribute("role", "status");
    const noteText = doc.createElement("span");
    noteText.className = "shell-live-stage-note-text";
    const noteActions = doc.createElement("span");
    noteActions.className = "shell-live-stage-note-actions";
    note.append(noteText, noteActions);

    const frame = doc.createElement("div");
    frame.className = "shell-live-deck-frame";
    const lock = doc.createElement("div");
    lock.className = "shell-live-stage-lock";
    lock.setAttribute("aria-hidden", "true");
    lock.dataset.testid = "shell-live-stage-lock";
    frame.append(lock);
    stage.append(note, frame);
    element.append(stage);

    const stop = new AbortController();
    const writeStop = new AbortController();
    const openRequestId = crypto.randomUUID();
    const trace = liveStageTraceFor(doc);
    const state: OfficeLiveStageState = {
      taskId: bannerOpts.taskId,
      kind,
      suite,
      stageKey,
      prewarmPending: bannerOpts.prewarm,
      recovering: bannerOpts.recovering,
      onFrameOmitted: bannerOpts.onFrameOmitted,
      camera: bannerOpts.camera,
      stage,
      note,
      noteText,
      noteActions,
      stop,
      writeStop,
      failed: false,
      onSessionFallback: bannerOpts.onSessionFallback,
      onFirstFrame: bannerOpts.onFirstFrame,
      onFallbackPainted: bannerOpts.onFallbackPainted,
      enqueuedSeq: 0,
      sheetPriority: [],
      sheetBuckets: new Map(),
      docQueue: [],
      deferredPartials: new Map(),
      readySections: new Set(),
      sectionCount: 0,
      docFingerprints: new Map(),
    };
    updateOfficeBanner(state, bannerOpts);
    seed(state);
    officeLiveStage = state;

    const previousFinish = liveStageFinished;
    const handleFailure = (error: unknown) => {
      if (stop.signal.aborted) return;
      const classified = classifyLiveStageError(error);
      if (classified.kind === "cancelled") return;
      if (officeLiveStage === state) {
        stopOfficeLiveStage();
      }
      if (state.prewarmPending) {
        prewarmFailedTask = state.taskId;
        return;
      }
      if (state.onSessionFallback) state.onSessionFallback({ recoverable: false });
      else options.onError(classified.message);
    };

    const runStage = (async () => {
      try {
        await Promise.race([
          previousFinish.catch(() => {}),
          new Promise<void>(resolve => setTimeout(resolve, liveStageCleanupTimeoutMs)),
        ]);
        if (stop.signal.aborted) return;
        state.openRequestId = openRequestId;
        trace.mark(state.taskId, "prewarm.requested");
        await withScratchEditor(
          frame,
          editor.openLiveStage!({ requestId: openRequestId, suite }),
          title,
          stop.signal,
          async (session, sessionFailure) => {
            trace.mark(state.taskId, "prewarm.ready");
            state.openRequestId = undefined;
            state.activeSessionId = session.sessionId;
            if (state.recovering) await assertScratchSnapshot(session.sessionId, suite);
            let appliedFrame = false;
            let docFallbackSequence: number | undefined;
            const recordFirstFrame = () => {
              appliedFrame = true;
              if (state.recovering) return;
              if (state.firstFrameWritten) return;
              state.firstFrameWritten = true;
              revealPrewarm(state.stage);
              trace.mark(state.taskId, "first_native_frame");
              state.onFirstFrame?.();
            };
            const drain = async () => {
              let cameraPosition: string | undefined;
              while (!stop.signal.aborted && !writeStop.signal.aborted) {
                const camera = state.camera;
                const target = kind === "doc"
                  ? camera?.mode === "paused" && "inspectingSection" in camera && typeof camera.inspectingSection === "number"
                    ? camera.inspectingSection : undefined
                  : camera?.mode === "paused" ? camera.inspectingSheet : camera?.sheet;
                const nextPosition = `${camera?.mode ?? ""}:${target ?? ""}`;
                if (nextPosition !== cameraPosition && state.firstFrameWritten && (target !== undefined ||
                    (kind === "doc" && cameraPosition?.startsWith("paused:") && camera?.mode === "following"))) {
                  cameraPosition = nextPosition;
                  await editor.command(session.sessionId, { id: crypto.randomUUID(), method: "stage.camera",
                    ...(target !== undefined && (kind === "doc" ? { section: target } : { sheet: target })) });
                  if (stop.signal.aborted || writeStop.signal.aborted) break;
                } else if (state.firstFrameWritten) cameraPosition = nextPosition;
                if (kind === "sheet") {
                  const next = nextSheetItem(state);
                  if (!next) {
                    if (state.recovering && appliedFrame) { state.recovering = false; recordFirstFrame(); }
                    await new Promise<void>(resolve => {
                      state.wake = () => { state.wake = undefined; resolve(); };
                    });
                    continue;
                  }
                  const envelope = await applyOfficeFrame(state, session.sessionId, next.item.sequence,
                    "index" in next.item.region ? `sheet:${next.item.region.index}` : next.item.region.kind,
                    next.item.region.kind === "reset" ? {
                      id: crypto.randomUUID(), method: "stage.reset", suite: "sheet",
                      reason: next.item.region.reason ?? "retry",
                    } : {
                    id: crypto.randomUUID(),
                    method: "stage.applySheetRegion",
                    region: next.item.region,
                    ...(state.camera && { camera: { follow: state.camera.mode === "following" &&
                      ("index" in next.item.region ? next.item.region.index === (state.camera.sheet ?? 0) : state.camera.sheet === undefined) } }),
                  });
                  if (stop.signal.aborted || writeStop.signal.aborted) break;
                  if (isLiveStageEnvelope(envelope) && envelope.ok &&
                      next.item.region.kind !== "reset" && next.item.region.kind !== "sheet_done") {
                    recordFirstFrame();
                  }
                  if (isLiveStageEnvelope(envelope) && !envelope.ok) {
                    const code = envelope.error.code;
                    if (next.item.region.kind === "reset" || code === liveStageErrorCodes.sessionClosed || code === liveStageErrorCodes.timeout) {
                      throw Object.assign(new Error(`${code}: ${envelope.error.message}`), { code });
                    }
                  }
                  if (next.pending === 1 && next.item.region.kind === "rows" && !isMotionReduced(stage)) {
                    await new Promise<void>(resolve => setTimeout(resolve, 80));
                  }
                } else {
                  const pending = state.docQueue[0];
                  const waitForReplacement = pending?.op.kind === "reset" && pending.op.reason === "fallback" &&
                    !state.docQueue.some(({ op }) => op.kind === "block" || op.kind === "meta" && (op.title || op.subtitle));
                  const next = waitForReplacement ? undefined : state.docQueue.shift();
                  if (!next) {
                    if (state.recovering && appliedFrame) { state.recovering = false; recordFirstFrame(); }
                    await new Promise<void>(resolve => {
                      state.wake = () => { state.wake = undefined; resolve(); };
                    });
                    continue;
                  }
                  const envelope = await applyOfficeFrame(state, session.sessionId, next.sequence,
                    next.op.kind === "block" ? next.op.blockId : next.op.kind, next.op.kind === "reset" ? {
                      id: crypto.randomUUID(), method: "stage.reset", suite: "document", reason: next.op.reason ?? "retry",
                    } : {
                    id: crypto.randomUUID(),
                    method: "stage.applyDocBlock",
                    op: next.op.kind === "meta" ? { ...next.op, placeholderText: translate("shell.liveStage.placeholderText") } : next.op,
                    focus: next.focus !== false,
                    ...(state.camera && { camera: { follow: state.camera.mode === "following" } }),
                  });
                  if (stop.signal.aborted || writeStop.signal.aborted) break;
                  if (isLiveStageEnvelope(envelope) && envelope.ok) {
                    if (next.op.kind === "reset" && next.op.reason === "fallback") {
                      docFallbackSequence = next.sequence;
                    } else if (docFallbackSequence !== undefined &&
                      (next.op.kind === "block" || next.op.kind === "meta" && (next.op.title || next.op.subtitle))) {
                      state.onFallbackPainted?.(docFallbackSequence);
                      docFallbackSequence = undefined;
                    }
                  }
                  if (isLiveStageEnvelope(envelope) && envelope.ok && next.op.kind !== "reset") {
                    recordFirstFrame();
                  }
                  if (isLiveStageEnvelope(envelope) && !envelope.ok) {
                    const code = envelope.error.code;
                    if (next.op.kind === "reset" || code === liveStageErrorCodes.sessionClosed || code === liveStageErrorCodes.timeout) {
                      throw Object.assign(new Error(`${code}: ${envelope.error.message}`), { code });
                    }
                  }
                  const remaining = state.docQueue.length;
                  if (remaining > 0 && !isMotionReduced(stage) && !(next.op.kind === "block" && next.op.partial)) {
                    const pauseMs = Math.max(30, Math.min(120, Math.round(150 / Math.max(1, remaining))));
                    await new Promise<void>(resolve => setTimeout(resolve, pauseMs));
                  }
                }
              }
              // Keep the Kit iframe alive during handoff or failure inspection until `stop.signal` aborts.
              if (!stop.signal.aborted) {
                await new Promise<void>(resolve => {
                  stop.signal.addEventListener("abort", () => resolve(), { once: true });
                });
              }
            };
            await Promise.race([drain(), sessionFailure]);
          },
          attachmentEditorOpenTimeoutMs,
          () => {
            state.cancelOpenPromise ??= Promise.resolve()
              .then(() => editor?.cancelLiveStageOpen?.(openRequestId))
              .catch(() => {});
            return state.cancelOpenPromise;
          },
          error => handleFailure(error),
        );
      } catch (error) {
        handleFailure(error);
      }
    })();

    liveStageFinished = runStage.catch(() => {});
  }

  function showLiveWorkbookStage(next: CanvasLiveWorkbookStage | null) {
    if (!next || !element || !editor?.openLiveStage || (!next.prewarm && !next.regions.length)) {
      if (officeLiveStage?.kind === "sheet") stopOfficeLiveStage();
      return;
    }
    if (next.prewarm && prewarmFailedTask === next.taskId) return;
    const stageKey = `sheet|${next.taskId}|${next.attemptId ?? ""}`;
    if (officeLiveStage?.kind === "sheet" && (officeLiveStage.stageKey === stageKey ||
      (officeLiveStage.prewarmPending && officeLiveStage.taskId === next.taskId))) {
      if (next.prewarm) return;
      officeLiveStage.prewarmPending = false;
      officeLiveStage.stageKey = stageKey;
      officeLiveStage.stage.dataset.liveStageTask = stageKey;
      officeLiveStage.onFirstFrame = next.onFirstFrame;
      officeLiveStage.onFrameOmitted = next.onFrameOmitted;
      officeLiveStage.onSessionFallback = next.onSessionFallback;
      if (officeLiveStage.camera !== next.camera) {
        officeLiveStage.camera = next.camera;
        officeLiveStage.wake?.();
      }
      updateOfficeBanner(officeLiveStage, next);
      enqueueSheetRegions(officeLiveStage, next.regions);
      return;
    }
    startOfficeLiveStage("sheet", stageKey, translate("shell.liveStage.frame.workbook"), next,
      state => enqueueSheetRegions(state, next.regions));
  }

  function showLiveDocumentStage(next: CanvasLiveDocumentStage | null) {
    if (!next || !element || !editor?.openLiveStage || (!next.prewarm && !next.blocks.length)) {
      if (officeLiveStage?.kind === "doc") stopOfficeLiveStage();
      return;
    }
    if (next.prewarm && prewarmFailedTask === next.taskId) return;
    const stageKey = `doc|${next.taskId}|${next.attemptId ?? ""}`;
    if (officeLiveStage?.kind === "doc" && (officeLiveStage.stageKey === stageKey ||
      (officeLiveStage.prewarmPending && officeLiveStage.taskId === next.taskId))) {
      if (next.prewarm) return;
      officeLiveStage.prewarmPending = false;
      officeLiveStage.stageKey = stageKey;
      officeLiveStage.stage.dataset.liveStageTask = stageKey;
      officeLiveStage.onFirstFrame = next.onFirstFrame;
      officeLiveStage.onFallbackPainted = next.onFallbackPainted;
      officeLiveStage.onFrameOmitted = next.onFrameOmitted;
      officeLiveStage.onSessionFallback = next.onSessionFallback;
      if (officeLiveStage.camera !== next.camera) {
        officeLiveStage.camera = next.camera;
        officeLiveStage.wake?.();
      }
      updateOfficeBanner(officeLiveStage, next);
      enqueueDocBlocks(officeLiveStage, next.blocks);
      return;
    }
    startOfficeLiveStage("doc", stageKey, translate("shell.liveStage.frame.document"), next,
      state => enqueueDocBlocks(state, next.blocks));
  }

  function observe(event: KitViewEvent) {
    const view = sessions.get(event.sessionId);
    if (!view) return;
    if (event.sessionId === view.preview?.sessionId) {
      if (event.type === "failure") { clearPreview(view); if (active === view) display(view); options.onError(event.detail); }
      return;
    }
    if (event.type === "failure") { fail(view, event.detail); return; }
    if (event.type === "firstPaint") {
      view.painted = true;
      if (active === view) void revealFinalFile(view);
      return;
    }
    if (event.type === "state") {
      const firstState = !view.ready;
      ready(view);
      if (firstState) void syncToolbar(view);
      view.dirty = event.dirty;
      if (view.refreshPending) void refresh(view);
      if (active === view) for (const listener of dirtyListeners) listener(event.dirty);
      if (event.zoom !== undefined) for (const listener of zoomListeners) listener(view.file.id, event.zoom);
    } else if (event.type === "selection" && event.revision > view.revision) {
      view.revision = event.revision;
      view.selection = event.hasSelection ? {
        fileId: view.file.id, label: `${view.file.name} · ${event.summary}`, text: "",
      } : null;
      if (active === view && !view.preview) for (const listener of selectionListeners) listener(view.selection);
    }
  }
  function display(view?: View) {
    active = view;
    const visibleSession = view?.preview?.sessionId ?? view?.session?.sessionId ?? null;
    frames?.show(visibleSession);
    options.activate(visibleSession);
    for (const entry of views.values()) if (entry.image) entry.image.hidden = entry !== view;
    for (const listener of selectionListeners) listener(view?.preview ? null : view?.selection ?? null);
    if (view) for (const listener of dirtyListeners) listener(view.dirty);
  }
  function clearPreview(view: View) {
    view.previewRequest = undefined;
    const id = view.preview?.sessionId;
    if (!id) return;
    view.preview = undefined;
    sessions.delete(id);
    frames?.remove(id);
    void editor?.close(id).catch(error => options.onError(String(error)));
  }
  function remove(view: View) {
    clearPreview(view);
    views.delete(view.file.id);
    if (active === view) display();
    if (view.url) URL.revokeObjectURL(view.url);
    view.image?.remove();
    if (view.session) {
      const id = view.session.sessionId;
      sessions.delete(id);
      frames?.remove(id);
      void editor?.close(id).catch(error => options.onError(String(error)));
    }
  }
  async function loadImage(view: View) {
    const { file } = view;
    const read = view.imageRead = Symbol();
    const current = () => views.get(file.id) === view && view.imageRead === read;
    try {
      if (!images) throw new Error("Image service unavailable");
      const blob = await images.readFile(file.id);
      if (!element || !current()) return;
      const image = element.ownerDocument.createElement("img");
      image.className = "shell-kit-image";
      image.alt = file.name;
      image.draggable = false;
      image.hidden = view !== active;
      const url = URL.createObjectURL(blob);
      image.onload = () => { if (current()) ready(view); };
      image.onerror = () => { if (current()) fail(view, new Error("Image could not be decoded")); };
      image.src = url;
      view.image?.remove();
      if (view.url) URL.revokeObjectURL(view.url);
      view.ready = false;
      view.imageBlob = blob;
      view.url = url;
      view.image = image;
      element.append(image);
    } catch (error) {
      if (current()) fail(view, error);
    }
  }
  async function open(view: View, show?: CanvasShowOptions) {
    const { file } = view;
    if (file.type === "image") return loadImage(view);
    if (!editor) throw new Error("Desktop editor session service unavailable");
    view.appliedToolbar = view.toolbar;
    const session = await editor.open(file.id, {
      toolbar: show?.toolbarProfile, zoom: typeof show?.zoom === "number" ? show.zoom : undefined,
    });
    if (!frames || views.get(file.id) !== view) { await editor.close(session.sessionId); return; }
    const suite = { doc: "document", sheet: "sheet", slides: "presentation" }[file.type];
    if (!session.sessionId || sessions.has(session.sessionId)) throw new Error("Invalid editor session ID");
    if (session.fileId !== file.id || session.suite !== suite) {
      await editor.close(session.sessionId);
      throw new Error("Editor session belongs to another file");
    }
    try {
      view.appliedLanguage = canvasLocaleTag() ?? "en-US";
      frames.add(session, file.name, view.appliedLanguage);
      if (handoffLiveStage?.fileId === file.id) frames.setPending(session.sessionId, true);
    } catch (error) {
      await editor.close(session.sessionId);
      throw error;
    }
    view.session = session;
    sessions.set(session.sessionId, view);
    if (active === view) display(view);
  }
  function show(file: FileMeta, config?: CanvasShowOptions) {
    stopDemo();
    const replacing = config?.liveStageHandoff?.replacesWorkbook && handoffLiveStage?.fileId !== file.id;
    beginHandoffLiveStage(file, config?.liveStageHandoff);
    if (!element) throw new Error("Editor canvas is not mounted");
    let view = views.get(file.id);
    if (view) {
      if (view.file.name !== file.name && view.session) frames?.rename(view.session.sessionId, file.name);
      view.file = file;
      if (replacing && view.session) {
        frames?.setPending(view.session.sessionId, true);
        if (!view.refreshing && !view.dirty) {
          view.refreshPending ??= "clean";
          void refresh(view);
        }
      }
      const toolbar = config?.toolbarProfile ?? "full";
      if (view.toolbar !== toolbar) {
        view.toolbar = toolbar;
        void syncToolbar(view);
      }
      if (active !== view) display(view);
      if (view.painted) void revealFinalFile(view);
      return;
    }
    view = { file, ready: false, dirty: file.dirty, selection: null, revision: -1, toolbar: config?.toolbarProfile ?? "full" };
    views.set(file.id, view);
    display(view);
    const opening = view;
    void open(opening, config).catch(error => fail(opening, error));
  }
  function target(id: string | undefined) {
    if (!active || (id !== undefined && id !== active.file.id) || !active.ready) throw new Error("Editor is not ready");
    return active;
  }
  function listen<T>(set: Set<T>, callback: T) {
    set.add(callback);
    return () => { set.delete(callback); };
  }
  return {
    mount(container) {
      element = container;
      frames = new KitFrames(container, options.connect);
      unsubscribe = editor?.onEvent(observe);
      unsubscribeLocale = subscribeCanvasLocale(() => {
        for (const view of views.values()) void syncToolbar(view);
      });
    },
    supportsLiveStage: Boolean(editor?.openLiveStage),
    supportsLiveStagePrewarm: Boolean(editor?.openLiveStage),
    showLiveStage,
    showLiveWorkbookStage,
    showLiveDocumentStage,
    async scrollLiveDocumentStage(deltaY) {
      const session = officeLiveStage;
      if (!editor || session?.kind !== "doc" || !session.activeSessionId || !Number.isFinite(deltaY)) return;
      type ScrollCommand = { id: string; method: "stage.scroll"; deltaY: number };
      const documentPort = editor as KitViewPort & { command(id: string, command: ScrollCommand): Promise<unknown> };
      const receipt = await documentPort.command(session.activeSessionId, { id: crypto.randomUUID(), method: "stage.scroll", deltaY });
      if (session === officeLiveStage && isLiveStageEnvelope<{ scrollTop: number; atBottom: boolean }>(receipt) && receipt.ok) {
        return receipt.result;
      }
    },
    ackLiveStageCover(ackId: string) {
      const state = liveStage;
      const sessionId = state?.activeSessionId;
      const inFlight = state?.inFlightSlide;
      if (!sessionId || !editor || !ackId || !inFlight || inFlight.drawId !== ackId) return;
      if (state.snapshot.get(inFlight.slideIndex)?.receiptKey !== inFlight.receiptKey) return;
      inFlight.awaitingCoverAck = false;
      void editor.command(sessionId, {
        id: crypto.randomUUID(),
        method: "stage.ackCover",
        drawId: ackId,
      }).catch(() => {});
    },
    retryLiveStageSlide(slideIndex: number, frameId?: string) {
      const state = liveStage;
      if (!state || state.stop.signal.aborted) return;
      const current = state.snapshot.get(slideIndex);
      if (!current) return;
      if (frameId && current.slide.frameId && current.slide.frameId !== frameId) return;
      if (state.drawn.get(slideIndex) === current.fingerprint) return;
      if (state.inFlightSlide?.slideIndex === slideIndex && state.inFlightSlide.receiptKey === current.receiptKey) return;
      if (state.decodeRetriedFingerprints.get(slideIndex) === current.fingerprint) return;
      state.decodeRetriedFingerprints.set(slideIndex, current.fingerprint);
      state.attempted.delete(slideIndex);
      state.desired.set(slideIndex, current);
      state.wake?.();
    },
    show,
    showFileless({ demo: replay, demoStartedAt = null } = {}) {
      display();
      if (replay) {
        stopLiveStage();
        showDemo(demoStartedAt);
      } else {
        stopDemo();
      }
    },
    hide() { stopDemo(); stopLiveStage(); display(); },
    unmount() {
      stopDemo();
      stopLiveStage();
      unsubscribe?.();
      unsubscribeLocale?.();
      for (const view of views.values()) remove(view);
      frames?.dispose();
      frames = undefined;
      element = undefined;
    },
    onSelection: callback => listen(selectionListeners, callback),
    onDirtyChange: callback => listen(dirtyListeners, callback),
    onZoomChange: callback => listen(zoomListeners, callback),
    onFileFailure: callback => listen(failureListeners, callback),
    async resolveSelection() {
      const view = active;
      if (!view?.ready || view.preview || !view.session || !view.selection || !editor) return null;
      const revision = view.revision;
      const result = await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "resolveSelection" });
      if (active !== view || view.preview || !view.ready || !view.selection || view.revision !== revision || !result || typeof result !== "object") return null;
      return { ...view.selection, text: "text" in result && typeof result.text === "string" ? result.text : "" };
    },
    async executeAttachmentEdit(editId, callId, operation, stillCurrent) {
      if (!element || !editor?.openAttachmentEdit || !isAttachmentEditId(editId) || editId !== callId ||
          operation.tool !== "word.replaceExact" || !stillCurrent()) {
        throw new Error("Attachment editor unavailable");
      }
      const scratch = element.ownerDocument.createElement("div");
      scratch.hidden = true;
      element.append(scratch);
      try {
        return await withScratchEditor(scratch, editor.openAttachmentEdit(editId), "Attachment edit",
          AbortSignal.timeout(attachmentEditorOpenTimeoutMs * 2), async session => {
            if (!stillCurrent()) throw new Error("The conversation changed");
            const result = await editor.command(session.sessionId, {
              id: crypto.randomUUID(), method: "agent.exec", callId, ...operation,
            });
            if (result && typeof result === "object" && "noChanges" in result) {
              if (result.noChanges === true) return { applied: 0, noChanges: true };
              if (result.noChanges === false && stillCurrent()) {
                const saved = await editor.command(session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
                if (saved && typeof saved === "object" && "complete" in saved && saved.complete === true) return { saved: true };
              }
            }
            throw new Error("Attachment edits were not saved");
          }, attachmentEditorOpenTimeoutMs);
      } finally { scratch.remove(); }
    },
    async executeClientTool(fileId, callId, operation) {
      const view = target(fileId);
      if (!editor || !view.session || view.preview) throw new Error("Editable document unavailable");
      const session = view.session;
      const result = await editor.command(session.sessionId, {
        id: crypto.randomUUID(), method: "agent.exec", callId, ...operation,
      });
      if (isReadOnlyEditorTool(operation.tool)) return result;
      if (result && typeof result === "object" &&
          "uncertain" in result && result.uncertain === true &&
          "retryable" in result && result.retryable === false &&
          "reason" in result && typeof result.reason === "string") return result;
      if (operation.tool === "workbook.save") {
        if (result && typeof result === "object" && "saved" in result) {
          if (result.saved === true) return { saved: true };
          if (result.saved === false && "editorChanged" in result && result.editorChanged === true &&
              "reason" in result && typeof result.reason === "string") return result;
        }
        throw new Error("The workbook did not confirm the save");
      }
      if (result && typeof result === "object" && "noChanges" in result && result.noChanges === true) {
        if ("skippedConflicts" in result || "skippedProtected" in result) return { applied: 0, noChanges: true, result };
        return { applied: 0, noChanges: true };
      }
      if (!result || typeof result !== "object" || !("noChanges" in result) || result.noChanges !== false) {
        throw new Error("The editor did not confirm whether the document changed");
      }
      // A tab switch does not transfer an outstanding edit to the newly active document.
      if (views.get(fileId) !== view || view.session !== session || !view.ready) {
        return { saved: false, editorChanged: true, reason: "The edited document closed before saving." };
      }
      let saveFailure: unknown = "The document changed while it was being saved.";
      try {
        const saved = await editor.command(session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
        if (saved && typeof saved === "object" && "complete" in saved && saved.complete === true) {
          return { result, saved: true };
        }
      } catch (error) {
        saveFailure = error;
      }
      if (views.get(fileId) === view && view.session === session) {
        for (const listener of failureListeners) listener(fileId, describeFailure("save", saveFailure));
      }
      return { saved: false, editorChanged: true, reason: "The editor changed the document, but saving was not confirmed. Use Retry save on this file." };
    },
    async save(fileId) {
      const view = target(fileId);
      if (view.preview) throw new Error("Timeline snapshot is read-only");
      if (view.file.type === "image") {
        // Image edits create new versions. Verify the displayed version still exists on disk.
        const shown = view.imageBlob;
        if (!shown || !images) throw new Error("Image service unavailable");
        const disk = await images.readFile(view.file.id);
        const conflict = "The image changed on disk. Reopen it before saving.";
        if (shown.size !== disk.size) throw new Error(conflict);
        const chunkSize = 256 * 1024;
        for (let start = 0; start < shown.size; start += chunkSize) {
          const [left, right] = await Promise.all([shown, disk].map(async blob =>
            new Uint8Array(await blob.slice(start, start + chunkSize).arrayBuffer())));
          if (!left.every((byte, index) => byte === right[index])) throw new Error(conflict);
        }
        if (views.get(view.file.id) !== view || shown !== view.imageBlob) throw new Error(conflict);
        return;
      }
      if (!view.session || !editor) throw new Error("Editor session unavailable");
      const receipt = await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "saveIntent" });
      if (!receipt || typeof receipt !== "object" || !("complete" in receipt) || receipt.complete !== true) {
        throw new Error("The editor did not confirm a complete save");
      }
    },
    async saveCopy(fileId) {
      const view = target(fileId);
      if (view.preview) throw new Error("Return to the current presentation to save a copy");
      if (view.session && editor) return editor.saveCopy(view.session.sessionId);
      const filePath = await images?.saveCopy(fileId);
      return filePath ? { filePath } : null;
    },
    async discard(fileId) {
      const view = views.get(fileId);
      if (!view) return;
      if (view.session && editor) await editor.discard(view.session.sessionId);
      remove(view);
    },
    invalidate(fileId, options) {
      const view = views.get(fileId);
      if (view) {
        if (options?.whenClean && view.dirty) return;
        if (view.file.type === "image") { void loadImage(view); return; }
        view.refreshPending = view.refreshPending === "any" || !options?.whenClean ? "any" : "clean";
        return refresh(view);
      }
    },
    async locateReview(fileId, location, text) {
      const deadline = Date.now() + attachmentEditorOpenTimeoutMs;
      let view: View | undefined;
      while (!(view = active)?.ready || view.file.id !== fileId || view.changingToolbar) {
        if (Date.now() >= deadline || !element) throw new Error("The review document did not become ready.");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await view.refreshing;
      if (active !== view || !view.session || !editor || view.preview) throw new Error("Open the current document to locate this change.");
      await editor.command(view.session.sessionId, { id: crypto.randomUUID(), method: "review.locate", location, text });
    },
    ...(editor?.popOut && { async popOut(fileId: string) {
      const view = target(fileId);
      await view.refreshing;
      if (active !== view || !view.session) throw new Error("The document is not ready.");
      await editor.popOut!(view.session.sessionId);
    } }),
    closeView(fileId) { const view = views.get(fileId); if (view) remove(view); },
    async timeline(fileId) {
      const view = target(fileId);
      if (!editor || view.session?.suite !== "presentation") throw new Error("Choose an open presentation");
      return editor.timeline(view.session.sessionId);
    },
    exitTimeline(fileId) {
      const view = target(fileId);
      clearPreview(view);
      display(view);
    },
    async openTimelineNode(fileId, snapshotId) {
      const view = target(fileId);
      if (!editor || view.session?.suite !== "presentation" || !snapshotId) throw new Error("No active presentation snapshot");
      const request = view.previewRequest = Symbol();
      const preview = await editor.importTimeline(view.session.sessionId, snapshotId);
      if (active !== view || view.previewRequest !== request || !frames || views.get(fileId) !== view) {
        await editor.close(preview.sessionId);
        return;
      }
      clearPreview(view);
      try { frames.add(preview, snapshotId, canvasLocaleTag(readCanvasLocale()) ?? "en"); }
      catch (error) { await editor.close(preview.sessionId); display(view); throw error; }
      view.preview = preview;
      sessions.set(preview.sessionId, view);
      display(view);
    },
    reopen(file) {
      const view = views.get(file.id);
      if (view) remove(view);
      show(file);
    },
  };
}
