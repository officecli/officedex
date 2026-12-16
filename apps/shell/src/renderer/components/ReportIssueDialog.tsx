import { useEffect, useState, type FormEvent } from "react";
import { Copy } from "lucide-react";
import type { SupportPort } from "@officedex/contracts/services";
import { useT } from "@officedex/ui-shared/i18n";
import { beginModalSubmission, notice } from "../../shell/kit/layers";
import { usePort } from "../../shell/port/PortContext";

const SUPPORT_EMAIL = "support@officedex.ai";
const SUPPORT_EMAIL_URL = `mailto:${SUPPORT_EMAIL}`;

/** The shell owns the single dialog and its focus return target. */
export function ReportIssueDialog({ taskId, onCancel }: { taskId?: string; onCancel: () => void }) {
  const { support, system } = usePort();
  const t = useT();
  const [submitting, setSubmitting] = useState(false);
  const [description, setDescription] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState("");
  const [submissionId, setSubmissionId] = useState("");
  const [context, setContext] = useState<Awaited<ReturnType<SupportPort["context"]>> | null>(null);
  const requestId = submissionId || context?.requestId;

  useEffect(() => {
    if (!taskId) return;
    let cancelled = false;
    support.context(taskId).then(result => {
      if (!cancelled) setContext(result);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [taskId, support]);

  async function copy(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      notice(t("report.toast.copiedRequestId"));
    } catch {
      notice(t("report.toast.copyFailed"));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const reject = (name: string, message: string) => {
      setInvalid(name);
      setError(message);
      (form.elements.namedItem(name) as HTMLElement).focus();
    };
    if (!description.trim()) return reject("description", t("report.dialog.description.required"));
    if (description.trim().length < 10) return reject("description", t("report.dialog.description.minLength"));
    if (!form.querySelector<HTMLInputElement>("input[type=email]")!.validity.valid) {
      return reject("contactEmail", t("report.dialog.email.invalid"));
    }
    const finish = beginModalSubmission();
    if (!finish) return;
    setSubmitting(true);
    setInvalid("");
    setError("");
    try {
      const result = await support.report({ taskId, message: description, contactEmail: email.trim() || undefined });
      if (!result.ok) {
        if (result.requestId) setSubmissionId(result.requestId);
        throw new Error(result.reason || t("report.toast.error"));
      }
      const id = result.requestId || context?.requestId;
      finish(true);
      notice(t("report.toast.submitted", { ticketId: result.ref ?? "" }), id ? {
        key: "report-copy", label: t("report.toast.copyRequestId"), onClick: () => void copy(id),
      } : undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("report.toast.error"));
      setSubmitting(false);
      finish(false);
    }
  }

  return <form data-form="report-issue" noValidate onSubmit={submit}>
    {(requestId || context?.errorCode) && <div className="dx-report-context">
      {taskId && <span className="dx-pill">{t("report.dialog.contextBar.task", { taskId })}</span>}
      {requestId && <span className="dx-pill">{t("report.dialog.contextBar.request", { requestId })}</span>}
      {context?.errorCode && <span className="dx-pill">{t("report.dialog.contextBar.error", { errorCode: context.errorCode })}</span>}
      {requestId && <button type="button" className="dx-btn" onClick={() => void copy(requestId)}>
        <Copy size={14} />{t("report.dialog.copyRequestId")}
      </button>}
    </div>}
    <div className="dx-form-field">
      <label htmlFor="dx-report-description">{t("report.dialog.description.label")}</label>
      <textarea id="dx-report-description" name="description" required rows={4} maxLength={500}
        aria-invalid={invalid === "description"} placeholder={t("report.dialog.description.placeholder")}
        value={description} onChange={event => setDescription(event.target.value)} />
      <small className="dx-metadata">{description.length}/500</small>
    </div>
    <label className="dx-form-field">
      <span>{t("report.dialog.email.label")}</span>
      <input name="contactEmail" type="email" aria-invalid={invalid === "contactEmail"}
        placeholder={t("report.dialog.email.placeholder")} value={email} onChange={event => setEmail(event.target.value)} />
    </label>
    <p className="dx-helper">{t("report.dialog.supportHint")}{" "}
      <a href={SUPPORT_EMAIL_URL} onClick={event => {
        event.preventDefault();
        void system.openExternal(SUPPORT_EMAIL_URL).catch(() => undefined);
      }}>{SUPPORT_EMAIL}</a>
    </p>
    {error && <p className="dx-error" role="alert">{error}</p>}
    <div className="dx-form-actions">
      <button type="button" className="dx-btn" disabled={submitting} onClick={onCancel}>{t("report.dialog.cancel")}</button>
      <button type="submit" className="dx-btn dx-primary" disabled={submitting}>{t("report.dialog.submit")}</button>
    </div>
  </form>;
}
