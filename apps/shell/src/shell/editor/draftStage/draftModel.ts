import { maxPresentationPreviewSlides, type DocStreamBlock, type SheetRegionV2, type DocxStyleTokens, type XlsxStyleTokens } from "@officedex/contracts/stream-protocol";
import { contrastRatio, resolveDraftTheme, type ResolvedDraftTheme } from "../../../canvas/draftTheme";
import type { HostSlide } from "../../../services/hostEditorTools";
import type { AgentOutlineMetric, AgentOutlineSection, AgentTask } from "../../../shared/uiPort";

export { contrastRatio, resolveDraftTheme, type ResolvedDraftTheme };
export type SlideDraftLayout = "cover" | "closing" | "metrics" | "chart" | "sections" | "image" | "content";

export type SlideDraft = {
  index: number;
  title: string;
  role?: string;
  takeaway?: string;
  form?: string;
  image?: string;
  hasImage: boolean;
  layout: SlideDraftLayout;
  bullets: string[];
  sections: AgentOutlineSection[];
  metrics: AgentOutlineMetric[];
  chartTitle?: string;
  chartKind?: string;
  state: "planned" | "drafting" | "ready";
  frame?: Extract<HostSlide, { svg: string }>;
  advisory?: SlideAdvisory;
};

export type SlideAdvisory = { update: HostSlide; draft?: Extract<HostSlide, { svg: string }> };
type SheetDraft = { name: string; columns: string[]; rows: string[][]; state: "planned" | "writing" | "done";
  summary?: { label: string; value: string }[]; results?: string[][] };
type Block = Extract<DocStreamBlock, { kind: "block" }>;
export type DraftModel =
  | {
      suite: "slides";
      deckTitle?: string;
      statusText?: string;
      totalSlides: number;
      readyCount: number;
      theme?: ResolvedDraftTheme;
      slides: SlideDraft[];
      currentIndex: number;
    }
  | { suite: "sheet"; title?: string; sheets: SheetDraft[]; activeSheet: number; styleTokens?: XlsxStyleTokens }
  | { suite: "doc"; title?: string; subtitle?: string; blocks: Block[]; outline?: string[]; styleTokens?: DocxStyleTokens };

export function sectionProgress(blocks: readonly Block[], outline: readonly string[]) {
  const states: ("queued" | "writing" | "done")[] = outline.map(() => "queued");
  for (const op of blocks) {
    const i = Math.floor(op.index / 1000);
    if (i < states.length) states[i] = op.partial || op.index % 1000 === 0 ? "writing" : "done";
  }
  const current = states.findIndex(state => state !== "done");
  return { states, done: states.filter(state => state === "done").length,
    focus: current < 0 ? Math.max(0, states.length - 1) : current };
}

type DraftInput = Pick<AgentTask, "documentType" | "outline" | "outlineTheme"> & {
  title?: string;
  statusText?: string;
};
type StageInput = {
  slides?: readonly HostSlide[];
  advisory?: ReadonlyMap<number, SlideAdvisory>;
  totalSlides?: number;
  regions?: readonly SheetRegionV2[];
  blocks?: readonly DocStreamBlock[];
};

function inferSlideLayout(
  slide: {
    index: number;
    totalSlides: number;
    role?: string;
    form?: string;
    hasImage: boolean;
    bullets: readonly string[];
    sections: readonly AgentOutlineSection[];
    metrics: readonly AgentOutlineMetric[];
    chartTitle?: string;
    chartKind?: string;
  },
): SlideDraftLayout {
  const role = slide.role?.toLowerCase();
  const form = slide.form?.toLowerCase();
  if (role === "cover") return "cover";
  if (role === "closing") return "closing";
  if (slide.metrics.length > 0 || role === "metrics" || form === "metrics") return "metrics";
  if (slide.chartTitle || slide.chartKind || role === "chart" || form === "data") return "chart";
  if (slide.sections.length > 0 || form === "sections") return "sections";
  if (!role && slide.index === 0 && slide.totalSlides >= 2 && slide.bullets.length <= 2) return "cover";
  if (!role && slide.index === slide.totalSlides - 1 && slide.totalSlides >= 3 && slide.bullets.length <= 2) return "closing";
  if (slide.hasImage) return "image";
  return "content";
}

export function draftModelFromTask(task: DraftInput, stage: StageInput): DraftModel | null {
  const outline = task.outline ?? [];
  if (task.documentType === "pptx") {
    const pages = new Map(outline
      .filter(page => page.slide > 0 && page.slide <= maxPresentationPreviewSlides)
      .map(page => [page.slide - 1, page]));
    const frames = new Map(stage.slides?.filter((frame): frame is Extract<HostSlide, { svg: string }> =>
      "svg" in frame).map(frame => [frame.slideIndex, frame]));
    const totalSlides = Math.min(maxPresentationPreviewSlides,
      Math.max(0, stage.totalSlides ?? 0, ...Array.from(pages.keys(), i => i + 1),
        ...Array.from(frames.values(), frame => Math.max(frame.slideIndex + 1, frame.totalSlides ?? 0)),
        ...Array.from(stage.advisory?.values() ?? [], ({ update }) => Math.max(update.slideIndex + 1, update.totalSlides ?? 0))));
    if (!pages.size && !frames.size && ![...(stage.advisory?.values() ?? [])].some(item => item.draft)) return null;
    const theme = resolveDraftTheme(task.outlineTheme);
    const slides = Array.from({ length: totalSlides }, (_, index): SlideDraft => {
      const page = pages.get(index);
      const frame = frames.get(index);
      const advisory = stage.advisory?.get(index);
      const bullets = page?.bullets ?? [];
      const sections = page?.sections ?? [];
      const metrics = page?.metrics ?? [];
      const image = page?.image;
      const hasImage = Boolean(image && image.toLowerCase() !== "none");
      const layout = inferSlideLayout({
        index,
        totalSlides,
        role: page?.role,
        form: page?.form,
        hasImage,
        bullets,
        sections,
        metrics,
        chartTitle: page?.chartTitle,
        chartKind: page?.chartKind,
      });
      return {
        index,
        title: page?.title ?? "",
        ...(page?.role && { role: page.role }),
        ...(page?.takeaway && { takeaway: page.takeaway }),
        ...(page?.form && { form: page.form }),
        ...(image && { image }),
        hasImage,
        layout,
        bullets,
        sections,
        metrics,
        ...(page?.chartTitle && { chartTitle: page.chartTitle }),
        ...(page?.chartKind && { chartKind: page.chartKind }),
        ...(frame && { frame }),
        advisory,
        state: frame?.phase === "ready" ? "ready" :
          advisory || page?.state === "generating" || page?.state === "repairing" ? "drafting" : "planned",
      };
    });
    const readyCount = slides.filter(slide => slide.state === "ready").length;
    const newest = [...frames.keys()].at(-1);
    const advisorySlide = slides.find(slide => slide.advisory?.draft);
    const writing = slides.findIndex(slide => slide.state === "drafting");
    return {
      suite: "slides",
      ...(task.title?.trim() && { deckTitle: task.title.trim() }),
      ...(task.statusText?.trim() && { statusText: task.statusText.trim() }),
      totalSlides,
      readyCount,
      ...(theme && { theme }),
      slides,
      currentIndex: advisorySlide?.index ?? newest ?? Math.max(0, writing),
    };
  }
  if (task.documentType === "xlsx") {
    let title: string | undefined;
    let styleTokens: XlsxStyleTokens | undefined;
    const sheets = new Map<string, Omit<SheetDraft, "rows"> & { slots: Map<number, string[]> }>();
    const ensure = (name: string, state: SheetDraft["state"] = "planned"): Omit<SheetDraft, "rows"> & { slots: Map<number, string[]> } => {
      const existing = sheets.get(name);
      if (existing) return existing;
      const sheet = { name, columns: [], slots: new Map<number, string[]>(), state };
      sheets.set(name, sheet);
      return sheet;
    };
    for (const page of [...outline].sort((a, b) => a.slide - b.slide)) {
      ensure(page.title, page.state === "ready" ? "done" : page.state === "generating" ? "writing" : "planned");
    }
    for (const region of stage.regions ?? []) {
      if (region.kind === "reset") {
        title = undefined;
        styleTokens = undefined;
        sheets.clear();
      } else if (region.kind === "workbook_meta") {
        title = region.title;
        styleTokens = region.styleTokens ?? styleTokens;
        for (const name of region.sheetNames) ensure(name);
      } else {
        const sheet = ensure(region.sheet);
        if (region.kind === "sheet_done") sheet.state = "done";
        if (sheet.state !== "done") sheet.state = "writing";
        if (region.kind === "header") sheet.columns = region.columns?.map(column => column.label) ?? region.rows.at(-1) ?? [];
        if (region.kind === "header" && region.summary) sheet.summary = region.summary;
        if (region.kind === "result" && !region.rows.every(([key]) => /^[A-Z]{1,3}\d+$/.test(key ?? ""))) sheet.results = region.rows;
        if (region.kind === "rows") {
          region.rows.forEach((row, index) => sheet.slots.set(region.start + index, row));
        }
      }
    }
    if (!title && !sheets.size) return null;
    const ordered = [...sheets.values()].map(({ slots, ...sheet }) => ({
      ...sheet, rows: [...slots].sort(([a], [b]) => a - b).map(([, row]) => row),
    }));
    return { suite: "sheet", ...(title && { title }), sheets: ordered, ...(styleTokens && { styleTokens }),
      activeSheet: Math.max(0, ordered.findIndex(sheet => sheet.state === "writing")) };
  }
  if (task.documentType === "docx") {
    let meta: Extract<DocStreamBlock, { kind: "meta" }> | undefined;
    const blocks = new Map<string, Block>();
    for (const block of stage.blocks ?? []) {
      if (block.kind === "reset") {
        blocks.clear();
        meta = undefined;
      } else if (block.kind === "meta") {
        meta = block;
      } else {
        blocks.set(block.blockId, block);
      }
    }
    if (!meta?.title && !meta?.subtitle && !meta?.outline?.length && blocks.size === 0) return null;
    return { suite: "doc", ...(meta?.title && { title: meta.title }),
      ...(meta?.outline && { outline: meta.outline }), ...(meta?.styleTokens && { styleTokens: meta.styleTokens }),
      ...(meta?.subtitle && { subtitle: meta.subtitle }), blocks: [...blocks.values()].sort((a, b) => a.index - b.index) };
  }
  return null;
}
