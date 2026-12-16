import { useState, type Ref } from "react";
import { FileOutput, Pencil } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import { hostEditorSessions } from "../../services/hostSessions";
import type { AgentTask } from "../../shared/uiPort";
import { notice } from "../kit/layers";
import { usePort } from "../port/PortContext";
import { useShell } from "../state/ShellContext";

type Paragraph = NonNullable<AgentTask["wordDraft"]>["paragraphs"][number];

function DraftParagraph({ task, paragraph }: { task: AgentTask; paragraph: Paragraph }) {
  const t = useT();
  const host = hostEditorSessions(usePort().agent);
  const [edit, setEdit] = useState<{ text: string; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: "edit" | "keep" | "accept") {
    if (busy || !host) return;
    setBusy(true);
    setError("");
    try {
      await host.reviewParagraph(task, action, {
        id: paragraph.id, revision: edit?.revision ?? paragraph.revision, text: edit?.text,
      });
      setEdit(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return <section className="dx-draft-paragraph" data-draft-paragraph={paragraph.id} tabIndex={-1}>
    {edit ? <>
      <textarea aria-label={t("dx.wordReview.edit")} autoFocus value={edit.text} maxLength={12000}
        onChange={event => setEdit({ ...edit, text: event.target.value })} />
      <div className="dx-actions">
        <button type="button" className="dx-btn" data-act="save-draft-paragraph"
          disabled={busy || !edit.text.trim()} onClick={() => void act("edit")}>{t("dx.wordReview.save")}</button>
        <button type="button" className="dx-btn" data-act="cancel-draft-paragraph" disabled={busy}
          onClick={() => { setEdit(null); setError(""); }}>{t("dx.wordReview.cancel")}</button>
      </div>
    </> : <>
      <p>{paragraph.text}</p>
      <button type="button" className="dx-ib" data-act="edit-draft-paragraph"
        aria-label={t("dx.wordReview.edit")} title={t("dx.wordReview.edit")}
        onClick={() => setEdit({ text: paragraph.text, revision: paragraph.revision })}><Pencil size={14} strokeWidth={1.5} /></button>
    </>}
    {paragraph.source && <small>{paragraph.source}</small>}
    {paragraph.proposal !== undefined && <aside data-draft-decision>
      <p>{paragraph.proposal?.text ?? t("dx.wordReview.deletion")}</p>
      {paragraph.proposal?.source && <small>{paragraph.proposal.source}</small>}
      <div className="dx-actions">
        <button type="button" className="dx-btn" data-act="keep-draft-paragraph" disabled={busy || !!edit}
          onClick={() => void act("keep")}>{t("dx.wordReview.keep")}</button>
        <button type="button" className="dx-btn" data-act="accept-draft-paragraph" disabled={busy || !!edit}
          onClick={() => void act("accept")}>{t(paragraph.proposal ? "dx.wordReview.accept" : "dx.wordReview.remove")}</button>
      </div>
    </aside>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

/** Review Host draft revisions outside the locked Writer preview. */
export function WordDraftReview({ task, panelRef }: { task: AgentTask; panelRef: Ref<HTMLDetailsElement> }) {
  const t = useT();
  const host = hostEditorSessions(usePort().agent);
  const { reload } = useShell();
  const [exporting, setExporting] = useState(false);
  const draft = task.wordDraft;
  if (!host || !draft?.paragraphs.length) return null;
  async function exportCopy() {
    if (!host || exporting) return;
    setExporting(true);
    try {
      const file = await host.exportWordDraft(task);
      await reload();
      notice(t("dx.wordReview.exported", { name: file.name }));
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error));
    } finally {
      setExporting(false);
    }
  }
  return <details className="dx-word-draft" ref={panelRef}>
    <summary data-act="review-word-draft">{t("dx.wordReview.open")}</summary>
    <div data-word-draft={task.id}>
      <h3>{draft.title}</h3>
      {draft.paragraphs.map((paragraph, index) => <div key={paragraph.id}>
        {paragraph.section && draft.paragraphs[index - 1]?.section !== paragraph.section && <h4>{paragraph.section}</h4>}
        <DraftParagraph task={task} paragraph={paragraph} />
      </div>)}
      <button type="button" className="dx-btn" data-act="export-word-draft" disabled={exporting}
        onClick={() => void exportCopy()}><FileOutput size={15} strokeWidth={1.5} />{t("dx.wordReview.export")}</button>
    </div>
  </details>;
}
