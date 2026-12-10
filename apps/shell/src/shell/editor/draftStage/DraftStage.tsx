import { useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { DocBlockPayload } from "@officedex/contracts/stream-protocol";
import { PresentationStage } from "../../../canvas/PresentationStage";
import type { DraftModel } from "./draftModel";
import type { LiveStageCamera } from "../liveStageCamera";
import "./draftStage.css";

const railItemHeight = 84;

function SlideDraft({ model }: { model: Extract<DraftModel, { suite: "slides" }> }) {
  const t = useT();
  const [selected, setSelected] = useState<number>();
  const [railStart, setRailStart] = useState(0);
  const current = model.slides[selected ?? model.currentIndex] ?? model.slides[0];
  const virtual = model.totalSlides > 12;
  const start = virtual ? Math.min(railStart, model.totalSlides - 12) : 0;
  const end = virtual ? start + 12 : model.totalSlides;
  return (
    <div className="dx-draft-slide-layout">
      <div className="dx-draft-rail" onScroll={event => setRailStart(Math.max(0, Math.floor(event.currentTarget.scrollTop / railItemHeight) - 2))}>
        {virtual ? <div aria-hidden="true" style={{ height: start * railItemHeight }} /> : null}
        {model.slides.slice(start, end).map(slide => (
          <button key={slide.index} type="button" className="dx-draft-thumb" data-draft-slide={slide.index} data-act="draft-slide"
            aria-pressed={current?.index === slide.index} onClick={() => setSelected(slide.index)}>
            <span>{slide.index + 1}</span>
            {slide.frame?.phase === "ready" ? <div aria-hidden="true">
              <PresentationStage streamedSlide={slide.frame} previewImageClass="dx-draft-slide-image" />
            </div> : null}
            {slide.title && <span className="dx-draft-thumb-title" title={slide.title}>{slide.title}</span>}
          </button>
        ))}
        {virtual ? <div aria-hidden="true" style={{ height: (model.totalSlides - end) * railItemHeight }} /> : null}
      </div>
      {current ? (
        <div className="dx-draft-slide-area">
          <article className="dx-draft-slide" data-state={current.state}>
            {current.frame?.phase === "ready" ? <PresentationStage streamedSlide={current.frame} previewImageClass="dx-draft-slide-image" /> : <>
              {current.title && <h2>{current.title}</h2>}
              {current.bullets.length > 0 && <ul>
                {current.bullets.slice(0, 6).map((bullet, index) => <li key={index}>{bullet}</li>)}
                {current.bullets.length > 6 && <li aria-hidden="true">&#8230;</li>}
              </ul>}
            </>}
            <span className="dx-draft-badge">{t("shell.liveStage.draftBadge")}</span>
          </article>
        </div>
      ) : null}
    </div>
  );
}

function Grid({ columns, rows }: { columns: readonly string[]; rows: readonly (readonly string[])[] }) {
  return <table className="dx-draft-grid">
    {columns.length > 0 && <thead><tr>{columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>}
    <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
  </table>;
}

function SheetDraft({ model, camera, onInspectSheet }: {
  model: Extract<DraftModel, { suite: "sheet" }>;
  camera: LiveStageCamera;
  onInspectSheet: (sheet: number) => void;
}) {
  const sheet = model.sheets[camera.inspectingSheet ?? camera.sheet ?? model.activeSheet];
  return <>
    <div className="dx-draft-sheet-area">
      {model.title && <h2>{model.title}</h2>}
      {sheet && <Grid columns={sheet.columns} rows={sheet.rows} />}
    </div>
    <div className="dx-draft-tabs">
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

function DocumentBlock({ block }: { block: DocBlockPayload }) {
  if (block.type === "heading") {
    const Heading = block.level === 1 ? "h2" : block.level === 2 ? "h3" : "h4";
    return <Heading>{block.text}</Heading>;
  }
  if (block.type === "paragraph") return <p>{block.text}{block.source && <small>{block.source}</small>}</p>;
  if (block.type === "callout") return <aside className="dx-draft-callout">{block.title && <strong>{block.title}</strong>}<p>{block.text}</p></aside>;
  if (block.type === "table") return <div>{block.title && <strong>{block.title}</strong>}<Grid columns={block.columns} rows={block.rows} /></div>;
  const List = block.ordered ? "ol" : "ul";
  return <List>{block.items.map((item, index) => <li key={index}>{item}</li>)}</List>;
}

export function DraftStage({ model, concealed, camera, quiet, onInspectSheet }: {
  model: DraftModel; concealed: boolean; camera: LiveStageCamera; onInspectSheet: (sheet: number) => void;
  quiet?: boolean;
}) {
  return <section className="dx-live-draft" data-ui-scope="officedex" data-live-stage-draft={model.suite}
    data-quiet={quiet || undefined}
    data-draft-concealed={concealed ? "true" : undefined} aria-hidden={concealed || undefined} inert={concealed}>
    {model.suite === "slides" ? <SlideDraft model={model} /> :
      model.suite === "sheet" ? <SheetDraft model={model} camera={camera} onInspectSheet={onInspectSheet} /> :
      <div className="dx-draft-doc-area">
        <article className="dx-draft-doc">
          {model.title && <h1>{model.title}</h1>}
          {model.subtitle && <p>{model.subtitle}</p>}
          {model.blocks.map(op => <DocumentBlock key={op.blockId} block={op.block} />)}
        </article>
      </div>}
  </section>;
}
