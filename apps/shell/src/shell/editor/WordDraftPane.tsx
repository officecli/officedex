import { useState } from "react";
import { useLocale } from "@officedex/ui-shared/i18n";
import { hostEditorSessions } from "../../services/hostSessions";
import type { AgentTask } from "../../shared/uiPort";
import { usePort } from "../port/PortContext";
import { FileOutput, Pencil } from "lucide-react";
import { useShell } from "../state/ShellContext";
import { notice } from "../kit/layers";

type Paragraph = NonNullable<AgentTask["wordDraft"]>["paragraphs"][number];
const labels = {
  en: { edit: "Edit paragraph", save: "Save", cancel: "Cancel", keep: "Keep my text", remove: "Delete paragraph", accept: "Use suggestion", deletion: "Suggested deletion" },
  zh: { edit: "编辑段落", save: "保存", cancel: "取消", keep: "保留我的原文", remove: "删除段落", accept: "采用建议", deletion: "建议删除" },
};

function DraftParagraph({ task, paragraph }: { task: AgentTask; paragraph: Paragraph }) {
  const text = labels[useLocale()];
  const host = hostEditorSessions(usePort().agent);
  const [edit, setEdit] = useState<{ text: string; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: "edit" | "keep" | "accept") {
    if (busy || !host) return;
    setBusy(true);
    setError("");
    try {
      await host.reviewParagraph(task, action, { id: paragraph.id, revision: edit?.revision ?? paragraph.revision, text: edit?.text });
      setEdit(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const locked = task.finishedAt !== undefined || Boolean(task.artifact);
  return <section className="dx-draft-paragraph" data-draft-paragraph={paragraph.id} tabIndex={-1}>
    {edit ? <>
      <textarea aria-label={text.edit} autoFocus value={edit.text} maxLength={12000}
        onChange={event => setEdit({ ...edit, text: event.target.value })} />
      <div className="dx-actions">
        <button className="dx-btn" disabled={busy || !edit.text.trim()} onClick={() => void act("edit")}>{text.save}</button>
        <button className="dx-btn" disabled={busy} onClick={() => setEdit(null)}>{text.cancel}</button>
      </div>
    </> : <>
      <p>{paragraph.text}</p>
      {!locked && <button className="dx-ib" aria-label={text.edit} title={text.edit}
        onClick={() => setEdit({ text: paragraph.text, revision: paragraph.revision })}><Pencil size={14} /></button>}
    </>}
    {paragraph.source && <small>{paragraph.source}</small>}
    {paragraph.proposal !== undefined && <aside data-draft-decision>
      <p>{paragraph.proposal?.text ?? text.deletion}</p>
      {paragraph.proposal?.source && <small>{paragraph.proposal.source}</small>}
      <div className="dx-actions">
        <button className="dx-btn" disabled={busy || !!edit} onClick={() => void act("keep")}>{text.keep}</button>
        <button className="dx-btn" disabled={busy || !!edit} onClick={() => void act("accept")}>{paragraph.proposal ? text.accept : text.remove}</button>
      </div>
    </aside>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function WordDraftPane({ task }: { task: AgentTask }) {
  const draft = task.wordDraft!;
  const host = hostEditorSessions(usePort().agent);
  const { reload } = useShell();
  const zh = useLocale() === "zh";
  const [exporting, setExporting] = useState(false);
  async function exportCopy() {
    if (!host || exporting) return;
    setExporting(true);
    try {
      const file = await host.exportWordDraft(task);
      await reload();
      notice(zh ? `Word 副本已保存至素材库：${file.name}` : `Word copy saved to Assets: ${file.name}`);
    } catch (error) { notice(error instanceof Error ? error.message : String(error)); }
    finally { setExporting(false); }
  }
  return <article className="dx-word-draft" aria-label={draft.title} data-word-draft={task.id}>
    <button type="button" className="dx-btn" disabled={exporting} onClick={() => void exportCopy()}>
      <FileOutput size={15} />{zh ? "导出 Word 副本" : "Export Word copy"}
    </button>
    <h1>{draft.title}</h1>
    {draft.paragraphs.map((p, i) => <div key={p.id}>
      {p.section && draft.paragraphs[i - 1]?.section !== p.section && <h2>{p.section}</h2>}
      <DraftParagraph task={task} paragraph={p} />
    </div>)}
  </article>;
}
