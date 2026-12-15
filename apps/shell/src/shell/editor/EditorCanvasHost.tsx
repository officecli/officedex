import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentTask, FileMeta } from "../../shared/uiPort";
import { readDocumentZoom, writeDocumentZoom } from "../state/documentView";
import { CanvasPlaceholder } from "./CanvasPlaceholder";
import { useCanvasDocumentHidden } from "./useCanvasDocumentHidden";
import type { CanvasAdapter, CanvasToolbarProfile, LiveStageFrameLoss } from "./canvasContract";
import { canvasLocaleTag, publishCanvasLocale } from "./canvasLocale";
import { publishCanvasBox } from "./canvasSurface";
import { DOC_CHROME, SHEET_CHROME, SLIDES_CHROME, STAGE_CHROME, useEditorChrome } from "../../canvas/editorChrome";
import type { DocStreamBlock, SheetRegionV2 } from "@officedex/contracts/stream-protocol";
import { agentTaskToGeneratingTask, generatingStageKindForDocumentType } from "./slidesGenerating/agentTaskAdapter";
import { fixtureGenerationTask } from "./slidesGenerating/generationTaskFixtures";
import { generatingStagePreview } from "./slidesGenerating/slidesGeneratingPreview";
import { liveStageTraceFor } from "./liveStageTrace";
import { initialLiveStage, liveStageLifecycle, type LiveStageEvent, type LiveStageLifecycle } from "./liveStageLifecycle";
import { draftModelFromTask, sectionProgress, type DraftModel, type SlideAdvisory } from "./draftStage/draftModel";
import { DraftStage } from "./draftStage/DraftStage";
import { initialLiveStageCamera, liveStageCamera, nextWritingSheet, type LiveStageCamera, type LiveStageCameraEvent } from "./liveStageCamera";
import { PresentationStage } from "../../canvas/PresentationStage";
import type { HostSlide } from "../../services/hostEditorTools";
import type { PreviewIssue } from "../../services/livePreviewReplay";

export interface EditorCanvasHostProps {
  file: FileMeta | null;
  /** False while Home is showing. The host stays mounted either way. */
  visible: boolean;
  adapter?: CanvasAdapter | null;
  /**
   * Show the canvas even though no library file is open.
   *
   * The live-drawing stage has nothing in `documents` to key on: a deck being
   * drawn is a run, not a file (`CreateLivePptxDraft` writes to
   * `workspaceDir/live/` and registers only a preview token), so `activeFile`
   * is null for its whole life and the `visible && file` guard below would hide
   * the very surface the run is meant to be on. The bundled recording has the
   * same shape and is what reaches here today.
   */
  fileless?: boolean;
  /** The user explicitly selected the live generation canvas. */
  stage?: boolean;
  hostStage?: { taskId: string; epoch?: number; attemptId?: string; slide?: HostSlide; slides?: readonly HostSlide[];
    advisory?: ReadonlyMap<number, SlideAdvisory>; reset?: boolean };
  previewIssues?: readonly PreviewIssue[];
  /** Active Excel generation stream driving the native Kit Sheet live stage. */
  hostWorkbookStage?: {
    taskId: string;
    attemptId?: string;
    regions: ReadonlyArray<{ sequence: number; region: SheetRegionV2 }>;
    statusText: string;
    failureText?: string;
    onRetry?: () => void;
    onClose?: () => void;
  };
  /** Active Word generation stream driving the native Kit Writer live stage. */
  hostDocumentStage?: {
    taskId: string;
    attemptId?: string;
    blocks: ReadonlyArray<{ sequence: number; key?: string; op: DocStreamBlock }>;
    statusText: string;
    failureText?: string;
    onRetry?: () => void;
    onClose?: () => void;
  };
  /** Active office generation task driving `<GeneratingStage />` before the first frame streams in. */
  stageTask?: AgentTask | null;
  /**
   * When the recording was last asked for. It both restarts the replay and
   * decides whether the recording still outranks a run; only the demo uses it.
   */
  demoStartedAt?: string | null;
  /** The recording lost the canvas; see `CanvasAdapter.showFileless`. */
  onDemoSuperseded?: () => void;
  /**
   * Which toolbar the editor lays out for `file`: `compact` when its tab was
   * opened from a conversation, `full` from Local. Passed with every `show`;
   * the adapter decides when it can honour a change (see `CanvasShowOptions`).
   */
  toolbarProfile?: CanvasToolbarProfile;
}

/**
 * Decision 4 in one component: this element mounts once and is never unmounted
 * for a layout reason.
 *
 * The prototype had to fake continuity across a mode switch — snapshot the DOM,
 * slice it, hinge it in 3D — precisely because its `setMode` rebuilt the
 * editor from scratch and the document visibly jumped. Keeping the host node
 * stable makes the continuity real instead of simulated, costs nothing, and
 * avoids a technique that would not survive contact with an actual document
 * renderer (snapshotting one reliably at 60fps is not a given).
 *
 * The invariant is guarded by EditorCanvasHost.test.tsx, which asserts node
 * identity across a mode change, a Home round trip and a tab switch.
 */
function hashFrameText(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Strict frame identity so `undefined` revision never matches a numeric revision or a different SVG payload. */
function slideFrameIdentity(slide: {
  revision?: number;
  svg: string;
  assets?: Record<string, { mimeType: string; data: string }>;
}): string {
  if (slide.revision !== undefined) return `rev:${slide.revision}`;
  const assetSig = slide.assets
    ? Object.entries(slide.assets)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v.mimeType}:${v.data.length}:${hashFrameText(v.data)}`)
        .join(",")
    : "";
  return `content:${slide.svg.length}:${hashFrameText(slide.svg)}|${assetSig}`;
}

export function EditorCanvasHost({
  file,
  visible,
  adapter,
  fileless,
  stage,
  hostStage,
  hostWorkbookStage,
  hostDocumentStage,
  previewIssues,
  stageTask,
  demoStartedAt,
  onDemoSuperseded,
  toolbarProfile = "full",
}: EditorCanvasHostProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const mountedAdapter = useRef<CanvasAdapter | null>(null);
  const ackedCoverIdsRef = useRef<Set<string>>(new Set());
  const [failedLiveStage, setFailedLiveStage] = useState<{ key: string; recoverable: boolean } | null>(null);
  const [stageRecovery, setStageRecovery] = useState<{ key: string; exhausted: boolean }>();
  const [frameLoss, setFrameLoss] = useState<{ key: string; losses: LiveStageFrameLoss[] }>();
  const [readyRenderKeys, setReadyRenderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [failedCoverRenderKeys, setFailedCoverRenderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const failedCoverRenderKeysRef = useRef(failedCoverRenderKeys);
  failedCoverRenderKeysRef.current = failedCoverRenderKeys;
  const [deferredDecodeRetries, setDeferredDecodeRetries] = useState<{
    stageKey: string;
    bySlide: Record<
      number,
      {
        slideIndex: number;
        frameId: string;
        slide: Extract<HostSlide, { svg: string }>;
        renderKey: string;
      }
    >;
  } | null>(null);
  const retriedDecodeKeysRef = useRef<Set<string>>(new Set());
  const [pendingCoverAck, setPendingCoverAck] = useState<{
    stageKey: string;
    ackId: string;
    slideIndex: number;
    frameId?: string;
  } | null>(null);
  const [ackedCover, setAckedCover] = useState<{
    stageKey: string;
    ackId: string;
    slideIndex: number;
    frameId?: string;
    slide: Extract<HostSlide, { svg: string }>;
  } | null>(null);
  const ackedCoverRef = useRef(ackedCover);
  const updateAckedCover = (
    next:
      | typeof ackedCover
      | ((prev: typeof ackedCover) => typeof ackedCover),
  ) => {
    setAckedCover(prev => {
      const resolved = typeof next === "function" ? next(prev) : next;
      ackedCoverRef.current = resolved;
      return resolved;
    });
  };
  const [staticSlideOverlay, setStaticSlideOverlay] = useState<{
    stageKey: string;
    slideIndex: number;
    frameId: string;
    slide: Extract<HostSlide, { svg: string }>;
  } | null>(null);
  const staticSlideOverlayRef = useRef(staticSlideOverlay);
  const updateStaticSlideOverlay = (
    next:
      | typeof staticSlideOverlay
      | ((prev: typeof staticSlideOverlay) => typeof staticSlideOverlay),
  ) => {
    setStaticSlideOverlay(prev => {
      const resolved = typeof next === "function" ? next(prev) : next;
      staticSlideOverlayRef.current = resolved;
      return resolved;
    });
  };
  const [pendingStaticSlideOverlay, setPendingStaticSlideOverlay] = useState<{
    stageKey: string;
    slideIndex: number;
    frameId: string;
    slide: Extract<HostSlide, { svg: string }>;
  } | null>(null);
  const [kitDisplay, setKitDisplay] = useState<{
    stageKey: string;
    selectedSlideIndex: number | null;
    blank: boolean;
    staleOnly?: boolean;
    source: "display" | "callback";
    revision?: number;
  } | null>(null);
  const kitDisplayRef = useRef(kitDisplay);
  const updateKitDisplay = (
    next:
      | typeof kitDisplay
      | ((prev: typeof kitDisplay) => typeof kitDisplay),
  ) => {
    setKitDisplay(prev => {
      const resolved = typeof next === "function" ? next(prev) : next;
      kitDisplayRef.current = resolved;
      return resolved;
    });
  };
  const [slideWarnings, setSlideWarnings] = useState<{
    stageKey: string;
    bySlide: Record<number, { message: string; kind: "failure" | "warning"; frameId: string }>;
  } | null>(null);
  const locale = useLocale();
  const t = useT();
  const documentHidden = useCanvasDocumentHidden();

  const hostStageKey = hostStage
    ? `${hostStage.taskId}|${hostStage.epoch ?? ""}|${hostStage.attemptId ?? ""}`
    : null;

  const allHostSlides = useMemo(
    () => (hostStage?.slides?.length ? hostStage.slides : hostStage?.slide ? [hostStage.slide] : []),
    [hostStage?.slide, hostStage?.slides],
  );
  const drawableHostSlides = useMemo(() => {
    return allHostSlides
      .filter((frame): frame is Extract<HostSlide, { svg: string }> => frame.phase === "ready" && "svg" in frame)
      .map(frame => ({
        slideIndex: frame.slideIndex,
        svg: frame.svg,
        ...(frame.assets && { assets: frame.assets }),
        ...(frame.epoch !== undefined && { epoch: frame.epoch }),
        ...(frame.revision !== undefined && { revision: frame.revision }),
        frameId: slideFrameIdentity(frame),
      }));
  }, [allHostSlides]);

  const workbookStageKey = hostWorkbookStage
    ? `sheet|${hostWorkbookStage.taskId}|${hostWorkbookStage.attemptId ?? ""}`
    : null;
  const documentStageKey = hostDocumentStage
    ? `doc|${hostDocumentStage.taskId}|${hostDocumentStage.attemptId ?? ""}`
    : null;

  // Keep a healthy native stage alive when an oversized or evicted slide arrives alongside valid slides;
  // aggregate ALL unresolved per-slide unavailable reasons AND draw warnings across the full deck snapshot.
  const useNativeLiveStage = Boolean(
    visible && stage && !file && !fileless && hostStage && hostStageKey && adapter?.supportsLiveStage && adapter.showLiveStage &&
    (drawableHostSlides.length > 0 || hostStage.reset) && failedLiveStage?.key !== hostStageKey,
  );
  const useNativeWorkbookLiveStage = Boolean(
    visible && stage && !file && !fileless && !useNativeLiveStage && hostWorkbookStage && workbookStageKey &&
    hostWorkbookStage.regions.length > 0 && adapter?.supportsLiveStage && adapter.showLiveWorkbookStage &&
    !(stageRecovery?.key === workbookStageKey && stageRecovery.exhausted),
  );
  const useNativeDocumentLiveStage = Boolean(
    visible && stage && !file && !fileless && !useNativeLiveStage && !useNativeWorkbookLiveStage &&
    hostDocumentStage && documentStageKey && hostDocumentStage.blocks.length > 0 &&
    adapter?.supportsLiveStage && adapter.showLiveDocumentStage && !(stageRecovery?.key === documentStageKey && stageRecovery.exhausted),
  );
  const anyNativeLiveStage = useNativeLiveStage || useNativeWorkbookLiveStage || useNativeDocumentLiveStage;
  // Ownership survives the transition through awaitingArtifact and handoff.
  const [liveStage, setLiveStage] = useState<{ lifecycle: LiveStageLifecycle; nativeStageTaskId: string | null }>();
  const lifecycle = liveStage?.lifecycle;
  const nativeStageTaskId = liveStage?.nativeStageTaskId ?? null;
  const [wordFallbackPainted, setWordFallbackPainted] = useState<{ key: string; sequence: number }>();
  const lastDraft = useRef<{ taskId: string; model: DraftModel } | undefined>(undefined);
  const draftActive = visible && stage && !file && !fileless;
  const stageTaskId = stageTask?.id ?? hostStage?.taskId ?? hostWorkbookStage?.taskId ?? hostDocumentStage?.taskId;
  const prewarmTaskId = draftActive && adapter?.supportsLiveStagePrewarm &&
    stageTask && (stageTask.status === "working" || stageTask.status === "reading" || stageTask.status === "writing")
    ? stageTask.id : undefined;
  const prewarmType = prewarmTaskId ? stageTask?.documentType : undefined;
  const [cameraState, setCameraState] = useState<{ taskId?: string; camera: LiveStageCamera }>();
  const emptyCamera = useMemo(initialLiveStageCamera, []);
  const camera = cameraState?.taskId === stageTaskId && cameraState ? cameraState.camera : emptyCamera;
  const sendCamera = useCallback((event: LiveStageCameraEvent) => {
    setCameraState(previous => {
      const previousCamera = previous?.taskId === stageTaskId ? previous?.camera ?? emptyCamera : emptyCamera;
      const next = liveStageCamera(previousCamera, event);
      return next === previousCamera ? previous : { taskId: stageTaskId, camera: next };
    });
  }, [emptyCamera, stageTaskId]);
  const seenCameraRows = useRef<{ key?: string | null; sequence: number }>({ sequence: 0 });
  useLayoutEffect(() => {
    if (seenCameraRows.current.key !== workbookStageKey) seenCameraRows.current = { key: workbookStageKey, sequence: 0 };
    for (const { region, sequence } of hostWorkbookStage?.regions ?? []) {
      if (sequence <= seenCameraRows.current.sequence) continue;
      seenCameraRows.current.sequence = sequence;
      if (region.kind === "rows" || region.kind === "sheet_done") {
        sendCamera({ kind: region.kind, sheet: region.index, at: performance.now() });
      } else if (region.kind === "reset") sendCamera({ kind: "reset" });
    }
  }, [hostWorkbookStage, sendCamera, workbookStageKey]);
  useEffect(() => {
    const next = nextWritingSheet(camera);
    if (!workbookStageKey || !next) return;
    const timer = setTimeout(() => sendCamera({ kind: "tick", at: performance.now() }),
      Math.max(1, Math.ceil(next.at - performance.now())));
    return () => clearTimeout(timer);
  }, [camera, sendCamera, workbookStageKey]);
  const rewritingWorkbook = useMemo(() => {
    const regions = hostWorkbookStage?.regions ?? [];
    for (let i = regions.length - 1; i >= 0; i--) {
      const { region } = regions[i]!;
      if (region.kind === "rows") return false;
      if (region.kind === "reset") return region.reason === "fallback";
    }
    return false;
  }, [hostWorkbookStage]);
  const activeDraftStatusText = useMemo(() => {
    const activeStep = [...(stageTask?.steps ?? [])].reverse().find(step => step.state === "active");
    const detail = activeStep?.detail?.trim();
    const label = activeStep?.label?.trim();
    const phaseText = stageTask?.phase?.trim();
    return detail || label || phaseText || undefined;
  }, [stageTask?.phase, stageTask?.steps]);
  // A completed conversation can still carry an outline. Only a visible stage can start a draft.
  const receivedDraft = useMemo(() => draftActive ? draftModelFromTask({
    documentType: stageTask?.documentType ?? (hostStage ? "pptx" : hostWorkbookStage ? "xlsx" : hostDocumentStage ? "docx" : undefined),
    outline: stageTask?.outline,
    outlineTheme: stageTask?.outlineTheme,
    title: stageTask?.title,
    statusText: activeDraftStatusText,
  }, {
    slides: allHostSlides,
    advisory: hostStage?.advisory,
    regions: hostWorkbookStage?.regions.map(item => item.region),
    blocks: hostDocumentStage?.blocks.map(item => item.op),
  }) : null, [activeDraftStatusText, allHostSlides, draftActive, hostDocumentStage, hostStage, hostWorkbookStage, stageTask?.documentType, stageTask?.outline, stageTask?.outlineTheme, stageTask?.title]);
  const beingDrawnLabel = t("shell.canvas.beingDrawn");
  const placeholderBadge = t("shell.liveStage.placeholderBadge");
  const outlinePlaceholders = useMemo(() => {
    if (receivedDraft?.suite !== "slides" ||
        !(stageTask?.outline?.length || allHostSlides.some(frame => frame.totalSlides))) return undefined;
    const { theme, totalSlides, slides } = receivedDraft;
    return {
      totalSlides, badgeText: placeholderBadge,
      ...(theme && { theme: { background: theme.background, accent: theme.accent,
        text: theme.text, muted: theme.muted, divider: theme.divider } }),
      slides: slides.map(({ index, title, bullets }) => ({ slide: index + 1, title, bullets })),
    };
  }, [allHostSlides, placeholderBadge, receivedDraft, stageTask?.outline?.length]);
  const drawingStageLabel = (() => {
    if (!outlinePlaceholders || receivedDraft?.suite !== "slides") return beingDrawnLabel;
    const active = receivedDraft.slides.filter(slide => slide.state === "drafting").map(slide => slide.index + 1);
    const counts = { done: receivedDraft.readyCount, total: outlinePlaceholders.totalSlides };
    return active.length ? t("shell.liveStage.drawingProgressActive", { ...counts, active: active.join(locale === "zh" || locale === "ja" ? "、" : ", ") })
      : t("shell.liveStage.drawingProgress", counts);
  })();
  const wordReset = hostDocumentStage?.blocks.find(({ op }) => op.kind === "reset" && op.reason === "fallback");
  const rewritingWord = wordReset !== undefined && !(wordFallbackPainted?.key === documentStageKey &&
    wordFallbackPainted.sequence >= wordReset.sequence);
  const rewritingWordText = rewritingWord && !stageTask?.outcome ? t("shell.liveStage.rewriting") : undefined;
  // Appends update an existing file without changing its original artifactTaskId.
  const replacesWorkbook = Boolean(file?.type === "sheet" && stageTask?.documentType === "xlsx" &&
    stageTask.outcome === "completed" && stageTask.artifact?.fileId === file.id &&
    stageTask.id === lifecycle?.taskId && file.artifactTaskId !== stageTask.id);
  const watchedFile = visible && !fileless && file && lifecycle?.hasContent &&
    (!stageTaskId || stageTaskId === lifecycle.taskId) && (file.artifactTaskId === lifecycle.taskId || replacesWorkbook);
  const handoffTask = watchedFile && lifecycle.phase !== "final" ? lifecycle.taskId : undefined;
  const currentLifecycle = draftActive && stageTaskId
    ? lifecycle?.taskId === stageTaskId ? lifecycle : initialLiveStage(stageTaskId)
    : watchedFile ? lifecycle : undefined;
  const observedLifecycle = currentLifecycle && receivedDraft
    ? liveStageLifecycle(currentLifecycle, { kind: "content", taskId: currentLifecycle.taskId })
    : currentLifecycle;
  const pendingArtifact = draftActive && stageTask?.outcome === "completed" && observedLifecycle?.hasContent;
  const draftTaskId = draftActive ? stageTaskId : handoffTask;
  const retainedDraft = lastDraft.current?.taskId === draftTaskId ? lastDraft.current?.model : undefined;
  const draft = receivedDraft ?? (!handoffTask && retainedDraft?.suite === "slides" && !allHostSlides.length ? undefined : retainedDraft);
  const openingArtifactLabel = t("shell.liveStage.openingFinal");
  const stillOpeningArtifactLabel = t("shell.liveStage.stillOpeningFinal");
  const observeStage = useCallback((taskId: string, kind: LiveStageEvent["kind"]) => {
    setLiveStage(previous => {
      if (previous?.lifecycle.taskId !== taskId) return previous;
      const next = liveStageLifecycle(previous.lifecycle, { taskId, kind });
      const owner = kind === "nativeFrame" ? taskId
        : kind === "sessionLost" || kind === "failed" || kind === "finalFrame" ? null : previous.nativeStageTaskId;
      if (next === previous.lifecycle && owner === previous.nativeStageTaskId) return previous;
      return { lifecycle: next, nativeStageTaskId: owner };
    });
  }, []);
  const recoverStage = useCallback((taskId: string, key: string) => {
    if (hostRef.current) liveStageTraceFor(hostRef.current.ownerDocument).mark(taskId, "stage.frozen");
    observeStage(taskId, "sessionLost");
    setStageRecovery(previous => ({ key, exhausted: previous?.key === key }));
  }, [observeStage]);
  const reportOmission = useCallback((key: string, loss: LiveStageFrameLoss) => {
    setFrameLoss(previous => ({ key, losses: [
      ...(previous?.key === key ? previous.losses.filter(item => item.seq !== loss.seq) : []), loss,
    ] }));
  }, []);
  useLayoutEffect(() => {
    // Home/Settings hide the host. Only navigation within the visible editor ends a watched run.
    if (!visible) return;
    if (observedLifecycle !== lifecycle) {
      setLiveStage(observedLifecycle ? { lifecycle: observedLifecycle, nativeStageTaskId: null } : undefined);
      lastDraft.current = undefined;
    }
    if (receivedDraft && stageTaskId) lastDraft.current = { taskId: stageTaskId, model: receivedDraft };
  }, [lifecycle, observedLifecycle, receivedDraft, stageTaskId, visible]);
  useEffect(() => {
    if (!visible || !stageTaskId) return;
    if (stageTask?.outcome === "failed") observeStage(stageTaskId, "failed");
    else if (pendingArtifact) observeStage(stageTaskId, "completed");
  }, [observeStage, pendingArtifact, stageTask?.outcome, stageTaskId, visible]);

  const preSlideGeneratingTask = useMemo(
    () => (
      draftActive && !stageTask?.outcome && observedLifecycle?.phase === "research" && !anyNativeLiveStage && !allHostSlides.length
        ? agentTaskToGeneratingTask(stageTask)
        : null
    ),
    [allHostSlides.length, anyNativeLiveStage, draftActive, observedLifecycle?.phase, stageTask],
  );
  const preStreamStageKind = generatingStageKindForDocumentType(preSlideGeneratingTask?.documentType) ?? "slides";
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const officeTask = generatingStageKindForDocumentType(stageTask?.documentType) ? stageTask : null;
    const taskId = officeTask?.id ?? hostStage?.taskId ?? hostWorkbookStage?.taskId ?? hostDocumentStage?.taskId;
    if (!taskId || (observedLifecycle?.taskId !== taskId && lifecycle?.taskId !== taskId)) return;
    const trace = liveStageTraceFor(host.ownerDocument);
    const terminal = Boolean(officeTask?.outcome || officeTask?.finishedAt !== undefined || officeTask?.status === "done");
    const stageAdvanced = observedLifecycle?.taskId === taskId && observedLifecycle.phase !== "research";
    if (terminal) {
      trace.mark(taskId, "task.completed");
    } else {
      trace.start(taskId);
      if (draftActive && observedLifecycle?.taskId === taskId && observedLifecycle.hasContent) {
        trace.mark(taskId, "first_real_content");
      }
    }
    if (preSlideGeneratingTask?.id === taskId) {
      trace.observeSkeleton(taskId, "shown");
    } else if (terminal || stageAdvanced) {
      trace.observeSkeleton(taskId, "exited");
    }
  }, [draftActive, hostDocumentStage, hostStage, hostWorkbookStage, lifecycle?.taskId, observedLifecycle, preSlideGeneratingTask, stageTask]);
  const [liveStageHeaderHeight, setLiveStageHeaderHeight] = useState(31);
  useEffect(() => {
    if (!anyNativeLiveStage) return;
    const host = hostRef.current;
    if (!host) return;
    const measureHeader = () => {
      const frameEl = host.querySelector<HTMLElement>(".shell-live-deck-frame");
      if (!frameEl) return;
      const hostRect = host.getBoundingClientRect();
      const frameRect = frameEl.getBoundingClientRect();
      const measured = frameRect.height > 0 && hostRect.height > 0
        ? Math.round(frameRect.top - hostRect.top)
        : frameEl.offsetTop;
      if (measured > 0) setLiveStageHeaderHeight(measured);
    };
    measureHeader();
    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(measureHeader)
      : null;
    mutationObserver?.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "class", "style"],
    });
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(measureHeader)
      : null;
    resizeObserver?.observe(host);
    return () => {
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [anyNativeLiveStage]);
  // Floating controls clear the native banner and footer; the light frames the whole stage.
  const hasHostStage = Boolean(hostStage);
  const hasHostSlides = allHostSlides.length > 0;
  const hasFile = Boolean(file);
  const isFileless = Boolean(fileless);
  const isStage = Boolean(stage);
  const hasPreStreamStage = Boolean(preSlideGeneratingTask);
  const liveStageChrome = useMemo(() => {
    if (useNativeLiveStage) {
      return {
        insets: {
          top: liveStageHeaderHeight,
          right: 0,
          bottom: SLIDES_CHROME.insets.bottom,
          left: 0,
        },
        ownsStatusBar: true,
        frameStageEdge: true,
      };
    }
    if (useNativeWorkbookLiveStage) {
      return {
        insets: {
          top: liveStageHeaderHeight,
          right: 0,
          bottom: SHEET_CHROME.insets.bottom,
          left: 0,
        },
        ownsStatusBar: true,
        frameStageEdge: true,
      };
    }
    if (useNativeDocumentLiveStage) {
      return {
        insets: {
          top: liveStageHeaderHeight,
          right: 0,
          bottom: DOC_CHROME.insets.bottom,
          left: 0,
        },
        ownsStatusBar: true,
        frameStageEdge: true,
      };
    }
    if (visible && isStage && !hasFile && !isFileless && ((hasHostStage && hasHostSlides) || hasPreStreamStage)) {
      return STAGE_CHROME;
    }
    return null;
  }, [
    hasFile,
    hasHostSlides,
    hasHostStage,
    hasPreStreamStage,
    isFileless,
    isStage,
    liveStageHeaderHeight,
    useNativeDocumentLiveStage,
    useNativeLiveStage,
    useNativeWorkbookLiveStage,
    visible,
  ]);
  useEditorChrome(liveStageChrome);
  const formatUnavailableSlide = (slideIndex: number, reason: "svg-too-large" | "preview-budget-exceeded" | "invalid-assets") => {
    const slide = slideIndex + 1;
    if (reason === "invalid-assets") {
      return `${t("pptx.stage.slideNumber", { slide })}: ${t("shell.liveStage.invalidAssets")}`;
    }
    return t("pptx.stage.previewTooLarge", { slide });
  };
  const unavailableSlideWarning = useMemo(() => {
    const bySlide = new Map<number, string>();
    for (const frame of allHostSlides) {
      if ("reason" in frame && !frame.evictedFromCache) {
        bySlide.set(frame.slideIndex, formatUnavailableSlide(frame.slideIndex, frame.reason));
      }
    }
    if (bySlide.size === 0) return undefined;
    return [...bySlide.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join(" · ");
  }, [allHostSlides, locale, t]);
  const liveStageWarning = useMemo(() => {
    const bySlide = new Map<number, string>();
    for (const frame of allHostSlides) {
      if ("reason" in frame && !frame.evictedFromCache) {
        bySlide.set(frame.slideIndex, formatUnavailableSlide(frame.slideIndex, frame.reason));
      }
    }
    if (hostStageKey && slideWarnings?.stageKey === hostStageKey) {
      const activeFrameIdBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slideFrameIdentity(slide)]));
      for (const [idxKey, entry] of Object.entries(slideWarnings.bySlide)) {
        const idx = Number(idxKey);
        if (!activeFrameIdBySlide.has(idx) || !entry?.message) continue;
        if (entry.frameId !== activeFrameIdBySlide.get(idx)) continue;
        bySlide.set(idx, `${t("pptx.stage.slideNumber", { slide: idx + 1 })}: ${entry.message}`);
      }
    }
    if (bySlide.size === 0) return undefined;
    return [...bySlide.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join(" · ");
  }, [allHostSlides, drawableHostSlides, hostStageKey, locale, slideWarnings, t]);
  const staticFallbackSlide = useMemo(() => {
    if (hostStage?.slide && "svg" in hostStage.slide) return hostStage.slide;
    const lastDrawable = [...allHostSlides].reverse().find(frame => "svg" in frame);
    return lastDrawable ?? hostStage?.slide;
  }, [allHostSlides, hostStage?.slide]);

  // Track Kit's ACTUAL currently selected slide (reported by Kit rather than inferred from the latest
  // queued stream frame). Keep the static SVG cover up over a blank/failed Kit slide until Kit confirms
  // switching to another drawn slide or cleanly redrawing the selected slide.
  const activePendingAck =
    useNativeLiveStage && hostStageKey && pendingCoverAck?.stageKey === hostStageKey
      ? pendingCoverAck
      : null;
  const pendingAckSlide = useMemo(() => {
    if (!activePendingAck) return undefined;
    return allHostSlides.find(
      (frame): frame is Extract<HostSlide, { svg: string }> =>
        "svg" in frame &&
        frame.slideIndex === activePendingAck.slideIndex &&
        (!activePendingAck.frameId || slideFrameIdentity(frame) === activePendingAck.frameId),
    );
  }, [activePendingAck, allHostSlides]);
  const baseCover = useMemo(() => {
    if (!useNativeLiveStage || !hostStageKey) return undefined;
    // Prefer an explicit per-slide static preview overlay (e.g. a compiler-unsupported `<feImage>`
    // slide) over an older blank Kit slide. Keep returning the captured slide snapshot even after
    // that same slide receives a newer revision so its `<img>` DOM node stays mounted until Kit
    // confirms switching/committing the new revision (R56 P2-2).
    // Wait for static image decode before showing the overlay, and drop it if decode fails, so
    // intact native Kit slides underneath are never obscured by a loading box or error alert (R59 P2).
    if (staticSlideOverlay?.stageKey === hostStageKey) {
      const overlayKey = `${hostStageKey}:${staticSlideOverlay.slide.slideIndex}:${slideFrameIdentity(staticSlideOverlay.slide)}`;
      if (!failedCoverRenderKeys.has(overlayKey)) {
        return { slide: staticSlideOverlay.slide, waitForDecode: true };
      }
    }
    if (kitDisplay?.stageKey === hostStageKey && kitDisplay.blank) {
      let candidate: Extract<HostSlide, { svg: string }> | undefined;
      if (kitDisplay.selectedSlideIndex !== null) {
        candidate = allHostSlides.find(
          (frame): frame is Extract<HostSlide, { svg: string }> =>
            "svg" in frame && frame.slideIndex === kitDisplay.selectedSlideIndex,
        );
      }
      if (!candidate && staticFallbackSlide && "svg" in staticFallbackSlide) {
        candidate = staticFallbackSlide;
      }
      if (!candidate) return undefined;
      if (kitDisplay.staleOnly) {
        const candidateKey = `${hostStageKey}:${candidate.slideIndex}:${slideFrameIdentity(candidate)}`;
        // When Kit still physically displays an intact older native revision and the newer revision's
        // static preview failed to decode, do NOT mount a broken error overlay over the healthy slide!
        if (failedCoverRenderKeys.has(candidateKey)) {
          return undefined;
        }
        return { slide: candidate, waitForDecode: true };
      }
      return { slide: candidate, waitForDecode: false };
    }
    return undefined;
  }, [allHostSlides, failedCoverRenderKeys, hostStageKey, kitDisplay, staticFallbackSlide, staticSlideOverlay, useNativeLiveStage]);

  const ackedCoverSlide = useMemo(() => {
    if (!useNativeLiveStage || !hostStageKey || ackedCover?.stageKey !== hostStageKey) return undefined;
    return ackedCover.slide;
  }, [ackedCover, hostStageKey, useNativeLiveStage]);

  const coverLayers = useMemo(() => {
    const layers: Array<{
      role: "static" | "retained" | "prepare";
      slide: Extract<HostSlide, { svg: string }>;
      renderKey: string;
      zIndex: number;
      visible: boolean;
    }> = [];
    const ackedKey = ackedCoverSlide && hostStageKey
      ? `${hostStageKey}:${ackedCoverSlide.slideIndex}:${slideFrameIdentity(ackedCoverSlide)}`
      : null;
    if (baseCover && hostStageKey) {
      const renderKey = `${hostStageKey}:${baseCover.slide.slideIndex}:${slideFrameIdentity(baseCover.slide)}`;
      // Keep the existing cover mounted underneath (`retained`) while an acknowledged cover is on
      // top so if Main already timed out the ACK, restoring the old cover preserves its exact
      // decoded `<img>` DOM node with zero unmount or re-decode (R55 P2-1).
      const retainedUnderAcked = Boolean(ackedKey && ackedKey !== renderKey);
      layers.push({
        role: retainedUnderAcked ? "retained" : "static",
        slide: baseCover.slide,
        renderKey,
        zIndex: 2,
        visible: baseCover.waitForDecode ? readyRenderKeys.has(renderKey) : true,
      });
    }
    if (ackedCoverSlide && hostStageKey && ackedKey) {
      const alreadyPrimary = layers.some(layer => layer.renderKey === ackedKey);
      if (!alreadyPrimary) {
        layers.push({
          role: "static",
          slide: ackedCoverSlide,
          renderKey: ackedKey,
          zIndex: 3,
          visible: true,
        });
      }
    }
    if (pendingStaticSlideOverlay?.stageKey === hostStageKey && hostStageKey) {
      const stillCurrent = drawableHostSlides.some(
        slide =>
          slide.slideIndex === pendingStaticSlideOverlay.slideIndex &&
          slideFrameIdentity(slide) === pendingStaticSlideOverlay.frameId,
      );
      const renderKey = `${hostStageKey}:${pendingStaticSlideOverlay.slide.slideIndex}:${slideFrameIdentity(pendingStaticSlideOverlay.slide)}`;
      const alreadyPresent = layers.some(layer => layer.renderKey === renderKey);
      if (stillCurrent && !alreadyPresent && !failedCoverRenderKeys.has(renderKey)) {
        layers.push({
          role: layers.length === 0 ? "static" : "prepare",
          slide: pendingStaticSlideOverlay.slide,
          renderKey,
          zIndex: layers.length === 0 ? 2 : 4,
          visible: readyRenderKeys.has(renderKey),
        });
      }
    }
    if (pendingAckSlide && hostStageKey) {
      const renderKey = `${hostStageKey}:${pendingAckSlide.slideIndex}:${slideFrameIdentity(pendingAckSlide)}`;
      const alreadyPresent = layers.some(layer => layer.renderKey === renderKey);
      if (!alreadyPresent) {
        layers.push({
          role: layers.length === 0 ? "static" : "prepare",
          slide: pendingAckSlide,
          renderKey,
          zIndex: layers.length === 0 ? 2 : 4,
          visible: readyRenderKeys.has(renderKey),
        });
      }
    }
    if (deferredDecodeRetries?.stageKey === hostStageKey && hostStageKey) {
      const entries = Object.values(deferredDecodeRetries.bySlide).sort((a, b) => a.slideIndex - b.slideIndex);
      for (const entry of entries) {
        const stillCurrent = drawableHostSlides.some(
          slide => slide.slideIndex === entry.slideIndex && slideFrameIdentity(slide) === entry.frameId,
        );
        const alreadyPresent = layers.some(layer => layer.renderKey === entry.renderKey);
        if (stillCurrent && !alreadyPresent && !failedCoverRenderKeys.has(entry.renderKey)) {
          layers.push({
            role: "prepare",
            slide: entry.slide,
            renderKey: entry.renderKey,
            zIndex: 4,
            visible: false,
          });
        }
      }
    }
    return layers;
  }, [ackedCoverSlide, baseCover, deferredDecodeRetries, drawableHostSlides, failedCoverRenderKeys, hostStageKey, pendingAckSlide, pendingStaticSlideOverlay, readyRenderKeys]);

  const pendingAckRenderKey = pendingAckSlide && hostStageKey
    ? `${hostStageKey}:${pendingAckSlide.slideIndex}:${slideFrameIdentity(pendingAckSlide)}`
    : null;
  const pendingAckImageReady = Boolean(pendingAckRenderKey && readyRenderKeys.has(pendingAckRenderKey));

  useEffect(() => {
    const activeKeys = new Set(coverLayers.map(layer => layer.renderKey));
    setReadyRenderKeys(prev => {
      if (prev.size === 0) return prev;
      let changed = false;
      for (const k of prev) {
        if (!activeKeys.has(k)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const k of prev) {
        if (activeKeys.has(k)) next.add(k);
      }
      return next;
    });
  }, [coverLayers]);

  useEffect(() => {
    if (failedLiveStage && failedLiveStage.key !== hostStageKey) {
      setFailedLiveStage(null);
    }
    if (kitDisplay && (!useNativeLiveStage || kitDisplay.stageKey !== hostStageKey)) {
      ackedCoverIdsRef.current.clear();
      retriedDecodeKeysRef.current.clear();
      setReadyRenderKeys(new Set());
      setFailedCoverRenderKeys(new Set());
      setPendingCoverAck(null);
      setDeferredDecodeRetries(null);
      ackedCoverRef.current = null;
      updateAckedCover(null);
      staticSlideOverlayRef.current = null;
      updateStaticSlideOverlay(null);
      setPendingStaticSlideOverlay(null);
      kitDisplayRef.current = null;
      updateKitDisplay(null);
    } else if (pendingCoverAck && (!useNativeLiveStage || pendingCoverAck.stageKey !== hostStageKey)) {
      ackedCoverIdsRef.current.clear();
      retriedDecodeKeysRef.current.clear();
      setReadyRenderKeys(new Set());
      setFailedCoverRenderKeys(new Set());
      setPendingCoverAck(null);
      setDeferredDecodeRetries(null);
      ackedCoverRef.current = null;
      updateAckedCover(null);
    } else if (ackedCover && (!useNativeLiveStage || ackedCover.stageKey !== hostStageKey)) {
      ackedCoverRef.current = null;
      updateAckedCover(null);
    }
    if (deferredDecodeRetries) {
      if (!useNativeLiveStage || deferredDecodeRetries.stageKey !== hostStageKey) {
        setDeferredDecodeRetries(null);
      } else {
        const activeFrameBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slideFrameIdentity(slide)]));
        const entries = Object.values(deferredDecodeRetries.bySlide);
        const needsPrune = entries.some(
          entry =>
            failedCoverRenderKeys.has(entry.renderKey) ||
            activeFrameBySlide.get(entry.slideIndex) !== entry.frameId,
        );
        if (needsPrune) {
          const nextBySlide: typeof deferredDecodeRetries.bySlide = {};
          for (const entry of entries) {
            if (failedCoverRenderKeys.has(entry.renderKey)) continue;
            if (activeFrameBySlide.get(entry.slideIndex) !== entry.frameId) continue;
            nextBySlide[entry.slideIndex] = entry;
          }
          setDeferredDecodeRetries(
            Object.keys(nextBySlide).length > 0 ? { stageKey: hostStageKey, bySlide: nextBySlide } : null,
          );
        }
      }
    }
    if (staticSlideOverlay) {
      if (!useNativeLiveStage || staticSlideOverlay.stageKey !== hostStageKey) {
        staticSlideOverlayRef.current = null;
        updateStaticSlideOverlay(null);
      } else {
        // Keep the captured overlay alive across same-slide revision updates (v1 -> v2) until Kit
        // actually confirms switching/committing; only drop it here if the slide index was evicted.
        const slideStillPresent = drawableHostSlides.some(
          slide => slide.slideIndex === staticSlideOverlay.slideIndex,
        );
        if (!slideStillPresent) {
          staticSlideOverlayRef.current = null;
          updateStaticSlideOverlay(null);
        }
      }
    }
    if (pendingStaticSlideOverlay) {
      if (!useNativeLiveStage || pendingStaticSlideOverlay.stageKey !== hostStageKey) {
        setPendingStaticSlideOverlay(null);
      } else {
        // Never promote or retain an unshown pending static overlay once its slide is evicted or
        // superseded by a newer revision (`frameId` mismatch); only an already-visible overlay in
        // `staticSlideOverlay` is kept across same-slide updates until Kit confirms (R61 P2-1).
        const frameStillCurrent = drawableHostSlides.some(
          slide =>
            slide.slideIndex === pendingStaticSlideOverlay.slideIndex &&
            slideFrameIdentity(slide) === pendingStaticSlideOverlay.frameId,
        );
        if (!frameStillCurrent) {
          setPendingStaticSlideOverlay(null);
        }
      }
    }
    if (slideWarnings && slideWarnings.stageKey !== hostStageKey) {
      setSlideWarnings(null);
      return;
    }
    if (slideWarnings && hostStageKey && slideWarnings.stageKey === hostStageKey) {
      const activeFrameIdBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slideFrameIdentity(slide)]));
      const keys = Object.keys(slideWarnings.bySlide);
      const needsPrune = keys.some(k => {
        const idx = Number(k);
        if (!activeFrameIdBySlide.has(idx)) return true;
        return slideWarnings.bySlide[idx]?.frameId !== activeFrameIdBySlide.get(idx);
      });
      if (needsPrune) {
        const pruned: Record<number, { message: string; kind: "failure" | "warning"; frameId: string }> = {};
        for (const k of keys) {
          const idx = Number(k);
          if (!activeFrameIdBySlide.has(idx)) continue;
          const entry = slideWarnings.bySlide[idx];
          if (entry?.frameId !== activeFrameIdBySlide.get(idx)) continue;
          pruned[idx] = entry;
        }
        setSlideWarnings({ stageKey: hostStageKey, bySlide: pruned });
      }
    }
  }, [ackedCover, deferredDecodeRetries, drawableHostSlides, failedCoverRenderKeys, failedLiveStage, hostStageKey, kitDisplay, pendingCoverAck, pendingStaticSlideOverlay, slideWarnings, staticSlideOverlay, useNativeLiveStage]);

  useLayoutEffect(() => {
    if (!useNativeLiveStage || !hostStageKey || pendingStaticSlideOverlay?.stageKey !== hostStageKey) return;
    const currentSlide = drawableHostSlides.find(
      slide => slide.slideIndex === pendingStaticSlideOverlay.slideIndex,
    );
    if (!currentSlide || slideFrameIdentity(currentSlide) !== pendingStaticSlideOverlay.frameId) {
      setPendingStaticSlideOverlay(null);
      return;
    }
    const pendingKey = `${hostStageKey}:${pendingStaticSlideOverlay.slide.slideIndex}:${slideFrameIdentity(pendingStaticSlideOverlay.slide)}`;
    if (readyRenderKeys.has(pendingKey)) {
      staticSlideOverlayRef.current = pendingStaticSlideOverlay;
      updateStaticSlideOverlay(pendingStaticSlideOverlay);
      setPendingStaticSlideOverlay(null);
      return;
    }
    if (failedCoverRenderKeys.has(pendingKey)) {
      setPendingStaticSlideOverlay(null);
    }
  }, [drawableHostSlides, failedCoverRenderKeys, hostStageKey, pendingStaticSlideOverlay, readyRenderKeys, useNativeLiveStage]);

  useEffect(() => {
    if (!useNativeLiveStage || !hostStageKey || !deferredDecodeRetries || deferredDecodeRetries.stageKey !== hostStageKey) return;
    const activeFrameBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slideFrameIdentity(slide)]));
    const entries = Object.values(deferredDecodeRetries.bySlide).sort((a, b) => a.slideIndex - b.slideIndex);
    for (const { renderKey, slideIndex, frameId } of entries) {
      if (failedCoverRenderKeys.has(renderKey)) continue;
      if (activeFrameBySlide.get(slideIndex) !== frameId) continue;
      if (!readyRenderKeys.has(renderKey)) continue;
      if (retriedDecodeKeysRef.current.has(renderKey)) continue;
      retriedDecodeKeysRef.current.add(renderKey);
      mountedAdapter.current?.retryLiveStageSlide?.(slideIndex, frameId);
    }
  }, [deferredDecodeRetries, drawableHostSlides, failedCoverRenderKeys, hostStageKey, readyRenderKeys, useNativeLiveStage]);

  useLayoutEffect(() => {
    if (!activePendingAck || !pendingAckSlide || !hostStageKey || !pendingAckRenderKey) return;
    // Re-verify the cover slide still matches the exact frame that initiated this draw's ACK handshake.
    if (activePendingAck.frameId && slideFrameIdentity(pendingAckSlide) !== activePendingAck.frameId) return;
    const { ackId } = activePendingAck;
    if (ackedCoverIdsRef.current.has(ackId)) return;
    // Wait until StreamingSlide has rendered, committed, AND decoded the cover `<img>` for this exact
    // slide frame before acknowledging Kit to clear/switch slides!
    if (!pendingAckImageReady) return;
    ackedCoverIdsRef.current.add(ackId);
    // Promote the decoded cover into `ackedCover` (keeping `staticSlideOverlay` intact until Kit
    // actually confirms selecting/committing the new slide, so an already-timed-out ACK in Main
    // never drops the previous static fallback slide!).
    const nextAcked = {
      stageKey: hostStageKey,
      ackId,
      slideIndex: pendingAckSlide.slideIndex,
      ...(activePendingAck.frameId ? { frameId: activePendingAck.frameId } : {}),
      slide: pendingAckSlide,
    };
    ackedCoverRef.current = nextAcked;
    updateAckedCover(nextAcked);
    setPendingCoverAck(prev => (prev?.stageKey === hostStageKey && prev.ackId === ackId ? null : prev));
    mountedAdapter.current?.ackLiveStageCover?.(ackId);
  }, [activePendingAck, hostStageKey, pendingAckImageReady, pendingAckRenderKey, pendingAckSlide]);

  /**
   * The shell's language, on the channel the canvas root can read.
   *
   * Published from here rather than from `App` because this is the seam: the
   * canvas is a separate React tree (`createRoot` in `createDesktopCanvas`) and
   * the shell's `LocaleProvider` does not reach into it, so the one component
   * that stands on both sides has to carry the value across. See
   * `canvasLocale.ts`.
   *
   * `document.documentElement.lang` goes with it, because it is the same fact
   * and the audit measured it going wrong: `<html lang="en">` around a shell
   * whose own text had become Chinese (S4-009). The Sheet SDK reads the BCP-47
   * tag (`en-US` / `zh-CN`); an empty lang falls through to Chinese. Nothing in
   * the shell reads it, but assistive technology, hyphenation and the CJK font
   * fallback all do.
   */
  useEffect(() => {
    publishCanvasLocale(locale);
    document.documentElement.lang = canvasLocaleTag(locale) ?? "en-US";
  }, [locale]);

  /**
   * Where the canvas is, for the floating layer to keep out of.
   *
   * The editor reports its chrome in its own coordinates (`canvasSurface.ts`);
   * turning that into something a `position: fixed` panel can use needs the
   * box, and the box is the shell's fact, not the editor's. Measured rather
   * than derived from the layout constants: the canvas is a flex child of a
   * column whose width animates, and the presence would otherwise be reading
   * an arithmetic reconstruction of a box that is right there to measure.
   *
   * `ResizeObserver` and not a resize listener — the box changes when the
   * sidebar collapses and when the docked column opens, neither of which is a
   * window resize. Both change the canvas's width, so both are observed.
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !visible) {
      // Home. Nothing is on screen to keep out of, and a hidden element
      // measures as a zero-sized box at the origin — which, taken literally,
      // is a keep-out region covering the top-left corner.
      publishCanvasBox(null);
      return;
    }
    const measure = () => {
      const rect = host.getBoundingClientRect();
      publishCanvasBox({
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => {
        window.removeEventListener("resize", measure);
        publishCanvasBox(null);
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    // A window resize can change where the box is without changing its size
    // (a narrower window moves nothing here, but a shorter one does not
    // necessarily resize the canvas either while a transition is mid-flight).
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      publishCanvasBox(null);
    };
  }, [visible]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !adapter || mountedAdapter.current === adapter) return;
    mountedAdapter.current?.unmount();
    mountedAdapter.current = adapter;
    void adapter.mount(host);
    return () => {
      // Only a real teardown (the shell itself unmounting) reaches this.
      adapter.unmount();
      if (mountedAdapter.current === adapter) mountedAdapter.current = null;
    };
  }, [adapter]);

  /*
   * Each document's zoom, kept per file (UI-14). The editor reports only what
   * the user changed, so whatever arrives here is a choice worth keeping;
   * `show` below hands it back whenever the file's editor is mounted again —
   * a tab switch, a return to the conversation, a reopen.
   */
  useEffect(() => adapter?.onZoomChange?.(writeDocumentZoom), [adapter]);

  useEffect(() => {
    const active = mountedAdapter.current;
    if (!active) return;
    // `showFileless` is optional: an adapter that cannot render without a file
    // keeps the skeleton rather than pretending. Falling through to `hide()` is
    // what leaves the placeholder in place.
    if (visible && fileless && active.showFileless) {
      active.showFileless({ demo: true, demoStartedAt });
    }
    else if (visible && stage && !file && active.showFileless) active.showFileless({ demo: false });
    else if (visible && file) {
      if (handoffTask) observeStage(handoffTask, "artifactOpening");
      active.show(file, {
        toolbarProfile, zoom: readDocumentZoom(file.id),
        ...(active.supportsLiveStage && handoffTask && { liveStageHandoff: {
          taskId: handoffTask, replacesWorkbook, openingText: openingArtifactLabel, stillOpeningText: stillOpeningArtifactLabel,
          onReady: () => {
            observeStage(handoffTask, "finalFrame");
            const host = hostRef.current;
            const focused = host?.ownerDocument.activeElement;
            if (host && (!focused || focused === host.ownerDocument.body || host.contains(focused))) {
              host.focus({ preventScroll: true });
            }
          },
        } }),
      });
    }
    else active.hide();
  }, [adapter, demoStartedAt, file, fileless, handoffTask, observeStage, openingArtifactLabel,
    replacesWorkbook, stage, stillOpeningArtifactLabel, toolbarProfile, visible]);

  useEffect(() => {
    const active = mountedAdapter.current;
    if (!active?.showLiveStage) return;
    if (useNativeLiveStage && hostStage && hostStageKey) {
      const key = hostStageKey;
      const revisionBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slide.revision]));
      const frameIdBySlide = new Map(drawableHostSlides.map(slide => [slide.slideIndex, slideFrameIdentity(slide)]));
      const drawableFrameBySlide = new Map(
        allHostSlides
          .filter((frame): frame is Extract<HostSlide, { svg: string }> => "svg" in frame)
          .map(frame => [frame.slideIndex, frame]),
      );
      const setSlideStatus = (slideIndex: number, message: string, kind: "failure" | "warning", revision?: number) => {
        const resolvedFrameId = revision !== undefined ? `rev:${revision}` : (frameIdBySlide.get(slideIndex) ?? `rev:undefined`);
        setSlideWarnings(prev => ({
          stageKey: key,
          bySlide: {
            ...(prev?.stageKey === key ? prev.bySlide : {}),
            [slideIndex]: { message, kind, frameId: resolvedFrameId },
          },
        }));
      };
      const clearSlideWarning = (slideIndex: number) => {
        setSlideWarnings(prev => {
          if (!prev || prev.stageKey !== key || !(slideIndex in prev.bySlide)) return prev;
          const next = { ...prev.bySlide };
          delete next[slideIndex];
          return { stageKey: key, bySlide: next };
        });
      };
      active.showLiveStage({
        taskId: hostStage.taskId,
        recovering: stageRecovery?.key === key && !stageRecovery.exhausted,
        onFrameOmitted: loss => reportOmission(key, loss),
        ...(hostStage.epoch !== undefined && { epoch: hostStage.epoch }),
        ...(hostStage.attemptId !== undefined && { attemptId: hostStage.attemptId }),
        slides: drawableHostSlides,
        outlinePlaceholders,
        reset: hostStage.reset,
        orderedCamera: allHostSlides.some(slide => slide.liveProtocol === 2),
        evictedSlideIndexes: allHostSlides.filter(slide => slide.evictedFromCache).map(slide => slide.slideIndex),
        camera,
        statusText: drawingStageLabel,
        ...(liveStageWarning && { warningText: liveStageWarning }),
        onFirstFrame: () => {
          if (stageRecovery?.key === key && hostRef.current) liveStageTraceFor(hostRef.current.ownerDocument).mark(hostStage.taskId, "stage.recovered");
          observeStage(hostStage.taskId, "nativeFrame");
        },
        onSessionFallback: info => {
          if (info?.retrySession && stageRecovery?.key !== key) {
            recoverStage(hostStage.taskId, key);
            return;
          }
          observeStage(hostStage.taskId, "sessionLost");
          setFailedLiveStage({ key, recoverable: Boolean(info?.recoverable) });
        },
        onSessionRecovered: () => setFailedLiveStage(prev => (prev?.key === key && prev.recoverable ? null : prev)),
        deferCoverAck: true,
        onDisplayChange: display => {
          if (display.ackId) {
            if (display.selectedSlideIndex !== null) {
              setPendingCoverAck({
                stageKey: key,
                ackId: display.ackId,
                slideIndex: display.selectedSlideIndex,
                ...(display.ackFrameId ? { frameId: display.ackFrameId } : {}),
              });
            }
            return;
          }
          const prevDisplay = kitDisplayRef.current;
          const nextStaleOnly = Boolean(display.blank && display.staleOnly);
          const isUnchangedDisplay = Boolean(
            prevDisplay?.stageKey === key &&
            prevDisplay.source === "display" &&
            prevDisplay.selectedSlideIndex === display.selectedSlideIndex &&
            prevDisplay.blank === display.blank &&
            Boolean(prevDisplay.staleOnly) === nextStaleOnly,
          );
          // Dismiss `staticSlideOverlay` ONLY on a `drawId`-matched Kit `selected` / `firstChunk`
          // progress confirmation whose acknowledged frame is STILL the current revision (or on
          // `onSlideSuccess` / `onSlideWarning`) — NEVER on a stale superseded draw or untagged sync!
          const ackedCurrent = ackedCoverRef.current;
          const ackedFrameStillCurrent = Boolean(
            ackedCurrent &&
            (!ackedCurrent.frameId || frameIdBySlide.get(ackedCurrent.slideIndex) === ackedCurrent.frameId),
          );
          const kitConfirmedAckedTarget = Boolean(
            ackedCurrent?.stageKey === key &&
            ackedFrameStillCurrent &&
            display.drawId &&
            display.drawId === ackedCurrent.ackId,
          );
          const kitCommittedFreshChunk = Boolean(!display.blank && display.drawId);
          if (kitConfirmedAckedTarget || kitCommittedFreshChunk) {
            updateStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
            setPendingStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
          }
          if (!display.blank && (!isUnchangedDisplay || kitConfirmedAckedTarget)) {
            ackedCoverRef.current = null;
            updateAckedCover(null);
          }
          if (!isUnchangedDisplay) {
            const nextDisplay = {
              stageKey: key,
              selectedSlideIndex: display.selectedSlideIndex,
              blank: display.blank,
              ...(nextStaleOnly ? { staleOnly: true } : {}),
              source: "display" as const,
              revision: prevDisplay?.stageKey === key && prevDisplay.selectedSlideIndex === display.selectedSlideIndex
                ? prevDisplay.revision
                : undefined,
            };
            kitDisplayRef.current = nextDisplay;
            updateKitDisplay(nextDisplay);
          }
        },
        onCoverAckSettled: ackId => {
          setPendingCoverAck(prev => (prev?.stageKey === key && prev.ackId === ackId ? null : prev));
          updateAckedCover(prev => (prev?.stageKey === key && prev.ackId === ackId ? null : prev));
        },
        onSlideFailure: (slideIndex, reason, revision, meta) => {
          const resolvedRevision = revision !== undefined ? revision : revisionBySlide.get(slideIndex);
          const resolvedFrameId = resolvedRevision !== undefined
            ? `rev:${resolvedRevision}`
            : (frameIdBySlide.get(slideIndex) ?? "rev:undefined");
          setSlideStatus(slideIndex, reason, "failure", resolvedRevision);
          if (meta?.coverAckTimeout && meta.untouched) {
            const matchedSlide = drawableFrameBySlide.get(slideIndex);
            if (matchedSlide && slideFrameIdentity(matchedSlide) === resolvedFrameId) {
              const retryRenderKey = `${key}:${slideIndex}:${resolvedFrameId}`;
              if (
                !failedCoverRenderKeysRef.current.has(retryRenderKey) &&
                !retriedDecodeKeysRef.current.has(retryRenderKey)
              ) {
                // Keep each slow-decoding cover mounted invisibly per slide until `img.decode()`
                // resolves so consecutive timeouts never overwrite an earlier slide's retry (R71/R72 P2).
                setDeferredDecodeRetries(prev => ({
                  stageKey: key,
                  bySlide: {
                    ...(prev?.stageKey === key ? prev.bySlide : {}),
                    [slideIndex]: {
                      slideIndex,
                      frameId: resolvedFrameId,
                      slide: matchedSlide,
                      renderKey: retryRenderKey,
                    },
                  },
                }));
              }
            }
          } else {
            setDeferredDecodeRetries(prev => {
              if (!prev || prev.stageKey !== key || !(slideIndex in prev.bySlide)) return prev;
              const nextBySlide = { ...prev.bySlide };
              delete nextBySlide[slideIndex];
              return Object.keys(nextBySlide).length > 0 ? { stageKey: key, bySlide: nextBySlide } : null;
            });
          }
          if (meta?.staticPreviewFallback) {
            const matchedSlide = drawableFrameBySlide.get(slideIndex);
            if (matchedSlide && slideFrameIdentity(matchedSlide) === resolvedFrameId) {
              const currentOverlay = staticSlideOverlayRef.current;
              const alreadyShowing =
                currentOverlay?.stageKey === key &&
                currentOverlay.slideIndex === slideIndex &&
                currentOverlay.frameId === resolvedFrameId;
              if (!alreadyShowing) {
                // Stage the new static fallback in `pendingStaticSlideOverlay` so any previously
                // decoded static overlay (or intact native slide underneath) stays visible until
                // the new static image finishes decoding; if decode fails, the prior view stays intact (R60 P2).
                setPendingStaticSlideOverlay({
                  stageKey: key,
                  slideIndex,
                  frameId: resolvedFrameId,
                  slide: matchedSlide,
                });
              }
            }
          }
          updateKitDisplay(prev => {
            if (prev?.stageKey === key && prev.source === "display") return prev;
            const current = prev?.stageKey === key ? prev : null;
            if (meta?.selectedSlideIndex !== undefined) {
              return {
                stageKey: key,
                selectedSlideIndex: meta.selectedSlideIndex,
                blank: meta.selectedSlideBlank !== false,
                source: "callback",
                revision: meta.selectedSlideIndex === slideIndex
                  ? resolvedRevision
                  : current?.selectedSlideIndex === meta.selectedSlideIndex
                    ? current.revision
                    : undefined,
              };
            }
            if (meta?.selectedSlideBlank === true) {
              // Kit has never selected any slide yet (initial blank deck): follow latest drawable static frame.
              return { stageKey: key, selectedSlideIndex: null, blank: true, source: "callback" };
            }
            if (meta?.untouched) {
              if (current) return current;
              return { stageKey: key, selectedSlideIndex: null, blank: true, source: "callback" };
            }
            // Conservative fallback when a mock/adapter omits Kit selection metadata.
            return { stageKey: key, selectedSlideIndex: slideIndex, blank: true, source: "callback", revision: resolvedRevision };
          });
        },
        onSlideWarning: (slideIndex, missingAssets, revision) => {
          const resolvedRevision = revision !== undefined ? revision : revisionBySlide.get(slideIndex);
          ackedCoverRef.current = null;
          updateAckedCover(null);
          setDeferredDecodeRetries(prev => {
            if (!prev || prev.stageKey !== key || !(slideIndex in prev.bySlide)) return prev;
            const nextBySlide = { ...prev.bySlide };
            delete nextBySlide[slideIndex];
            return Object.keys(nextBySlide).length > 0 ? { stageKey: key, bySlide: nextBySlide } : null;
          });
          updateStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
          setPendingStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
          setSlideStatus(
            slideIndex,
            missingAssets[0] ?? t("pptx.stage.previewTooLarge", { slide: slideIndex + 1 }),
            "warning",
            resolvedRevision,
          );
          updateKitDisplay(prev => {
            if (prev?.stageKey === key && prev.source === "display") return prev;
            return { stageKey: key, selectedSlideIndex: slideIndex, blank: false, source: "callback", revision: resolvedRevision };
          });
        },
        onSlideSuccess: (slideIndex, revision) => {
          const resolvedRevision = revision !== undefined ? revision : revisionBySlide.get(slideIndex);
          ackedCoverRef.current = null;
          updateAckedCover(null);
          setDeferredDecodeRetries(prev => {
            if (!prev || prev.stageKey !== key || !(slideIndex in prev.bySlide)) return prev;
            const nextBySlide = { ...prev.bySlide };
            delete nextBySlide[slideIndex];
            return Object.keys(nextBySlide).length > 0 ? { stageKey: key, bySlide: nextBySlide } : null;
          });
          updateStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
          setPendingStaticSlideOverlay(prev => (prev?.stageKey === key ? null : prev));
          clearSlideWarning(slideIndex);
          updateKitDisplay(prev => {
            if (prev?.stageKey === key && prev.source === "display") return prev;
            return { stageKey: key, selectedSlideIndex: slideIndex, blank: false, source: "callback", revision: resolvedRevision };
          });
        },
      });
    } else if (prewarmTaskId && prewarmType === "pptx" && !drawableHostSlides.length) {
      active.showLiveStage({ prewarm: true, taskId: prewarmTaskId, slides: [], statusText: beingDrawnLabel });
    } else {
      active.showLiveStage(null);
    }
  }, [adapter, allHostSlides, beingDrawnLabel, camera, drawableHostSlides, drawingStageLabel, hostStage?.attemptId, hostStage?.epoch, hostStage?.reset, hostStage?.taskId, hostStageKey, liveStageWarning, observeStage, outlinePlaceholders, prewarmTaskId, prewarmType, recoverStage, reportOmission, stageRecovery, t, useNativeLiveStage]);

  const openingFinalLabel = t("shell.canvas.live.openingFinal");
  const retryLabel = t("shell.liveStage.retry");
  const closeLabel = t("shell.liveStage.close");
  const liveWorkbookLabel = t("shell.canvas.live.sheet");
  const liveDocumentLabel = t("shell.canvas.live.doc");

  useEffect(() => {
    const active = mountedAdapter.current;
    if (!active?.showLiveWorkbookStage) return;
    if (useNativeWorkbookLiveStage && hostWorkbookStage && workbookStageKey) {
      const key = workbookStageKey;
      active.showLiveWorkbookStage({
        taskId: hostWorkbookStage.taskId,
        ...(hostWorkbookStage.attemptId ? { attemptId: hostWorkbookStage.attemptId } : {}),
        regions: hostWorkbookStage.regions,
        camera,
        recovering: stageRecovery?.key === key && !stageRecovery.exhausted,
        onFrameOmitted: loss => reportOmission(key, loss),
        statusText: hostWorkbookStage.statusText,
        openingFinalText: openingFinalLabel,
        ...(hostWorkbookStage.failureText ? { failureText: hostWorkbookStage.failureText } : {}),
        retryLabel,
        closeLabel,
        onRetry: hostWorkbookStage.onRetry,
        onClose: hostWorkbookStage.onClose,
        onFirstFrame: () => {
          if (stageRecovery?.key === key && hostRef.current) liveStageTraceFor(hostRef.current.ownerDocument).mark(hostWorkbookStage.taskId, "stage.recovered");
          observeStage(hostWorkbookStage.taskId, "nativeFrame");
        },
        onSessionFallback: () => recoverStage(hostWorkbookStage.taskId, key),
      });
    } else if (prewarmTaskId && prewarmType === "xlsx" && !hostWorkbookStage?.regions.length) {
      active.showLiveWorkbookStage({ prewarm: true, taskId: prewarmTaskId, regions: [], statusText: liveWorkbookLabel });
    } else {
      active.showLiveWorkbookStage(null);
    }
  }, [adapter, camera, closeLabel, hostWorkbookStage, liveWorkbookLabel, observeStage, openingFinalLabel, prewarmTaskId, prewarmType, recoverStage, reportOmission, retryLabel, stageRecovery, useNativeWorkbookLiveStage, workbookStageKey]);

  useEffect(() => {
    const active = mountedAdapter.current;
    if (!active?.showLiveDocumentStage) return;
    if (useNativeDocumentLiveStage && hostDocumentStage && documentStageKey) {
      const key = documentStageKey;
      active.showLiveDocumentStage({
        taskId: hostDocumentStage.taskId,
        ...(hostDocumentStage.attemptId ? { attemptId: hostDocumentStage.attemptId } : {}),
        blocks: hostDocumentStage.blocks,
        camera,
        recovering: stageRecovery?.key === key && !stageRecovery.exhausted,
        onFrameOmitted: loss => reportOmission(key, loss),
        statusText: rewritingWordText ?? hostDocumentStage.statusText,
        openingFinalText: openingFinalLabel,
        ...(hostDocumentStage.failureText ? { failureText: hostDocumentStage.failureText } : {}),
        retryLabel,
        closeLabel,
        onRetry: hostDocumentStage.onRetry,
        onClose: hostDocumentStage.onClose,
        onFirstFrame: () => {
          if (stageRecovery?.key === key && hostRef.current) liveStageTraceFor(hostRef.current.ownerDocument).mark(hostDocumentStage.taskId, "stage.recovered");
          observeStage(hostDocumentStage.taskId, "nativeFrame");
        },
        onFallbackPainted: sequence => setWordFallbackPainted({ key, sequence }),
        onSessionFallback: () => recoverStage(hostDocumentStage.taskId, key),
      });
    } else if (prewarmTaskId && prewarmType === "docx" && !hostDocumentStage?.blocks.length) {
      active.showLiveDocumentStage({ prewarm: true, taskId: prewarmTaskId, blocks: [], statusText: liveDocumentLabel });
    } else {
      active.showLiveDocumentStage(null);
    }
  }, [adapter, camera, closeLabel, documentStageKey, hostDocumentStage, liveDocumentLabel, observeStage, openingFinalLabel, prewarmTaskId, prewarmType, recoverStage, reportOmission, retryLabel, rewritingWordText, stageRecovery, useNativeDocumentLiveStage]);

  // A native stage fades directly into the editor. Only a non-native handoff needs the snapshot.
  const draftHandoff = Boolean(handoffTask && nativeStageTaskId !== handoffTask && adapter?.supportsLiveStage);
  const renderDraft = draftActive || draftHandoff ? draft : undefined;
  const openingDraft = pendingArtifact || draftHandoff;
  const advisory = draft?.suite === "slides" ? draft.slides[draft.currentIndex]?.advisory : undefined;
  const showAdvisory = Boolean(advisory?.draft && camera.mode === "following" && !stageTask?.outcome);
  const coverWordReset = rewritingWord && receivedDraft?.suite === "doc";
  const nativePainted = observedLifecycle?.phase === "native" || (pendingArtifact && nativeStageTaskId === stageTaskId);
  const nativePresentation = useNativeLiveStage && nativePainted;
  const pipSlide = nativePresentation && camera.mode === "following" && !stageTask?.outcome && draft?.suite === "slides"
    ? draft.slides.find(slide => slide.state !== "ready" && slide.advisory?.draft) : undefined;
  const pipFrame = pipSlide?.advisory?.draft;
  const pipKey = pipFrame ? `${hostStageKey}:${pipFrame.slideIndex}` : undefined;
  const [dismissedPipKey, dismissPip] = useState<string>();
  // The native error banner owns Retry and Close. Reveal the draft again if that stage goes away.
  const nativeFailure = Boolean((useNativeDocumentLiveStage && hostDocumentStage?.failureText) ||
    (useNativeWorkbookLiveStage && hostWorkbookStage?.failureText));
  const slideCover = draft?.suite === "slides" && (coverLayers.some(layer => layer.visible) || (!useNativeLiveStage && hasHostSlides));
  const concealDraft = !draftHandoff && (nativeFailure || nativePresentation ||
    (!showAdvisory && !coverWordReset && observedLifecycle?.phase !== "frozen" &&
      ((nativePainted && anyNativeLiveStage) || slideCover)));
  const canceled = stageTask?.outcome === "stopped";
  const currentIssues = previewIssues?.filter(issue => issue.taskId === stageTaskId) ?? [];
  const cacheEvicted = currentIssues.some(issue => issue.kind === "cache");
  const omissionCount = (frameLoss && [hostStageKey, workbookStageKey, documentStageKey].includes(frameLoss.key)
    ? frameLoss.losses.length : 0) + currentIssues.filter(issue => issue.kind !== "cache").length;
  const canInspect = Boolean(draftActive && renderDraft && !stageTask?.outcome && !nativeFailure);
  const nativeVisible = concealDraft && anyNativeLiveStage;
  const sections = draft?.suite === "doc" ? draft.outline ?? [] : [];
  const progress = sectionProgress(draft?.suite === "doc" ? draft.blocks : [], sections);
  const cameraRef = useRef<HTMLDivElement>(null);
  const slideBar = useRef<HTMLDivElement>(null);
  const dockPresentation = canInspect && nativePresentation;
  const dockCamera = canInspect && nativeVisible;
  useLayoutEffect(() => {
    const host = hostRef.current;
    const controls = cameraRef.current;
    if (!dockCamera || !host || !controls) return;
    // The adapter owns the status text. Reserve the controls' full box, including
    // both gutters, without coupling the first row to the optional warning below.
    const measure = () => {
      const width = Math.ceil(controls.getBoundingClientRect().width);
      host.style.setProperty("--shell-live-deck-note-end-pad", `${width}px`);
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(controls, { box: "border-box" });
    return () => {
      observer?.disconnect();
      host.style.removeProperty("--shell-live-deck-note-end-pad");
    };
  }, [dockCamera]);
  const currentSlideIndex = kitDisplay?.stageKey === hostStageKey ? kitDisplay?.selectedSlideIndex : null;
  useEffect(() => {
    slideBar.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [currentSlideIndex, dockPresentation, camera.mode]);
  const outlineStates = new Map(stageTask?.outline?.map(page => [page.slide, page.state]));
  const completedSlides = draft?.suite === "slides" ? draft.slides.filter(slide => slide.state === "ready").length : 0;
  const completedBlocks = draft?.suite === "doc" ? Math.floor(draft.blocks.length / 5) * 5 : 0;
  const sheetAnnouncement = draft?.suite === "sheet"
    ? draft.sheets[camera.inspectingSheet ?? camera.sheet ?? draft.activeSheet]?.name : undefined;
  const announcement = showAdvisory ? t((advisory?.update.round ?? 0) > 0 ? "shell.liveStage.repairing" : "shell.liveStage.drafting")
    : completedSlides ? t("shell.liveStage.announceSlides", { count: completedSlides })
    : completedBlocks ? t("shell.liveStage.announceBlocks", { count: completedBlocks }) : sheetAnnouncement;
  const inspect = () => {
    if (canInspect && !nativeVisible && camera.mode === "following") sendCamera({ kind: "inspect" });
  };
  const wheel = useRef({ delta: 0, frame: 0, revision: 0 });
  useEffect(() => () => {
    const pending = wheel.current;
    if (pending.frame) cancelAnimationFrame(pending.frame);
    pending.frame = pending.delta = 0;
    pending.revision++;
  }, [documentStageKey, dockCamera]);
  const inspectWheel = (delta: number) => {
    if (!nativeVisible) return inspect();
    if (!canInspect || !useNativeDocumentLiveStage || !delta) return;
    if (delta < -2 && camera.mode === "following") sendCamera({ kind: "inspect" });
    const pending = wheel.current;
    pending.delta += delta;
    pending.revision++;
    if (pending.frame) return;
    pending.frame = requestAnimationFrame(() => {
      const { delta, revision } = pending;
      pending.frame = pending.delta = 0;
      void mountedAdapter.current?.scrollLiveDocumentStage?.(delta).then(result => {
        if (pending.revision === revision && delta > 0 && result?.atBottom && camera.mode === "paused") {
          sendCamera({ kind: "resume", at: performance.now() });
        }
      }).catch(() => {});
    });
  };

  return (
    <div
      ref={hostRef}
      className="shell-canvas"
      data-canvas-host="true"
      data-file-type={file?.type ?? "doc"}
      role="document"
      tabIndex={-1}
      aria-label={file ? file.name : t("shell.canvas.documentAria")}
      onWheelCapture={event => {
        if (!(event.target as HTMLElement).closest(".dx-live-stage-camera")) inspectWheel(event.deltaY);
      }}
      onPointerDownCapture={event => {
        if (!(event.target as HTMLElement).closest(".dx-live-stage-camera")) inspect();
      }}
      onKeyDownCapture={event => {
        if (["PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) inspect();
      }}
    >
      {renderDraft && <DraftStage key={draftTaskId}
        model={openingDraft && renderDraft.suite === "slides" ? { ...renderDraft, statusText: openingArtifactLabel } : renderDraft}
        concealed={concealDraft && !canceled}
        coveringReset={coverWordReset}
        quiet={documentHidden || !canInspect || Boolean(stageTask?.question) || camera.mode === "paused"}
        camera={camera} onInspectSheet={sheet => sendCamera({ kind: "inspect", sheet })} />}
      {pipFrame && pipKey !== dismissedPipKey && <aside className="dx-live-stage-pip"
        data-live-stage-draft-pip="true" style={{ insetBlockStart: liveStageHeaderHeight + 8 }}>
        <div className="dx-live-stage-pip-head">
          <span>
            {t((pipSlide?.advisory?.update.round ?? 0) > 0 ? "shell.liveStage.draftPipRepairLabel" : "shell.liveStage.draftPipLabel",
              { slide: pipFrame.slideIndex + 1 })}
          </span>
          <button type="button" className="dx-btn" data-act="live-stage-close-pip"
            aria-label={t("shell.liveStage.close")} data-tooltip={t("shell.liveStage.close")} title={t("shell.liveStage.close")} onClick={() => dismissPip(pipKey)}>×</button>
        </div>
        <div className="dx-live-stage-pip-art">
          <PresentationStage streamedSlide={pipFrame} previewImageClass="dx-draft-slide-image" />
        </div>
      </aside>}
      {draftActive && <span className="dx-live-stage-announcement" aria-live="polite" aria-atomic="true">{announcement}</span>}
      {draftActive && rewritingWorkbook && !stageTask?.outcome && <p className="dx-live-stage-notice" role="status">
        {t("shell.liveStage.rewritingWorkbook")}
      </p>}
      {draftActive && rewritingWordText && !useNativeDocumentLiveStage && <p className="dx-live-stage-notice" role="status">
        {rewritingWordText}
      </p>}
      {openingDraft && (renderDraft?.suite !== "slides" || concealDraft) && <p className="dx-live-stage-notice" role="status">
        {openingArtifactLabel}
      </p>}
      {draftActive && (canceled || omissionCount > 0 || cacheEvicted) && <p className="dx-live-stage-notice" role="status">
        {canceled ? t("shell.liveStage.canceled") : omissionCount > 0
          ? t("shell.liveStage.pendingInFinal", { count: omissionCount }) : t("shell.liveStage.cacheEvicted")}
      </p>}
      {canInspect && <div ref={cameraRef} className="dx-live-stage-camera"
        data-stage-suite={dockCamera ? nativePresentation ? "presentation" : useNativeWorkbookLiveStage ? "sheet" : "document" : undefined}>
        {nativePresentation && draft?.suite === "slides" && draft.totalSlides > 0 &&
          <div ref={slideBar} className="dx-live-stage-slide-bar" data-live-stage-slide-bar="true"
            role="group" aria-label={t("shell.liveStage.slideProgressAria")}>
            {draft.slides.map(slide => {
              const number = slide.index + 1;
              const outlineState = outlineStates.get(number);
              const state = slide.state === "ready" ? "ready" :
                outlineState === "repairing" || (slide.advisory?.update.round ?? 0) > 0 ? "repairing" :
                outlineState === "generating" || slide.state === "drafting" ? "generating" : "queued";
              const label = t("shell.liveStage.slidePillAria", { slide: number });
              return <button key={number} type="button" className="dx-btn dx-live-stage-slide-pill"
                data-act="live-slide-focus" data-slide-state={state} data-slide={number}
                aria-current={(currentSlideIndex ?? 0) === slide.index ? "true" : undefined}
                aria-label={slide.title ? `${label}: ${slide.title}` : label} title={slide.title || label}
                onClick={() => sendCamera({ kind: "inspect", slide: slide.index })}>{number}</button>;
            })}
          </div>}
        {dockCamera && draft?.suite === "sheet" && draft.sheets.length > 1 &&
          <div className="dx-live-stage-slide-bar" role="group" aria-label={t("shell.liveStage.sheets")}>
            {draft.sheets.map((sheet, index) => (
              <button key={sheet.name} className="dx-btn dx-live-stage-slide-pill" type="button" data-act="live-sheet-focus"
                title={sheet.name} data-sheet-state={sheet.state}
                aria-pressed={(camera.inspectingSheet ?? camera.sheet ?? draft.activeSheet) === index}
                aria-current={(camera.inspectingSheet ?? camera.sheet ?? draft.activeSheet) === index}
                onClick={() => sendCamera({ kind: "inspect", sheet: index })}>{sheet.name}
                {sheet.state !== "planned" && <span aria-hidden="true">{sheet.state === "done" ? "✓" : ""}</span>}
              </button>
            ))}
          </div>}
        {dockCamera && sections.length >= 2 &&
          <div className="dx-live-stage-slide-bar" data-live-stage-section-bar="true" role="group" aria-label={t("shell.liveStage.sections")}>
            {sections.map((section, index) => <button key={index} type="button" className="dx-btn dx-live-stage-slide-pill"
              data-act="live-section-focus" data-section-state={progress.states[index]} title={section}
              aria-current={(camera.inspectingSection ?? progress.focus) === index}
              aria-label={t("shell.liveStage.sectionPill", { index: index + 1, section })}
              onClick={() => sendCamera({ kind: "inspect", section: index })}>{index + 1}</button>)}
          </div>}
        {camera.mode === "paused" && <button type="button" className="dx-btn" data-act="live-stage-follow"
          onClick={() => sendCamera({ kind: "resume", at: performance.now() })}>{t("shell.liveStage.backToLive")}</button>}
      </div>}
      {visible && stage && !file && hostStage && !useNativeLiveStage && allHostSlides.length > 0 ?
        <PresentationStage
          key={hostStageKey ?? hostStage.taskId}
          streamedSlide={staticFallbackSlide}
          warningText={unavailableSlideWarning}
        /> :
        preSlideGeneratingTask ?
          <CanvasPlaceholder type={preStreamStageKind} mode="generating" task={preSlideGeneratingTask} /> :
        visible && stage && !file && hostStage && coverLayers.length > 0 ?
          coverLayers.map(layer => (
            <div
              key={layer.renderKey}
              style={{
                position: "absolute",
                inset: 0,
                zIndex: layer.zIndex,
                display: "flex",
                flexDirection: "column",
                background: "var(--shell-sunken)",
                opacity: layer.visible ? 1 : 0,
                pointerEvents: layer.visible ? "auto" : "none",
              }}
              {...(layer.role === "static"
                ? { "data-live-stage-static-cover": "true" }
                : layer.role === "retained"
                  ? { "data-live-stage-retained-cover": "true" }
                  : { "data-live-stage-prepare-cover": "true" })}
              data-live-stage-cover-slide={String(layer.slide.slideIndex)}
              data-live-stage-cover-ready={layer.visible ? "true" : "false"}
            >
              <PresentationStage
                key={layer.renderKey}
                streamedSlide={layer.slide}
                warningText={liveStageWarning}
                renderKey={layer.renderKey}
                onImageReady={readyKey => {
                  setReadyRenderKeys(prev => {
                    if (prev.has(readyKey)) return prev;
                    const next = new Set(prev);
                    next.add(readyKey);
                    return next;
                  });
                }}
                onImageError={failedKey => {
                  setFailedCoverRenderKeys(prev => {
                    if (prev.has(failedKey)) return prev;
                    const next = new Set(prev);
                    next.add(failedKey);
                    failedCoverRenderKeysRef.current = next;
                    return next;
                  });
                }}
              />
            </div>
          )) :
          adapter ? null : <HostPlaceholder type={file?.type ?? "doc"} />}
    </div>
  );
}

function HostPlaceholder({ type }: { type: FileMeta["type"] }) {
  const preview = generatingStagePreview();
  if (!preview) return <CanvasPlaceholder type={type} />;
  return <CanvasPlaceholder type={preview.kind} mode="generating" task={fixtureGenerationTask(preview.phase, preview.kind)} />;
}
