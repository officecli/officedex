import { useRef, useState } from "react";
import { Check, Crosshair, FileDiff, MessageSquare, Undo2, X } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { DocumentReview, DocumentReviewDecision, DocumentReviewItem } from "@officedex/contracts/document-review";
import type { AgentTask } from "../../shared/uiPort";
import { hostEditorSessions } from "../../services/hostSessions";
import { useCanvas } from "../canvas/CanvasContext";
import { useLibraryActions } from "../nav/useLibraryActions";
import { usePort } from "../port/PortContext";
import { useShell } from "../state/ShellContext";
import { workspaceClosed } from "../state/shellReducer";
import "./documentReview.css";

export function DocumentReviewCard({ task }: { task: AgentTask }) {
  const t = useT();
  const host = hostEditorSessions(usePort().agent);
  const canvas = useCanvas();
  const { openFile } = useLibraryActions();
  const { state } = useShell();
  const [expanded, setExpanded] = useState(false);
  const [record, setRecord] = useState<DocumentReview | null>();
  const [busy, setBusy] = useState<string | null>(null);
  const pending = useRef(false);
  const [error, setError] = useState<{ id?: string; text: string }>();
  const [comment, setComment] = useState<{ id: string; text: string }>();

  async function perform(id: string, failure: string, operation: () => Promise<void>) {
    if (pending.current || !host) return;
    pending.current = true;
    setBusy(id);
    setError(undefined);
    try { await operation(); }
    catch { setError({ id, text: failure }); }
    finally {
      pending.current = false;
      setBusy(null);
    }
  }

  const load = () => perform("load", t("dx.documentReview.failure"), async () => setRecord(await host!.documentReview(task)));
  const locate = (fileId: string, item: DocumentReviewItem) => perform(item.id, t("dx.documentReview.locateFailed"), async () => {
    if (state.activeFileId !== fileId || state.page !== "editor" || workspaceClosed(state)) {
      await openFile(fileId, { inlineError: true, besideChat: true });
    }
    await canvas?.locateReview?.(fileId, item.location, item.status === "rejected" ? item.before : item.after);
  });
  const decide = (fileId: string, item: DocumentReviewItem, decision: DocumentReviewDecision) =>
    perform(item.id, t("dx.documentReview.actionFailed"), async () => {
      const updated = await host!.decideDocumentReview(task, item.id, decision);
      if (updated.fileChanged) await canvas?.invalidate?.(fileId, { whenClean: true });
      setRecord(updated);
      if (decision.action === "comment") setComment(undefined);
    });

  if (!host) return null;
  return <section className="dx-document-review" aria-label={t("dx.documentReview.title")}>
    <button type="button" className="dx-btn" data-act="document-review-toggle" aria-expanded={expanded}
      onClick={() => {
        setExpanded(!expanded);
        if (!expanded) void load();
      }}>
      <FileDiff size={16} strokeWidth={1.5} />{record
        ? t("dx.documentReview.titleWithCount", { count: record.items.length })
        : t("dx.documentReview.title")}
    </button>
    {expanded && <>
      {busy === "load" && <p role="status">{t("dx.documentReview.loading")}</p>}
      {error?.id === "load" && <p role="alert">{error.text} <button className="dx-btn" onClick={() => void load()}>{t("dx.documentReview.refresh")}</button></p>}
      {record === null && <p>{t("dx.documentReview.empty")}</p>}
      {record?.items.map(item => {
        const { location } = item;
        const name = location.kind === "word" ? t("dx.documentReview.paragraph", { paragraph: location.paragraph }) :
          location.kind === "slides" ? t("dx.documentReview.slide", { slide: location.slide, shape: location.shape }) :
            `${location.sheet}!${location.address}`;
        const conflict = record.conflict?.itemId === item.id ? record.conflict : undefined;
        const editingComment = comment?.id === item.id;
        const disabled = busy !== null;
        return <section className="dx-document-review-item" key={item.id} data-review-item={item.id} aria-label={name}>
          <header>
            <strong>{name}</strong>
            <small>{t(`dx.documentReview.status.${item.status}`)}</small>
          </header>
          <dl className="dx-document-review-diff">
            <dt>{t("dx.documentReview.before")}</dt><dd>{item.before || "—"}</dd>
            <dt>{t("dx.documentReview.after")}</dt><dd>{item.after || "—"}</dd>
          </dl>
          <div className="dx-actions">
            <button type="button" className="dx-ib" title={t("dx.documentReview.locate")} aria-label={t("dx.documentReview.locate")}
              disabled={disabled || !canvas?.locateReview || !record.version}
              onClick={() => void locate(record.fileId, conflict?.location ? { ...item, location: conflict.location,
                before: conflict.text ?? "", after: conflict.text ?? "" } : item)}>
              <Crosshair size={16} strokeWidth={1.5} />
            </button>
            {item.status === "pending" && <>
              <button type="button" className="dx-btn" disabled={disabled || !record.version}
                onClick={() => void decide(record.fileId, item, { action: "accept" })}><Check size={14} strokeWidth={1.5} />{t("dx.documentReview.accept")}</button>
              <button type="button" className="dx-btn" disabled={disabled || !record.version}
                onClick={() => void decide(record.fileId, item, { action: "reject" })}><X size={14} strokeWidth={1.5} />{t("dx.documentReview.reject")}</button>
            </>}
            {(item.status === "accepted" || item.status === "rejected") &&
              <button type="button" className="dx-btn" disabled={disabled || !record.version}
                onClick={() => void decide(record.fileId, item, { action: "undo" })}><Undo2 size={14} strokeWidth={1.5} />{t("dx.documentReview.undo")}</button>}
            <button type="button" className="dx-ib" title={t("dx.documentReview.comment")} aria-label={t("dx.documentReview.comment")}
              disabled={disabled || !!comment} onClick={() => setComment({ id: item.id, text: "" })}><MessageSquare size={16} strokeWidth={1.5} /></button>
          </div>
          {conflict && <div>
            <p role="alert">{t("dx.documentReview.conflict")}</p>
            {conflict.text !== undefined && <dl className="dx-document-review-diff">
              <dt>{t("dx.documentReview.current")}</dt><dd>{conflict.text || "—"}</dd>
              <dt>{t("dx.documentReview.after")}</dt><dd>{item.after || "—"}</dd>
            </dl>}
            {record.version && <div className="dx-actions">
              <button type="button" className="dx-btn" disabled={disabled}
                onClick={() => void decide(record.fileId, item, { action: "keep-current", version: record.version! })}>{t("dx.documentReview.keep")}</button>
              {conflict.observation && <button type="button" className="dx-btn" disabled={disabled}
                onClick={() => void decide(record.fileId, item, { action: "apply-proposal", version: record.version!,
                  observation: conflict.observation! })}>{t("dx.documentReview.applyProposal")}</button>}
            </div>}
          </div>}
          {item.comments.map(note => <p className="dx-document-review-comment" key={note.id}>{note.text}</p>)}
          {editingComment && <form onSubmit={event => {
            event.preventDefault();
            if (comment.text.trim()) void decide(record.fileId, item, { action: "comment", text: comment.text });
          }}>
            <textarea aria-label={t("dx.documentReview.comment")} autoFocus disabled={disabled} value={comment.text} maxLength={2000}
              onChange={event => setComment({ id: item.id, text: event.target.value })} />
            <div className="dx-actions">
              <button type="button" className="dx-btn" disabled={disabled} onClick={() => setComment(undefined)}>{t("dx.documentReview.cancel")}</button>
              <button type="submit" className="dx-btn" disabled={disabled || !comment.text.trim()}>{t("dx.documentReview.save")}</button>
            </div>
          </form>}
          {error?.id === item.id && <p role="alert">{error.text}</p>}
          <details>
            <summary>{t("dx.documentReview.versions")}</summary>
            <dl className="dx-document-review-versions">
              <dt>{t("dx.documentReview.original")}</dt><dd title={item.beforeVersion}>{item.beforeVersion.slice(0, 12)}</dd>
              <dt>{t("dx.documentReview.edited")}</dt><dd title={item.afterVersion}>{item.afterVersion.slice(0, 12)}</dd>
              <dt>{t("dx.documentReview.current")}</dt><dd title={record.version ?? undefined}>{record.version?.slice(0, 12) ?? "—"}</dd>
            </dl>
          </details>
        </section>;
      })}
    </>}
  </section>;
}
