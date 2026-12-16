import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import { approveSessionOption } from "@officedex/contracts/approval";
import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestion, AgentTask } from "../../shared/uiPort";
import type { Agent } from "../agent/AgentContext";
import { Icon } from "../kit/Icon";
import { closeMenu, menuIsOpen, openMenu } from "../kit/layers";
import { approvalNodeKind, basenameOf, describeApproval, type ApprovalKind } from "./describeApproval";

type Props = { task?: AgentTask | null; agent: Agent; panel: RefObject<HTMLElement | null>; escapeRejects?: boolean };

export function ApprovalDock(props: Props) {
  const { task, agent } = props;
  const question = task?.question;
  const kind = question && approvalNodeKind(question);
  const current = task?.status === "awaiting-review" && question && kind &&
    task.id === agent.task?.id && question.id === agent.task.question?.id;
  const t = useT();
  const locale = useLocale();
  const description = current ? describeApproval(kind, question, locale, t) : undefined;
  return <>
    <span className="dx-approval-announcement" aria-live="polite">{description?.title}</span>
    {description && current ? <PendingApproval key={`${task.id}:${question.id}`} {...props}
      question={question} kind={kind} description={description} /> : null}
  </>;
}

export function ApprovalTechnicalDetails({ details }: { details: ReturnType<typeof describeApproval>["details"] }) {
  return <dl className="dx-definition dx-agent-question-details dx-approval-details" data-question-details>
    {details.map(({ label, value }, index) => (
      <div key={index}>
        <dt>{label}</dt>
        <dd><pre className="dx-tool-node-output">{value}</pre></dd>
      </div>
    ))}
  </dl>;
}

function PendingApproval({ agent, panel, question, kind, description, escapeRejects = true }: Props & {
  question: AgentQuestion; kind: ApprovalKind; description: ReturnType<typeof describeApproval>;
}) {
  const t = useT();
  const titleId = useId();
  const detailsId = useId();
  const dock = useRef<HTMLDivElement>(null);
  const split = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const mac = /Mac/i.test(navigator.platform);
  const approve = question.options.find(option => option.id === "approve") ??
    question.options.find(option => !["reject", "approve-turn", approveSessionOption].includes(option.id));
  const reject = question.options.find(option => option.id === "reject");
  const sessionLabel = approve && question.options.some(option => option.id === approveSessionOption)
    ? description.sessionLabel : undefined;
  const { icon, title, purpose, scope, verb, highRisk, files, examples, changes, details } = description;

  useLayoutEffect(() => {
    const root = panel.current;
    const card = dock.current;
    if (!root || !card) return;
    const measure = () => {
      if (root.clientHeight > 0) card.style.setProperty("--dx-approval-pane-half", `${root.clientHeight / 2}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [panel]);

  useLayoutEffect(() => {
    const anchor = split.current;
    return () => {
      if (anchor?.getAttribute("aria-expanded") === "true") closeMenu();
    };
  }, []);

  useEffect(() => {
    const root = panel.current;
    if (!root) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const focused = root.ownerDocument.activeElement;
      if (!focused || !root.contains(focused) || focused.closest('textarea, input, [contenteditable]:not([contenteditable="false"])') ||
          event.defaultPrevented || event.isComposing || event.repeat || menuIsOpen() || submitting.current) return;
      const option = event.key === "Escape" && escapeRejects ? reject
        : event.key === "Enter" && (mac ? event.metaKey : event.ctrlKey) ? approve : undefined;
      if (!option) return;
      event.preventDefault();
      event.stopPropagation();
      void submit(option.id);
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  });

  async function submit(optionId: string) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    try {
      await agent.answer({ optionId });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <div ref={dock} className={highRisk ? "dx-approval-dock dx-approval-high-risk" : "dx-approval-dock"}
      role="group" data-approval={kind} aria-labelledby={titleId} aria-busy={pending}>
      <div className="dx-approval-heading">
        <span className="dx-approval-icon"><Icon name={icon} /></span>
        <strong id={titleId}>{title}</strong>
        {highRisk ? <span className="dx-approval-risk-badge">{t("dx.approval.highRiskBadge")}</span> : null}
      </div>
      <div className="dx-approval-content">
        {purpose ? <p className="dx-approval-purpose">{t("dx.approval.purpose", { purpose })}</p> : null}
        <p className="dx-approval-summary">{scope}</p>
        {files.length ? <div className="dx-approval-files" aria-label={t("dx.approval.targetFiles")}>
          {files.map(path => <span key={path} className="dx-approval-file-chip" title={path}>{basenameOf(path)}</span>)}
        </div> : null}
        {changes.length ? <div className="dx-review-diff">
          {changes.map((change, index) => <section key={index}>
            <strong>{t("dx.review.before")}</strong><pre>{change.before || "—"}</pre>
            <strong>{t("dx.review.after")}</strong><pre>{change.after || "—"}</pre>
          </section>)}
        </div> : null}
        {examples.length ? <ul className="dx-approval-examples">
          {examples.map((line, index) => <li key={index}>{line}</li>)}
        </ul> : null}
        {details.length ? <div id={detailsId} hidden={!expanded}><ApprovalTechnicalDetails details={details} /></div> : null}
      </div>
      <div className="dx-approval-footer">
        <div className="dx-approval-footer-copy">
          {details.length ? <button type="button" className="dx-approval-link" data-act="approval-details"
            aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(!expanded)}>
            {t(expanded ? "dx.approval.hideDetails" : "dx.approval.showTechnical")}
          </button> : null}
          {reject ? <button type="button" className="dx-approval-link dx-approval-hint" data-act="approval-type"
            disabled={pending} onClick={() => dock.current?.parentElement?.querySelector<HTMLTextAreaElement>("textarea[data-draft]")?.focus()}>
            {t("dx.approval.typedHint")}
          </button> : null}
        </div>
        <div className="dx-approval-actions">
          {reject ? <button type="button" className="dx-btn" data-act="agent-answer" data-option-id={reject.id}
            data-tooltip={escapeRejects ? t("dx.approval.reject") : undefined}
            disabled={pending} aria-keyshortcuts={escapeRejects ? "Escape" : undefined} onClick={() => void submit(reject.id)}>
            {t("dx.approval.reject")}
            {escapeRejects && <kbd className="dx-approval-shortcut" aria-hidden="true">Esc</kbd>}
          </button> : null}
          <div className="dx-approval-primary" data-split={Boolean(sessionLabel)}>
            {approve ? <button type="button" className="dx-btn dx-primary dx-approval-allow" data-act="agent-answer" data-option-id={approve.id}
              data-tooltip={verb}
              disabled={pending} aria-keyshortcuts={mac ? "Meta+Enter" : "Control+Enter"} onClick={() => void submit(approve.id)}>
              {pending ? <span className="dx-approval-spinner" aria-hidden="true" /> : null}
              <span data-loading={pending}>
                {verb}<kbd className="dx-approval-shortcut" aria-hidden="true">{mac ? "⌘↩" : "Ctrl↩"}</kbd>
              </span>
            </button> : null}
            {sessionLabel ? <button ref={split} type="button" className="dx-btn dx-primary dx-approval-split"
              data-act="approval-more" aria-haspopup="menu" aria-expanded="false"
              aria-label={sessionLabel} title={sessionLabel} data-tooltip={sessionLabel} disabled={pending}
              onClick={event => {
                const anchor = event.currentTarget;
                if (anchor.getAttribute("aria-expanded") === "true") closeMenu(true);
                else openMenu(anchor, [{ label: sessionLabel, onSelect: () => void submit(approveSessionOption) }],
                  { side: "below", label: sessionLabel });
              }}><ChevronDown className="dx-icon" size={12} aria-hidden="true" /></button> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
