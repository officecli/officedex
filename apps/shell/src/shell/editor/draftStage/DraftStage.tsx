import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { DocBlockPayload, DocxStyleTokens } from "@officedex/contracts/stream-protocol";
import { PresentationStage } from "../../../canvas/PresentationStage";
import { useHorizontalStripScroll } from "../../chrome/useHorizontalStripScroll";
import type { DraftModel, ResolvedDraftTheme, SlideAdvisory, SlideDraft } from "./draftModel";
import type { LiveStageCamera } from "../liveStageCamera";
import "./draftStage.css";

const railItemHeight = 114;

function padSlideNumber(n: number): string {
  return String(n).padStart(2, "0");
}

function themeCssVars(theme?: ResolvedDraftTheme): CSSProperties | undefined {
  if (!theme) return undefined;
  return {
    "--draft-bg": theme.background,
    "--draft-bg2": theme.background2,
    "--draft-surface": theme.surface,
    "--draft-primary": theme.primary,
    "--draft-accent": theme.accent,
    "--draft-ink": theme.text,
    "--draft-muted": theme.muted,
    "--draft-line": theme.divider,
    "--draft-on-primary": theme.onPrimary,
  } as CSSProperties;
}

function SlideDraftOverlay({ advisory, accepted, outlineTitle }: { advisory?: SlideAdvisory; accepted: boolean; outlineTitle: string }) {
  const t = useT();
  const [retained, setRetained] = useState(advisory);
  useLayoutEffect(() => {
    if (advisory?.draft || !accepted) {
      setRetained(advisory);
      return;
    }
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches || document.querySelector(".dx-reduced");
    if (reduce) {
      setRetained(undefined);
      return;
    }
    const timer = window.setTimeout(() => setRetained(undefined), 200);
    return () => window.clearTimeout(timer);
  }, [accepted, advisory]);
  const shown = advisory?.draft ? advisory : retained;
  const svg = shown?.draft?.svg;
  const summary = useMemo(() => {
    if (!svg) return outlineTitle;
    // Read the label as text without mounting the model's SVG in the DOM.
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    const title = root.querySelector("title")?.textContent?.trim();
    const visibleText = root.querySelector("text")?.textContent?.trim();
    return (title || visibleText || outlineTitle).replace(/\s+/g, " ").slice(0, 200);
  }, [svg, outlineTitle]);
  if (!shown?.draft) return null;
  const repairing = shown.update.round !== undefined && shown.update.round > 0;
  return <div className="dx-draft-svg-overlay" data-live-stage-svg-draft="true"
    data-phase={repairing ? "repairing" : "draft"} data-fading={accepted || undefined} aria-hidden={accepted || undefined}>
    <div className="dx-draft-svg-art" role="img" aria-label={summary || t("pptx.stage.slideNumber", { slide: shown.draft.slideIndex + 1 })}>
      <PresentationStage streamedSlide={shown.draft} previewImageClass="dx-draft-slide-image" />
    </div>
    <span className="dx-draft-badge">
      <span className="dx-draft-badge-dot" aria-hidden="true" />
      {t(repairing ? "shell.liveStage.repairing" : "shell.liveStage.drafting")}
    </span>
  </div>;
}

function MiniSlideWireframe({ slide }: { slide: SlideDraft }) {
  if (slide.layout === "cover" || slide.layout === "closing") {
    return (
      <div className="dx-draft-mini dx-draft-mini--cover" aria-hidden="true">
        <span className="dx-draft-mini-bar dx-draft-mini-bar--accent" />
        <span className="dx-draft-mini-bar dx-draft-mini-bar--title" />
        <span className="dx-draft-mini-bar dx-draft-mini-bar--sub" />
      </div>
    );
  }
  if (slide.layout === "metrics") {
    return (
      <div className="dx-draft-mini" aria-hidden="true">
        <span className="dx-draft-mini-bar dx-draft-mini-bar--head" />
        <div className="dx-draft-mini-grid">
          <span className="dx-draft-mini-box" />
          <span className="dx-draft-mini-box" />
          <span className="dx-draft-mini-box" />
        </div>
      </div>
    );
  }
  if (slide.layout === "chart") {
    return (
      <div className="dx-draft-mini" aria-hidden="true">
        <span className="dx-draft-mini-bar dx-draft-mini-bar--head" />
        <div className="dx-draft-mini-split">
          <div className="dx-draft-mini-lines">
            <span className="dx-draft-mini-bar" />
            <span className="dx-draft-mini-bar dx-draft-mini-bar--short" />
          </div>
          <div className="dx-draft-mini-bars">
            <span className="dx-draft-mini-col dx-draft-mini-col--a" />
            <span className="dx-draft-mini-col dx-draft-mini-col--b" />
            <span className="dx-draft-mini-col dx-draft-mini-col--c" />
            <span className="dx-draft-mini-col dx-draft-mini-col--d" />
          </div>
        </div>
      </div>
    );
  }
  if (slide.layout === "sections") {
    return (
      <div className="dx-draft-mini" aria-hidden="true">
        <span className="dx-draft-mini-bar dx-draft-mini-bar--head" />
        <div className="dx-draft-mini-grid">
          <span className="dx-draft-mini-card" />
          <span className="dx-draft-mini-card" />
        </div>
      </div>
    );
  }
  if (slide.layout === "image") {
    return (
      <div className="dx-draft-mini" aria-hidden="true">
        <span className="dx-draft-mini-bar dx-draft-mini-bar--head" />
        <div className="dx-draft-mini-split">
          <div className="dx-draft-mini-lines">
            <span className="dx-draft-mini-bar" />
            <span className="dx-draft-mini-bar dx-draft-mini-bar--short" />
            <span className="dx-draft-mini-bar" />
          </div>
          <span className="dx-draft-mini-media" />
        </div>
      </div>
    );
  }
  return (
    <div className="dx-draft-mini" aria-hidden="true">
      <span className="dx-draft-mini-bar dx-draft-mini-bar--head" />
      <div className="dx-draft-mini-lines">
        <span className="dx-draft-mini-bar" />
        <span className="dx-draft-mini-bar dx-draft-mini-bar--short" />
        <span className="dx-draft-mini-bar" />
      </div>
    </div>
  );
}

function ChartPlaceholderGraphic({ kind }: { kind?: string }) {
  const normalized = kind?.toLowerCase();
  if (normalized === "pie" || normalized === "donut") {
    return (
      <svg className="dx-draft-chart-svg" viewBox="0 0 180 110" aria-hidden="true">
        <circle cx="90" cy="55" r="36" fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="16" />
        <circle cx="90" cy="55" r="36" fill="none" stroke="var(--draft-primary)" strokeWidth="16" strokeDasharray="112 226" strokeLinecap="round" transform="rotate(-90 90 55)" />
        <circle cx="90" cy="55" r="36" fill="none" stroke="var(--draft-accent)" strokeWidth="16" strokeDasharray="58 226" strokeDashoffset="-120" strokeLinecap="round" transform="rotate(-90 90 55)" />
      </svg>
    );
  }
  if (normalized === "line" || normalized === "area") {
    return (
      <svg className="dx-draft-chart-svg" viewBox="0 0 220 110" aria-hidden="true">
        <line x1="16" y1="92" x2="204" y2="92" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.5" />
        <line x1="16" y1="60" x2="204" y2="60" stroke="currentColor" strokeOpacity="0.1" strokeDasharray="3 3" strokeWidth="1" />
        <line x1="16" y1="28" x2="204" y2="28" stroke="currentColor" strokeOpacity="0.1" strokeDasharray="3 3" strokeWidth="1" />
        <polyline fill="none" stroke="var(--draft-primary)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" points="24,78 68,54 112,62 156,34 198,22" />
        <circle cx="68" cy="54" r="4" fill="var(--draft-accent)" />
        <circle cx="156" cy="34" r="4" fill="var(--draft-accent)" />
        <circle cx="198" cy="22" r="4" fill="var(--draft-primary)" />
      </svg>
    );
  }
  return (
    <svg className="dx-draft-chart-svg" viewBox="0 0 220 110" aria-hidden="true">
      <line x1="16" y1="94" x2="204" y2="94" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.5" />
      <rect x="28" y="54" width="24" height="40" rx="4" fill="var(--draft-primary)" fillOpacity="0.45" />
      <rect x="68" y="36" width="24" height="58" rx="4" fill="var(--draft-primary)" fillOpacity="0.72" />
      <rect x="108" y="46" width="24" height="48" rx="4" fill="var(--draft-accent)" fillOpacity="0.75" />
      <rect x="148" y="22" width="24" height="72" rx="4" fill="var(--draft-primary)" />
      <rect x="184" y="32" width="16" height="62" rx="4" fill="var(--draft-accent)" />
    </svg>
  );
}

function ImagePlaceholderFrame() {
  return (
    <div className="dx-draft-media-slot" aria-hidden="true">
      <svg className="dx-draft-media-icon" viewBox="0 0 64 48" fill="none">
        <rect x="4" y="6" width="56" height="36" rx="6" stroke="currentColor" strokeOpacity="0.32" strokeWidth="2" />
        <circle cx="21" cy="19" r="4" fill="var(--draft-accent)" fillOpacity="0.7" />
        <path d="M10 36L24 23L34 32L43 24L54 36H10Z" fill="var(--draft-primary)" fillOpacity="0.3" />
      </svg>
    </div>
  );
}

function SkeletonLines({ count = 3 }: { count?: number }) {
  return (
    <div className="dx-draft-skeleton-lines" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={`dx-draft-skeleton-line dx-draft-skeleton-line--${i % 3}`} />
      ))}
    </div>
  );
}

function SlideHeader({ slide, totalSlides }: { slide: SlideDraft; totalSlides: number }) {
  return (
    <header className="dx-draft-slide-head">
      <div className="dx-draft-slide-kicker">
        <span className="dx-draft-kicker-bar" aria-hidden="true" />
        <span className="dx-draft-kicker-num">{padSlideNumber(slide.index + 1)} / {padSlideNumber(totalSlides)}</span>
      </div>
      {slide.title && <h2>{slide.title}</h2>}
      {slide.takeaway && <p className="dx-draft-slide-takeaway">{slide.takeaway}</p>}
    </header>
  );
}

function SlideBody({ slide, totalSlides }: { slide: SlideDraft; totalSlides: number }) {
  if (slide.layout === "cover") {
    return (
      <div className={`dx-draft-cover${slide.hasImage ? " dx-draft-cover--split" : ""}`}>
        <div className="dx-draft-cover-copy">
          <div className="dx-draft-cover-accent" aria-hidden="true" />
          <span className="dx-draft-cover-eyebrow">{padSlideNumber(slide.index + 1)} / {padSlideNumber(totalSlides)}</span>
          {slide.title && <h2>{slide.title}</h2>}
          {slide.takeaway && <p className="dx-draft-cover-sub">{slide.takeaway}</p>}
          {!slide.takeaway && slide.bullets.length > 0 && (
            <p className="dx-draft-cover-sub">{slide.bullets[0]}</p>
          )}
        </div>
        {slide.hasImage && <ImagePlaceholderFrame />}
      </div>
    );
  }

  if (slide.layout === "closing") {
    return (
      <div className="dx-draft-closing">
        <div className="dx-draft-closing-rule" aria-hidden="true" />
        {slide.title && <h2>{slide.title}</h2>}
        {slide.takeaway && <p className="dx-draft-cover-sub">{slide.takeaway}</p>}
        {slide.bullets.length > 0 && (
          <ul className="dx-draft-closing-pills">
            {slide.bullets.slice(0, 4).map((bullet, index) => <li key={index}>{bullet}</li>)}
          </ul>
        )}
      </div>
    );
  }

  if (slide.layout === "metrics") {
    const cards = slide.metrics.length > 0
      ? slide.metrics.slice(0, 4)
      : slide.bullets.slice(0, 3).map((text, idx) => ({ label: text, value: padSlideNumber(idx + 1), note: undefined }));
    return (
      <div className="dx-draft-structured">
        <SlideHeader slide={slide} totalSlides={totalSlides} />
        {cards.length > 0 ? (
          <div className="dx-draft-metric-grid" data-count={cards.length}>
            {cards.map((metric, idx) => (
              <div key={idx} className="dx-draft-metric-card">
                <span className="dx-draft-metric-value">{metric.value || "—"}</span>
                {metric.label && <strong className="dx-draft-metric-label">{metric.label}</strong>}
                {metric.note && <span className="dx-draft-metric-note">{metric.note}</span>}
              </div>
            ))}
          </div>
        ) : <SkeletonLines count={3} />}
      </div>
    );
  }

  if (slide.layout === "chart") {
    return (
      <div className="dx-draft-structured">
        <SlideHeader slide={slide} totalSlides={totalSlides} />
        <div className="dx-draft-split">
          <div className="dx-draft-split-copy">
            {slide.bullets.length > 0 ? (
              <ul className="dx-draft-bullets">
                {slide.bullets.slice(0, 5).map((bullet, index) => <li key={index}>{bullet}</li>)}
              </ul>
            ) : <SkeletonLines count={3} />}
          </div>
          <div className="dx-draft-chart-card">
            {slide.chartTitle && <div className="dx-draft-chart-title">{slide.chartTitle}</div>}
            <ChartPlaceholderGraphic kind={slide.chartKind} />
          </div>
        </div>
      </div>
    );
  }

  if (slide.layout === "sections") {
    const cards = slide.sections.slice(0, 4);
    return (
      <div className="dx-draft-structured">
        <SlideHeader slide={slide} totalSlides={totalSlides} />
        {cards.length > 0 ? (
          <div className="dx-draft-section-grid" data-count={cards.length}>
            {cards.map((section, idx) => (
              <div key={idx} className="dx-draft-section-card">
                <span className="dx-draft-section-index">{padSlideNumber(idx + 1)}</span>
                <strong className="dx-draft-section-heading">{section.heading}</strong>
                {section.detail && <p className="dx-draft-section-detail">{section.detail}</p>}
              </div>
            ))}
          </div>
        ) : <SkeletonLines count={3} />}
      </div>
    );
  }

  if (slide.layout === "image") {
    return (
      <div className="dx-draft-structured">
        <SlideHeader slide={slide} totalSlides={totalSlides} />
        <div className="dx-draft-split">
          <div className="dx-draft-split-copy">
            {slide.bullets.length > 0 ? (
              <ul className="dx-draft-bullets">
                {slide.bullets.slice(0, 5).map((bullet, index) => <li key={index}>{bullet}</li>)}
              </ul>
            ) : <SkeletonLines count={3} />}
          </div>
          <ImagePlaceholderFrame />
        </div>
      </div>
    );
  }

  return (
    <div className="dx-draft-structured">
      <SlideHeader slide={slide} totalSlides={totalSlides} />
      {slide.bullets.length > 0 ? (
        <ul className="dx-draft-bullets">
          {slide.bullets.slice(0, 6).map((bullet, index) => <li key={index}>{bullet}</li>)}
          {slide.bullets.length > 6 && <li className="dx-draft-bullets-more" aria-hidden="true">&#8230;</li>}
        </ul>
      ) : (
        <SkeletonLines count={3} />
      )}
    </div>
  );
}

function SlideDraft({ model }: { model: Extract<DraftModel, { suite: "slides" }> }) {
  const t = useT();
  const [selected, setSelected] = useState<number>();
  const [railStart, setRailStart] = useState(0);
  const pinnedIndex = selected !== undefined && selected >= 0 && selected < model.slides.length ? selected : undefined;
  const activeIndex = pinnedIndex ?? model.currentIndex;
  const current = model.slides[activeIndex] ?? model.slides[0];
  const isPinnedAway = pinnedIndex !== undefined && pinnedIndex !== model.currentIndex;
  const virtual = model.totalSlides > 12;
  const start = virtual ? Math.min(railStart, model.totalSlides - 12) : 0;
  const end = virtual ? start + 12 : model.totalSlides;

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!model.slides.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = Math.min(model.slides.length - 1, activeIndex + 1);
      setSelected(next === model.currentIndex ? undefined : next);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = Math.max(0, activeIndex - 1);
      setSelected(prev === model.currentIndex ? undefined : prev);
    } else if (event.key === "Escape" && pinnedIndex !== undefined) {
      event.preventDefault();
      setSelected(undefined);
    }
  }, [activeIndex, model.currentIndex, model.slides.length, pinnedIndex]);

  const progressRatio = model.totalSlides > 0
    ? Math.max(
        model.readyCount / model.totalSlides,
        Math.min(0.95, (model.currentIndex + 0.5) / model.totalSlides),
      )
    : 0;

  return (
    <div
      className="dx-draft-slide-layout"
      data-themed={model.theme ? (model.theme.isDark ? "dark" : "light") : "neutral"}
      style={themeCssVars(model.theme)}
      onKeyDown={handleKeyDown}
    >
      <div className="dx-draft-rail" onScroll={event => setRailStart(Math.max(0, Math.floor(event.currentTarget.scrollTop / railItemHeight) - 2))}>
        {virtual ? <div aria-hidden="true" style={{ height: start * railItemHeight }} /> : null}
        {model.slides.slice(start, end).map(slide => (
          <button
            key={slide.index}
            type="button"
            className="dx-draft-thumb"
            data-draft-slide={slide.index}
            data-act="draft-slide"
            data-state={slide.state}
            data-layout={slide.layout}
            aria-pressed={current?.index === slide.index}
            onClick={() => setSelected(slide.index === model.currentIndex ? undefined : slide.index)}
          >
            <span className="dx-draft-thumb-gutter">
              <span className="dx-draft-thumb-num">{slide.index + 1}</span>
              {slide.state === "ready" ? (
                <span className="dx-draft-thumb-status--ready" aria-hidden="true">&#10003;</span>
              ) : slide.state === "drafting" ? (
                <span className="dx-draft-thumb-status--drafting" aria-hidden="true" />
              ) : null}
            </span>
            <span className="dx-draft-thumb-body">
              <span className="dx-draft-thumb-frame">
                {slide.frame?.phase === "ready" ? (
                  <div className="dx-draft-thumb-svg" aria-hidden="true">
                    <PresentationStage streamedSlide={slide.frame} previewImageClass="dx-draft-slide-image" />
                  </div>
                ) : (
                  <MiniSlideWireframe slide={slide} />
                )}
              </span>
              {slide.title && <span className="dx-draft-thumb-title" title={slide.title}>{slide.title}</span>}
            </span>
          </button>
        ))}
        {virtual ? <div aria-hidden="true" style={{ height: (model.totalSlides - end) * railItemHeight }} /> : null}
      </div>
      {current ? (
        <div className="dx-draft-slide-area">
          <div className="dx-draft-stage-wrap">
            <article className="dx-draft-slide" data-state={current.state} data-layout={current.layout}>
              {current.frame?.phase === "ready" ? (
                <PresentationStage streamedSlide={current.frame} previewImageClass="dx-draft-slide-image" />
              ) : (
                <>
                  <SlideBody slide={current} totalSlides={model.totalSlides} />
                  {current.layout !== "cover" && current.layout !== "closing" && (
                    <span className="dx-draft-slide-footer" aria-hidden="true">
                      {padSlideNumber(current.index + 1)} / {padSlideNumber(model.totalSlides)}
                    </span>
                  )}
                </>
              )}
              {!current.advisory?.draft && (
                <span className="dx-draft-badge">
                  <span className="dx-draft-badge-dot" aria-hidden="true" />
                  {t("shell.liveStage.draftBadge")}
                </span>
              )}
              <SlideDraftOverlay key={current.index} advisory={current.advisory} accepted={current.state === "ready"} outlineTitle={current.title} />
            </article>
            <div className="dx-draft-status-bar" role="status">
              <span className="dx-draft-status-dot" aria-hidden="true" />
              <span className="dx-draft-status-text">
                {model.statusText || t("shell.liveStage.drafting")}
              </span>
              <span className="dx-draft-status-count">
                {padSlideNumber(current.index + 1)} / {padSlideNumber(model.totalSlides)}
              </span>
              <span className="dx-draft-status-track" aria-hidden="true">
                <span className="dx-draft-status-fill" style={{ width: `${Math.round(progressRatio * 100)}%` }} />
              </span>
              {isPinnedAway && (
                <button
                  type="button"
                  className="dx-btn dx-draft-back-live"
                  data-act="draft-back-live"
                  onClick={() => setSelected(undefined)}
                >
                  {t("shell.liveStage.backToLive")}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function inline(text: string) {
  return text.split(/(\*\*[^*\n]{1,400}?\*\*|`[^`\n]{1,200}`|\*[^*\n]{1,400}?\*)/g).map((part, i) =>
    i % 2 === 0 ? part : part.startsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong>
      : part.startsWith("`") ? <code key={i}>{part.slice(1, -1)}</code> : <em key={i}>{part.slice(1, -1)}</em>);
}

function columnLetter(n: number): string {
  return (n >= 26 ? columnLetter(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + n % 26);
}

function Grid({ columns, rows, sheet, writing }: { columns: readonly string[]; rows: readonly (readonly string[])[]; sheet?: boolean; writing?: boolean }) {
  return <table className="dx-draft-grid">
    {columns.length > 0 && <thead>
      {sheet && <tr data-coordinates="true"><th />{columns.map((_, i) => <th key={i}>{columnLetter(i)}</th>)}</tr>}
      <tr>{sheet && <th scope="row">1</th>}{columns.map((column, index) => <th key={index} scope="col">{sheet ? column : inline(column)}</th>)}</tr>
    </thead>}
    <tbody>{rows.map((row, index) => <tr key={index}>{sheet && <th scope="row">{index + 2}</th>}
      {row.map((cell, column) => <td key={column} data-numeric={sheet && /^[€¥$£+-]?\s*[\d,.]+%?$/.test(cell) || undefined}>{sheet ? cell : inline(cell)}</td>)}</tr>)}
      {writing && rows.length < 3 && [0, 1].map(i => <tr aria-hidden="true" key={`s${i}`}><th scope="row">{rows.length + 2 + i}</th>
        {columns.map((_, j) => <td key={j}><span className="dx-draft-stream-line" /></td>)}</tr>)}
    </tbody>
  </table>;
}

function SheetDraft({ model, camera, onInspectSheet }: {
  model: Extract<DraftModel, { suite: "sheet" }>;
  camera: LiveStageCamera;
  onInspectSheet: (sheet: number) => void;
}) {
  const sheet = model.sheets[camera.inspectingSheet ?? camera.sheet ?? model.activeSheet];
  const tokens = model.styleTokens;
  const tabsRef = useRef<HTMLDivElement>(null);
  useHorizontalStripScroll(tabsRef, `${model.sheets.map((item) => item.name).join(",")}|${sheet?.name ?? ""}`);
  return <>
    <div className="dx-draft-sheet-area" style={{ "--dx-grid-fill": tokens?.header.fill, "--dx-grid-ink": tokens?.header.color,
      "--dx-grid-rule": tokens?.header.border?.bottom?.color, "--dx-grid-zebra": tokens?.zebraFill,
      "--dx-grid-border": tokens?.body.border?.top?.color, color: tokens?.body.color } as CSSProperties}>
      {model.title && <h2 style={{ color: tokens?.title.color }}>{model.title}</h2>}
      {sheet?.summary?.map(({ label, value }, i) => <p key={i}>{label} <strong>{value}</strong></p>)}
      {sheet && <Grid sheet writing={sheet.state === "writing"} columns={sheet.columns} rows={sheet.rows} />}
      {sheet?.results?.map(([label, value], i) => <p key={i}>{label} <strong>{value}</strong></p>)}
    </div>
    <div ref={tabsRef} className="dx-draft-tabs">
      {model.sheets.map((item, index) => (
        <button key={item.name} type="button" className="dx-btn dx-draft-tab" data-act="draft-sheet" data-state={item.state}
          aria-pressed={item.name === sheet?.name} onClick={() => onInspectSheet(index)}>
          {item.state !== "planned" && <span aria-hidden="true">{item.state === "done" ? "\u2713" : "\u2022"}</span>}
          {item.name}
        </button>
      ))}
    </div>
  </>;
}

function DocumentBlock({ block, tokens, active }: { block: DocBlockPayload; tokens?: DocxStyleTokens; active?: boolean }) {
  if (block.type === "heading") {
    const Heading = block.level === 1 ? "h2" : block.level === 2 ? "h3" : "h4";
    return <Heading style={{ color: tokens?.heading[block.level ?? 1].color }}>{inline(block.text)}</Heading>;
  }
  if (block.type === "paragraph") return <p data-typing={active || undefined}>{inline(block.text)}{block.source && <small>{block.source}</small>}</p>;
  if (block.type === "callout") {
    const tone = tokens?.callout[block.tone ?? "info"];
    return <aside className="dx-draft-callout" style={{ borderInlineStartColor: tone?.barColor, backgroundColor: tone?.fill }}>
      {block.title && <strong style={{ color: tone?.title.color }}>{inline(block.title)}</strong>}<p>{inline(block.text)}</p></aside>;
  }
  if (block.type === "table") return <div>{block.title && <strong>{inline(block.title)}</strong>}<Grid columns={block.columns} rows={block.rows} /></div>;
  const List = block.ordered ? "ol" : "ul";
  return <List>{block.items.map((item, index) => <li key={index}>{inline(item)}</li>)}</List>;
}

function DocDraft({ model }: { model: Extract<DraftModel, { suite: "doc" }> }) {
  const tokens = model.styleTokens;
  const active = model.blocks.find(op => op.partial);
  const groups = new Map<number, typeof model.blocks>();
  model.outline?.forEach((_, index) => groups.set(index, []));
  for (const op of model.blocks) {
    const index = Math.floor(op.index / 1000);
    if (!groups.has(index)) groups.set(index, []);
    groups.get(index)!.push(op);
  }
  return <article className="dx-draft-doc" style={{ color: tokens?.paragraph.color, lineHeight: tokens?.paragraph.lineSpacing,
    "--dx-grid-fill": tokens?.table.header.fill, "--dx-grid-ink": tokens?.table.header.text.color,
    "--dx-grid-zebra": tokens?.table.zebraFill, "--dx-grid-border": tokens?.table.borderColor } as CSSProperties}>
    {model.title && <h1 style={{ color: tokens?.title.color }}>{inline(model.title)}</h1>}
    {model.subtitle && <p style={{ color: tokens?.subtitle.color }}>{inline(model.subtitle)}</p>}
    {[...groups].map(([index, blocks]) => blocks.length ? blocks.map(op =>
      <DocumentBlock key={op.blockId} block={op.block} tokens={tokens} active={op === active} />) :
      <div key={index} data-pending-section={index}><h2>{inline(model.outline![index]!)}</h2>
        <span className="dx-draft-stream-line" /><span className="dx-draft-stream-line" /></div>)}
  </article>;
}

export function DraftStage({ model, concealed, coveringReset, camera, quiet, onInspectSheet }: {
  model: DraftModel; concealed: boolean; camera: LiveStageCamera; onInspectSheet: (sheet: number) => void;
  quiet?: boolean;
  coveringReset?: boolean;
}) {
  return <section className="dx-live-draft" data-ui-scope="officedex" data-live-stage-draft={model.suite}
    data-quiet={quiet || undefined}
    data-draft-covering-reset={coveringReset || undefined}
    data-draft-concealed={concealed ? "true" : undefined} aria-hidden={concealed || undefined} inert={concealed}>
    {model.suite === "slides" ? <SlideDraft model={model} /> :
      model.suite === "sheet" ? <SheetDraft model={model} camera={camera} onInspectSheet={onInspectSheet} /> :
      <div className="dx-draft-doc-area">
        <DocDraft model={model} />
      </div>}
  </section>;
}
