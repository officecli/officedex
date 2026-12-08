/**
 * The two dialogs most actions need: "give this a name" and "are you sure".
 *
 * Both follow OD-UI-1.2 §08: the primary button is a specific verb rather than
 * "OK", Escape and Cancel are the same thing, a failed submit keeps what was
 * typed and says why next to the field, and a submit in flight cannot be
 * started twice.
 */
import { useId, useState, type FormEvent, type ReactNode } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { beginModalSubmission, closeModal, openModal } from "./layers";

interface NameDialogOptions {
  title: string;
  label: string;
  initial?: string;
  /** The primary button: "Create", "Rename", "Save". */
  action: string;
  pendingLabel?: string;
  helper?: ReactNode;
  /** Identifies the form for styles and desktop integration tests. */
  form?: string;
  /**
   * Resolve to finish; throw (or return a string) to keep the dialog open with
   * that message under the field.
   */
  onSubmit: (name: string) => Promise<string | void> | string | void;
}

function NameForm({ label, initial = "", action, pendingLabel, helper, form, onSubmit }: Omit<NameDialogOptions, "title">) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const errorId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const name = value.trim();
    if (!name) {
      setError(t("dx.form.nameRequired"));
      return;
    }
    const finish = beginModalSubmission();
    if (!finish) return;
    setBusy(true);
    let success = false;
    try {
      const refusal = await onSubmit(name);
      if (typeof refusal === "string" && refusal) {
        setError(refusal);
        return;
      }
      success = true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
      finish(success);
    }
  };

  return (
    <form data-form={form} onSubmit={(event) => void submit(event)}>
      <label className="dx-form-field">
        <span>{label}</span>
        <input
          name="name"
          type="text"
          value={value}
          required
          autoFocus
          readOnly={busy}
          onFocus={(event) => { if (initial && value === initial) event.target.select(); }}
          aria-describedby={error ? errorId : undefined}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            setError("");
          }}
        />
      </label>
      {error ? <p id={errorId} className="dx-error" role="alert">{error}</p> : null}
      {helper ? <p className="dx-helper">{helper}</p> : null}
      <div className="dx-form-actions">
        <button type="button" className="dx-btn" data-act="modal-close" disabled={busy} onClick={closeModal}>
          {t("dx.action.cancel")}
        </button>
        <button type="submit" className="dx-btn dx-primary" disabled={busy}>
          {busy ? (pendingLabel ?? t("dx.form.saving")) : action}
        </button>
      </div>
    </form>
  );
}

export function openNameDialog({ title, ...form }: NameDialogOptions) {
  openModal({ title, render: () => <NameForm {...form} /> });
}

interface ConfirmDialogOptions {
  title: string;
  /** What will happen, to what, and what is kept. */
  body: ReactNode;
  action: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}

function ConfirmBody({ body, action, danger = false, onConfirm }: Omit<ConfirmDialogOptions, "title">) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    if (busy) return;
    const finish = beginModalSubmission();
    if (!finish) return;
    setBusy(true);
    let success = false;
    try {
      await onConfirm();
      success = true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
      finish(success);
    }
  };

  return (
    <>
      {body}
      <div className="dx-form-actions">
        <button type="button" className="dx-btn" data-initial-focus={danger || undefined} disabled={busy} data-act="modal-close" onClick={closeModal}>
          {t("dx.action.cancel")}
        </button>
        <button type="button" className={`dx-btn dx-primary${danger ? " dx-destructive" : ""}`} disabled={busy} onClick={() => void confirm()}>
          {busy ? t("dx.form.working") : action}
        </button>
      </div>
      {error ? (
        <p className="dx-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

export function openConfirmDialog({ title, ...rest }: ConfirmDialogOptions) {
  openModal({ title, render: () => <ConfirmBody {...rest} /> });
}
