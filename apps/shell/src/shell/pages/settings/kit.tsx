import type { InputHTMLAttributes, ReactNode } from "react";

import { Icon } from "../../kit/Icon";
import { WorkspaceSelect, type WorkspaceSelectProps } from "../../kit/WorkspaceSelect";

/**
 * The three things a Settings section is made of — OD-UI-1.2 §12.
 *
 * A row is a title, one sentence, and one control. The title is plain text in
 * the row and the sentence is its paragraph, which is how the stylesheet finds
 * them; neither is a heading, because a section already has one.
 */
export function Row({ title, desc, children, className }: { title: string; desc?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={className ? `dx-setting-row ${className}` : "dx-setting-row"}>
      <div className="dx-grow">
        {title}
        {desc ? <p>{desc}</p> : null}
      </div>
      {children}
    </div>
  );
}

/** A preference that is on or off. It takes effect when pressed; there is no Save. */
export function Toggle({
  id,
  label,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      className="dx-switch"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      data-act="preference-toggle"
      data-id={id}
      onClick={() => onChange(!checked)}
    />
  );
}

/**
 * A setting chosen from a short list.
 *
 * WebKit draws an unstyled `<select>` as the system pop-up button and ignores
 * its height, so the General rows showed a control about 22px tall under a
 * 36px `min-height` (UX30-09). The native look is switched off and the box is
 * the stylesheet's: 36px, the interface type, and the same chevron the Local
 * sort uses. WorkspaceSelect supplies the themed option list.
 */
export function Select({ children, ...select }: WorkspaceSelectProps) {
  return (
    <span className="dx-setting-select">
      <WorkspaceSelect {...select}>{children}</WorkspaceSelect>
      <Icon name="ChevronDown" size={14} />
    </span>
  );
}

/** A labelled field in a dialog's form. */
export function Field({
  label,
  invalid,
  ...input
}: { label: string; invalid?: boolean } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="dx-form-field">
      <span>{label}</span>
      <input {...input} aria-invalid={invalid ? true : undefined} />
    </label>
  );
}
