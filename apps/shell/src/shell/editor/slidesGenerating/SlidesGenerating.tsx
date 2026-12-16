import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { DesktopTask } from "../../../shared/types";
import { useT } from "@officedex/ui-shared/i18n";
import { AttentionOverlay } from "../../agent/attentionOverlay";
import { OdMark } from "../../agent/OdMark";
import { useCanvasDocumentHidden } from "../useCanvasDocumentHidden";
import { generatingStageKindForDocumentType } from "./agentTaskAdapter";
import { gazeToward } from "./markGaze";
import {
  pickSpot,
  riderCandidates,
  ringEdgeRects,
  type Rect,
  type RiderTarget,
} from "./markPlacement";
import {
  generationCanvasPhase,
  generationMotionQuiet,
  type GenerationCanvasPhase,
} from "./pptxGenerationPhase";
import { slideCopyFromTask } from "./slideCopy";
import type { GeneratingStageKind } from "./slidesGeneratingPreview";
import "./slidesGenerating.css";

const MARK_SIZE = 128;
const PILL_MARK_SIZE = 20;
const PHASE_STATUS: Record<GeneratingStageKind, Record<GenerationCanvasPhase, string>> = {
  slides: {
    research: "shell.canvas.gen.research",
    outline: "shell.canvas.gen.outline",
    writing: "shell.canvas.gen.writing",
    drawing: "shell.canvas.gen.drawing",
    polish: "shell.canvas.gen.polish",
  },
  doc: {
    research: "shell.canvas.gen.research",
    outline: "shell.canvas.gen.doc.outline",
    writing: "shell.canvas.gen.doc.writing",
    drawing: "shell.canvas.gen.doc.drawing",
    polish: "shell.canvas.gen.doc.polish",
  },
  sheet: {
    research: "shell.canvas.gen.research",
    outline: "shell.canvas.gen.sheet.outline",
    writing: "shell.canvas.gen.sheet.writing",
    drawing: "shell.canvas.gen.sheet.drawing",
    polish: "shell.canvas.gen.sheet.polish",
  },
};

const SHEET_COLUMNS = ["", "A", "B", "C", "D", "E", "F"] as const;
const DOC_OUTLINE_WIDTHS = [74, 62, 84, 58, 70] as const;
const SHEET_ROW_WIDTHS: ReadonlyArray<readonly number[]> = [
  [68, 52, 48, 60, 56, 44],
  [82, 46, 54, 52, 62, 48],
  [74, 58, 42, 64, 50, 52],
  [64, 50, 58, 46, 54, 40],
  [78, 54, 50, 58, 48, 46],
  [70, 48, 62, 50, 58, 44],
];

function shownNow(element: Element | null, root: HTMLElement): boolean {
  if (!element || !(element as HTMLElement).offsetParent) return false;
  for (let node: Element | null = element; node && node !== root; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) < 0.05) return false;
  }
  return true;
}

function localBox(element: Element, origin: DOMRect): Rect {
  const rect = element.getBoundingClientRect();
  return { x: rect.left - origin.left, y: rect.top - origin.top, w: rect.width, h: rect.height };
}

export interface GeneratingStageProps {
  task: DesktopTask;
  kind?: GeneratingStageKind;
}

export function GeneratingStage({ task, kind }: GeneratingStageProps) {
  const t = useT();
  const stageKind: GeneratingStageKind = kind ?? generatingStageKindForDocumentType(task.documentType) ?? "slides";
  const phase = generationCanvasPhase(task) ?? "outline";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(handle);
  }, []);
  // The run is stopped at a confirmation: nothing is being drafted, so the
  // canvas says what the card beside it says and holds still (UX30-05).
  const waiting = task.status === "question" || task.status === "plan_review";
  const hidden = useCanvasDocumentHidden();
  const quiet = hidden || waiting || (generationMotionQuiet(task, now) && (phase === "drawing" || phase === "polish"));
  const status = t(waiting ? "shell.canvas.gen.waiting" : PHASE_STATUS[stageKind][phase]);
  const copy = slideCopyFromTask(task, phase);
  const showSideRail = phase !== "research" && (stageKind === "slides" || stageKind === "doc");
  const showPaper = phase !== "research";
  const thumbCount = Math.min(8, Math.max(5, copy.totalSlides));
  const currentThumb = Math.max(0, Math.min(thumbCount - 1, copy.currentSlide - 1));

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const riderRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const copyRef = useRef<HTMLDivElement>(null);
  const visualRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<AttentionOverlay | null>(null);
  const ringRectRef = useRef<Rect | null>(null);
  const lastPointRef = useRef({ x: 40, y: 40 });
  const riderTargetRef = useRef<RiderTarget | null>(null);
  const focusRef = useRef<{ x: number; y: number; sweep: number | null } | null>(null);

  const [land, setLand] = useState(false);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const overlay = new AttentionOverlay(stage);
    overlayRef.current = overlay;
    return () => {
      overlay.dispose();
      overlayRef.current = null;
    };
  }, []);

  const place = () => {
    const stage = stageRef.current;
    const slide = slideRef.current;
    const rider = riderRef.current;
    if (!stage) return;
    const origin = stage.getBoundingClientRect();
    const boxOf = (el: Element | null): Rect | null => (el ? localBox(el, origin) : null);
    const stageBox: Rect = { x: 0, y: 0, w: stage.clientWidth, h: stage.clientHeight };

    const targets: Record<string, Rect | null> = {
      panel: boxOf(panelRef.current),
      copy: boxOf(copyRef.current),
      visual: boxOf(visualRef.current),
      slide: slide ? boxOf(slide) : stageBox,
    };

    const ringAnchor = phase === "research" ? "panel" : "slide";
    const cursorAnchor = phase === "writing" ? "copy"
      : phase === "drawing" ? "visual"
      : ringAnchor;
    let ringTarget = targets[ringAnchor] ?? targets.slide;
    if (!ringTarget || ringTarget.w < 2 || ringTarget.h < 2) ringTarget = targets.slide ?? stageBox;
    if (!ringTarget) return;
    let cursorTarget = targets[cursorAnchor] ?? ringTarget;
    if (!cursorTarget || cursorTarget.w < 2 || cursorTarget.h < 2) cursorTarget = ringTarget;

    const inset = ringAnchor === "slide" && stageKind !== "sheet";
    const px = cursorTarget.x + cursorTarget.w * (phase === "writing" ? 0.28 : 0.5);
    const py = cursorTarget.y + cursorTarget.h * 0.42;
    lastPointRef.current = { x: px, y: py };
    riderTargetRef.current = inset ? { ...ringTarget, inset: true } : cursorTarget;

    const cursor = cursorRef.current;
    if (cursor && !quiet) {
      cursor.classList.add("is-on", "is-move");
      cursor.style.transform = `translate(${Math.round(px)}px, ${Math.round(py)}px)`;
      cursor.classList.remove("is-click");
      void cursor.offsetWidth;
      cursor.classList.add("is-click");
    } else if (cursor) {
      cursor.classList.remove("is-on");
    }

    const overlay = overlayRef.current;
    if (overlay && !quiet) {
      const ring = { x: ringTarget.x - 8, y: ringTarget.y - 8, w: ringTarget.w, h: ringTarget.h };
      ringRectRef.current = ring;
      overlay.focus({ left: ring.x, top: ring.y, width: Math.max(1, ringTarget.w + 16), height: Math.max(1, ringTarget.h + 16), radius: 14 });
    } else {
      ringRectRef.current = null;
      overlay?.hide(true);
    }

    focusRef.current = { x: cursorTarget.x + cursorTarget.w * 0.5, y: cursorTarget.y + cursorTarget.h * 0.5, sweep: null };

    if (!rider) return;

    const blocks: Rect[] = [];
    const push = (rect: DOMRect | Rect, soft: boolean) => {
      const local: Rect = "left" in rect
        ? { x: rect.left - origin.left, y: rect.top - origin.top, w: rect.width, h: rect.height, soft }
        : { ...rect, soft };
      if (local.w < 1.5 || local.h < 1.5) return;
      blocks.push(local);
    };

    if (panelRef.current && (phase === "research" || shownNow(panelRef.current, stage))) {
      push(panelRef.current.getBoundingClientRect(), false);
    }
    if (stageKind === "sheet" && slide) {
      const sheetHead = slide.querySelector(".shell-gen-sheet-row--head");
      if (sheetHead) push(sheetHead.getBoundingClientRect(), false);
      for (const gutter of slide.querySelectorAll(".shell-gen-sheet-cell.is-gutter")) {
        push(gutter.getBoundingClientRect(), false);
      }
    }
    if (ringRectRef.current) blocks.push(...ringEdgeRects(ringRectRef.current));

    const size = rider.offsetWidth || MARK_SIZE;
    const maxX = stage.clientWidth - size - 6;
    const maxY = stage.clientHeight - size - 6;
    const fits = (x: number, y: number) => x >= 4 && y >= 4 && x <= maxX && y <= maxY;
    const candidates = riderCandidates(riderTargetRef.current, lastPointRef.current, size);
    const picked = pickSpot(candidates, size, fits, blocks);
    const x = Math.max(4, Math.min(picked.spot[0], maxX));
    const y = Math.max(4, Math.min(picked.spot[1], maxY));
    if (phase === "research") rider.style.removeProperty("transform");
    else rider.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    rider.dataset.pick = String(picked.index);
    rider.dataset.forced = picked.forced ? "1" : "0";

    setLand(true);
  };

  useLayoutEffect(() => {
    place();
    // phase/quiet/stageKind are the placement triggers; resize is observed below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, quiet, stageKind, currentThumb, thumbCount]);

  useEffect(() => {
    if (!land) return;
    const handle = window.setTimeout(() => setLand(false), 520);
    return () => window.clearTimeout(handle);
  }, [land]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => place());
    observer.observe(stage);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, stageKind]);

  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const stage = stageRef.current;
      const rider = riderRef.current;
      const mark = rider?.querySelector(".od-mark") as HTMLElement | null;
      if (stage && mark && focusRef.current) {
        const origin = stage.getBoundingClientRect();
        const focus = focusRef.current;
        const box = mark.getBoundingClientRect();
        if (box.width) {
          const { gx, gy } = gazeToward(focus, {
            x: box.left - origin.left + box.width / 2,
            y: box.top - origin.top + box.height / 2,
          }, focus.sweep);
          mark.style.setProperty("--gaze-x", gx.toFixed(3));
          mark.style.setProperty("--gaze-y", gy.toFixed(3));
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  return (
    <div
      ref={rootRef}
      className="shell-canvas-scroll shell-canvas-scroll--slides shell-gen"
      data-stage-kind={stageKind}
      data-generating-stage="true"
      data-phase={phase}
      data-quiet={quiet ? "true" : "false"}
      data-document-hidden={hidden || undefined}
      data-waiting={waiting ? "true" : undefined}
      data-testid={stageKind === "slides" ? "shell-slides-generating" : "shell-generating-stage"}
    >
      {showSideRail && stageKind === "slides" ? (
        <div className="shell-gen-filmstrip" aria-hidden="true">
          {Array.from({ length: thumbCount }, (_, index) => (
            <span
              key={index}
              className={`shell-gen-thumb${index === currentThumb ? " is-current" : ""}`}
              style={{ ["--i" as string]: String(index) }}
            >
              <i className="shell-gen-thumb-title" />
              <i className="shell-gen-thumb-line" />
              <i className="shell-gen-thumb-line" />
              <i className="shell-gen-thumb-block" />
            </span>
          ))}
        </div>
      ) : null}

      {showSideRail && stageKind === "doc" ? (
        <div className="shell-gen-doc-outline" aria-hidden="true">
          {DOC_OUTLINE_WIDTHS.map((width, index) => (
            <span
              key={index}
              className={`shell-gen-doc-outline-item${index === 0 ? " is-current" : ""}`}
              style={{ ["--i" as string]: String(index) }}
            >
              <i className="shell-gen-doc-outline-dot" />
              <i className="shell-gen-doc-outline-bar" style={{ width: `${width}%` }} />
            </span>
          ))}
        </div>
      ) : null}

      <div className="shell-gen-stage" ref={stageRef}>
        {showPaper && stageKind === "slides" ? (
          <div className="shell-gen-slide is-sketch" ref={slideRef} data-phase={phase} key={`slides-${phase}`}>
            <div className="shell-gen-sketch-copy" ref={copyRef}>
              <span className="shell-skeleton-line shell-skeleton-line--title" />
              <span className="shell-skeleton-line" style={{ width: "48%" }} />
              <span className="shell-skeleton-line" style={{ width: "88%" }} />
              <span className="shell-skeleton-line" style={{ width: "76%" }} />
              <span className="shell-skeleton-line" style={{ width: "62%" }} />
            </div>
            <div className="shell-gen-sketch-visual" ref={visualRef}>
              <span className="shell-skeleton-block shell-skeleton-block--slide" />
            </div>
          </div>
        ) : null}

        {showPaper && stageKind === "doc" ? (
          <div className="shell-gen-doc-paper is-sketch" ref={slideRef} data-phase={phase} key={`doc-${phase}`}>
            <div className="shell-gen-doc-copy" ref={copyRef}>
              <span className="shell-skeleton-line shell-skeleton-line--title" style={{ width: "58%" }} />
              <span className="shell-skeleton-line" style={{ width: "42%" }} />
              <span className="shell-skeleton-line" style={{ width: "96%" }} />
              <span className="shell-skeleton-line" style={{ width: "92%" }} />
              <span className="shell-skeleton-line" style={{ width: "74%" }} />
            </div>
            <div className="shell-gen-doc-visual" ref={visualRef}>
              <span className="shell-skeleton-line shell-skeleton-line--heading" style={{ width: "36%" }} />
              <div className="shell-gen-doc-table">
                <span className="shell-gen-doc-table-head" />
                <span className="shell-gen-doc-table-row" />
                <span className="shell-gen-doc-table-row" />
                <span className="shell-gen-doc-table-row" />
              </div>
              <span className="shell-skeleton-line" style={{ width: "94%" }} />
              <span className="shell-skeleton-line" style={{ width: "68%" }} />
            </div>
          </div>
        ) : null}

        {showPaper && stageKind === "sheet" ? (
          <div className="shell-gen-sheet-paper is-sketch" ref={slideRef} data-phase={phase} key={`sheet-${phase}`}>
            <div className="shell-gen-sheet-kpis" ref={visualRef}>
              <span className="shell-gen-sheet-kpi" />
              <span className="shell-gen-sheet-kpi" />
              <span className="shell-gen-sheet-kpi" />
            </div>
            <div className="shell-gen-sheet-grid" ref={copyRef}>
              <div className="shell-gen-sheet-row shell-gen-sheet-row--head">
                {SHEET_COLUMNS.map((col, idx) => (
                  <span key={idx} className={`shell-gen-sheet-cell${idx === 0 ? " is-gutter" : ""}`}>
                    {col}
                  </span>
                ))}
              </div>
              {SHEET_ROW_WIDTHS.map((widths, rowIdx) => (
                <div
                  key={rowIdx}
                  className="shell-gen-sheet-row"
                  style={{ ["--i" as string]: String(rowIdx) }}
                >
                  <span className="shell-gen-sheet-cell is-gutter">{rowIdx + 1}</span>
                  {widths.map((w, colIdx) => (
                    <span key={colIdx} className="shell-gen-sheet-cell">
                      <i className="shell-gen-sheet-bar" style={{ width: `${w}%` }} />
                    </span>
                  ))}
                </div>
              ))}
            </div>
            <div className="shell-gen-sheet-tabs" aria-hidden="true">
              <span className="shell-gen-sheet-tab is-current"><i /></span>
              <span className="shell-gen-sheet-tab"><i /></span>
              <span className="shell-gen-sheet-tab"><i /></span>
            </div>
          </div>
        ) : null}

        <div className="shell-gen-overlay" aria-hidden="true">
          <div className="shell-gen-cast">
            {!showPaper ? (
              <div className={`shell-gen-rider actor${land ? " is-land" : ""}`} ref={riderRef}>
                <OdMark size={MARK_SIZE} tracksGaze />
              </div>
            ) : null}
            <div className="shell-gen-panel" ref={panelRef}>
              <div className="hd"><i />{t("shell.canvas.gen.searching")}</div>
              <div className="row"><span className="fav" /><span className="ln" style={{ ["--w" as string]: "86%" }} /></div>
              <div className="row"><span className="fav" /><span className="ln" style={{ ["--w" as string]: "64%" }} /></div>
              <div className="row"><span className="fav" /><span className="ln" style={{ ["--w" as string]: "78%" }} /></div>
              <div className="row"><span className="fav" /><span className="ln" style={{ ["--w" as string]: "56%" }} /></div>
              <div className="shell-gen-scan" />
            </div>
          </div>
          <div className="shell-gen-cursor" ref={cursorRef}>
            <span className="ripple" />
            <svg className="arrow" width="20" height="22" viewBox="0 0 16 18" aria-hidden="true">
              <path
                d="M1 1 L1 14.4 L4.6 11 L6.9 16.6 L9.4 15.5 L7.1 10.1 L11.7 9.7 Z"
                fill="currentColor"
                stroke="var(--shell-ink-inverse)"
                strokeWidth="1.1"
                strokeLinejoin="round"
              />
            </svg>
          </div>
        </div>

        <div className="shell-gen-pill actor" role="status" aria-live="polite">
          {showPaper ? <OdMark size={PILL_MARK_SIZE} className="shell-gen-pill-mark" /> : null}
          <span>{status}</span>
          <span className="dots" aria-hidden="true"><i /><i /><i /></span>
        </div>
      </div>
    </div>
  );
}

/** Backwards-compatible alias for PPTX callers and tests. */
export function SlidesGenerating({ task }: { task: DesktopTask }) {
  return <GeneratingStage task={task} kind="slides" />;
}
