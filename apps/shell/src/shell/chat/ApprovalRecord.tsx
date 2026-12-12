import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { ResolvedApproval } from "../../shared/uiPort";
import { Icon } from "../kit/Icon";
import { ApprovalTechnicalDetails } from "./ApprovalDock";
import { approvalNodeKind, describeApproval } from "./describeApproval";

export function ApprovalRecord({ record }: { record: ResolvedApproval }) {
  const t = useT();
  const locale = useLocale();
  const kind = record.nodeKind ?? approvalNodeKind({
    kind: record.kind, allowFreeform: false, options: [{ id: record.optionId, label: "" }],
  });
  if (!kind) return null;
  const { icon, type, name, purpose, details, changes } = describeApproval(kind, record, locale, t);
  const rejected = record.optionId === "reject";
  const outcome = rejected ? "declined" : "allowed";
  const parts = record.reason ? [t("dx.approval.record.reason", { reason: record.reason })] : [
    t(`dx.approval.record.${outcome}.${type}`, { name: name || (type === "mcp" ? "MCP" : t("dx.approval.record.document")) }),
    ...(!rejected && purpose ? [purpose] : []),
  ];
  const line = parts.join(" · ");
  const summary = <><Icon name={icon} /><span title={line}>{line}</span></>;
  const technical = [
    ...details,
    ...changes.flatMap(({ before, after }) => [
      { label: t("dx.review.before"), value: before },
      { label: t("dx.review.after"), value: after },
    ]),
  ];
  if (!technical.length) return <div className="dx-approval-record" data-approval-record={record.gateId}>
    <div className="dx-approval-record-line">{summary}</div>
  </div>;
  return <details className="dx-approval-record" data-approval-record={record.gateId}>
    <summary className="dx-approval-record-line" data-act="approval-record-details">
      {summary}<Icon name="ChevronRight" size={12} />
    </summary>
    <ApprovalTechnicalDetails details={technical} />
  </details>;
}
