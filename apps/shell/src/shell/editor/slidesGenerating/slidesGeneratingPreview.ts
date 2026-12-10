import type { GenerationCanvasPhase } from "./pptxGenerationPhase";

export type GeneratingStageKind = "slides" | "doc" | "sheet";

export interface GeneratingStagePreview {
  kind: GeneratingStageKind;
  phase: GenerationCanvasPhase;
}

const PHASES = ["research", "outline", "writing", "drawing", "polish"] as const;
const KINDS = ["slides", "doc", "sheet"] as const;

function isPhase(value: string | null): value is GenerationCanvasPhase {
  return value !== null && (PHASES as readonly string[]).includes(value);
}

function isKind(value: string | null): value is GeneratingStageKind {
  return value !== null && (KINDS as readonly string[]).includes(value);
}

/**
 * `?slidesGenerating=writing` — paint the generating canvas in a browser
 * without a live PPT run.
 *
 * The product path only mounts that canvas from `PresentationStage` while a
 * run is going and the editor is not yet up. A browser session has no canvas
 * adapter, so opening a .pptx there still shows the grey skeleton. This flag
 * is the review handle for that gap; compiled out of production builds.
 */
export function slidesGeneratingPreview(
  search?: string,
  enabled: boolean = import.meta.env.DEV,
): GenerationCanvasPhase | null {
  if (!enabled) return null;
  const query = search ?? (typeof window === "undefined" ? "" : window.location.search);
  const value = new URLSearchParams(query).get("slidesGenerating");
  return isPhase(value) ? value : null;
}

/**
 * `?generatingStage=doc&phase=writing` (or legacy `?slidesGenerating=writing`)
 * — paint the unified pre-stream generating stage for slides, doc, or sheet.
 */
export function generatingStagePreview(
  search?: string,
  enabled: boolean = import.meta.env.DEV,
): GeneratingStagePreview | null {
  if (!enabled) return null;
  const query = search ?? (typeof window === "undefined" ? "" : window.location.search);
  const params = new URLSearchParams(query);
  const kind = params.get("generatingStage");
  if (isKind(kind)) {
    const rawPhase = params.get("phase");
    const phase = isPhase(rawPhase) ? rawPhase : "outline";
    return { kind, phase };
  }
  const legacyPhase = params.get("slidesGenerating");
  if (isPhase(legacyPhase)) {
    return { kind: "slides", phase: legacyPhase };
  }
  return null;
}
