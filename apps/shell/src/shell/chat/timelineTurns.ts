import type { AgentTask } from "../../shared/uiPort";
import type { ImageSeries } from "../image/useImageSeries";
import { RUN_TITLE_KEY, runStateOf } from "./runState";
import { buildTurns, type Turn } from "./buildTurns";
import { humanizeRunError } from "./humanizeRunError";

export type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface TimelineTurn {
  id: string;
  /** User prompt shown as the preview card heading. */
  title: string;
  /** Paired assistant reply or run status summary shown below the heading. */
  preview: string;
}

export interface TimelineAnchor {
  id: string;
  top: number;
}

export const TICK_BASE_WIDTH = 7;
export const TICK_ACTIVE_WIDTH = 13;
export const TICK_MAX_WIDTH = 22;
export const FISHEYE_RADIUS = 3.2;
export const IDEAL_TICK_STEP = 14;
export const MIN_TICK_STEP = 8;
export const RAIL_EDGE_PADDING = 16;

function normalizeInline(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function runPreview(run: AgentTask, t: Translate): string {
  const state = runStateOf(run);
  if (run.error?.trim()) return humanizeRunError(run, t);
  const parts: string[] = [];
  if (state) parts.push(t(RUN_TITLE_KEY[state]));
  const detail = normalizeInline(run.artifact?.name ?? run.targetFileName ?? run.phase);
  if (detail && !parts.includes(detail)) parts.push(detail);
  return parts.join(" · ");
}

/**
 * Projects a conversation's transcript into one timeline entry per user turn.
 *
 * Standard conversations group each user message with the agent replies that
 * follow it (falling back to the matching run summary when no text reply
 * exists yet). Image conversations map one entry per prompt batch.
 */
export function deriveTimelineTurns({
  task,
  runs = [],
  turns,
  imageSeries,
  t,
}: {
  task: AgentTask | null;
  runs?: readonly AgentTask[];
  turns?: readonly Turn[];
  imageSeries: ImageSeries | null;
  t: Translate;
}): TimelineTurn[] {
  if (!task) return [];

  if (task.documentType === "img" && imageSeries) {
    return imageSeries.batches.map((batch) => {
      const title = normalizeInline(batch.prompt) || t("dx.timeline.untitledTurn");
      let preview = "";
      if (batch.versions.length > 0) {
        preview = batch.versions.map((version) => version.file.name).join(" · ");
      } else if (batch.status === "running") {
        preview = t("shell.imageWs.creatingEllipsis");
      } else if (batch.status === "failed") {
        preview = t("shell.imageWs.failed");
      } else if (batch.status === "cancelled") {
        preview = t("shell.imageWs.stopped");
      }
      return { id: batch.id, title, preview };
    });
  }

  return (turns ?? buildTurns(task.messages, runs)).flatMap(turn => {
    const userMessage = turn.user;
    if (!userMessage) return [];
    const title =
      normalizeInline(userMessage.text) ||
      normalizeInline(userMessage.reference?.text) ||
      normalizeInline(userMessage.reference?.label) ||
      t("dx.timeline.untitledTurn");

    const run = turn.attempts.at(-1);
    const preview = turn.reply.map(message => normalizeInline(message.text)).join(" ") ||
      (run ? runPreview(run, t) : turn.preamble.map(message => normalizeInline(message.text)).join(" "));
    return [{ id: turn.id, title, preview }];
  });
}

/**
 * Computes a tick's visual width in px using a raised-cosine fisheye bell
 * around the pointer index when hovering/scrubbing.
 */
export function tickWidthFor(
  index: number,
  {
    pointerIndex,
    hoveredIndex,
    activeIndex,
    reduceMotion,
  }: {
    pointerIndex: number | null;
    hoveredIndex: number | null;
    activeIndex: number;
    reduceMotion: boolean;
  },
): number {
  if (pointerIndex !== null) {
    if (reduceMotion) {
      if (index === hoveredIndex) return TICK_MAX_WIDTH;
      return index === activeIndex ? TICK_ACTIVE_WIDTH : TICK_BASE_WIDTH;
    }
    const distance = Math.abs(index - pointerIndex);
    if (distance < FISHEYE_RADIUS) {
      const weight = 0.5 * (1 + Math.cos((Math.PI * distance) / FISHEYE_RADIUS));
      const base = index === activeIndex ? TICK_ACTIVE_WIDTH : TICK_BASE_WIDTH;
      return Math.round((base + (TICK_MAX_WIDTH - base) * weight) * 10) / 10;
    }
  }
  return index === activeIndex ? TICK_ACTIVE_WIDTH : TICK_BASE_WIDTH;
}

export interface RailMetrics {
  step: number;
  trackHeight: number;
  visibleHeight: number;
  overflows: boolean;
}

/**
 * Fits ticks inside the scroll viewport by tightening spacing down to
 * `MIN_TICK_STEP`, and switches to panned mode when very long conversations
 * still exceed the viewport height.
 */
export function computeRailMetrics(turnCount: number, viewportHeight: number): RailMetrics {
  const safeHeight = Math.max(48, viewportHeight - RAIL_EDGE_PADDING * 2);
  if (turnCount <= 0) {
    return { step: IDEAL_TICK_STEP, trackHeight: 0, visibleHeight: 0, overflows: false };
  }
  const idealHeight = turnCount * IDEAL_TICK_STEP;
  if (idealHeight <= safeHeight) {
    return { step: IDEAL_TICK_STEP, trackHeight: idealHeight, visibleHeight: idealHeight, overflows: false };
  }
  const fittedStep = Math.floor(safeHeight / turnCount);
  const step = Math.max(MIN_TICK_STEP, fittedStep);
  const trackHeight = turnCount * step;
  const overflows = trackHeight > safeHeight;
  return {
    step,
    trackHeight,
    visibleHeight: overflows ? safeHeight : trackHeight,
    overflows,
  };
}

/** Negative vertical offset applied to the inner track when the rail overflows. */
export function computeTrackPanOffset(focusIndex: number, metrics: RailMetrics): number {
  if (!metrics.overflows || metrics.trackHeight <= metrics.visibleHeight) return 0;
  const centerY = (focusIndex + 0.5) * metrics.step;
  const desired = metrics.visibleHeight / 2 - centerY;
  const minOffset = metrics.visibleHeight - metrics.trackHeight;
  return Math.max(minOffset, Math.min(0, Math.round(desired)));
}

/**
 * Resolves which turn is currently in view from scroll geometry and measured
 * turn anchor offsets inside the scroll container.
 */
export function findActiveTurnIndex(
  scrollTop: number,
  viewportHeight: number,
  scrollHeight: number,
  anchors: readonly TimelineAnchor[],
): number {
  if (anchors.length === 0) return -1;
  if (scrollHeight - scrollTop - viewportHeight <= 8) return anchors.length - 1;
  const probe = scrollTop + Math.min(viewportHeight * 0.28, 120);
  let active = 0;
  for (let index = 0; index < anchors.length; index += 1) {
    if (anchors[index].top <= probe) active = index;
    else break;
  }
  return active;
}
