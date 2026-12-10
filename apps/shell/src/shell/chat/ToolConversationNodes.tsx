import { useId, useRef, useState } from "react";
import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestion, AgentStepCall, AgentTask } from "../../shared/uiPort";
import type { Agent } from "../agent/AgentContext";
import { Icon } from "../kit/Icon";

const copy = {
  de: { mcpResult: "Externes Werkzeug", failed: "Fehlgeschlagen", exit: "Exitcode", signal: "Signal", stdout: "Ausgabe", stderr: "Fehlerprotokoll", permissionRequired: "Zusätzliche Berechtigung erforderlich.", nonText: "Nichttextausgabe", noOutput: "Keine Ausgabe.", preview: "Ausgabevorschau", unverified: "Quelle konnte nicht verifiziert werden", certificate: "Zertifikatsprüfung fehlgeschlagen. Fügen Sie den Quelltext ein, um fortzufahren." },
  es: { mcpResult: "Herramienta externa", failed: "Error", exit: "Código de salida", signal: "Señal", stdout: "Salida", stderr: "Registro de errores", permissionRequired: "Se requiere permiso adicional.", nonText: "Salida no textual", noOutput: "Sin salida.", preview: "Vista previa", unverified: "No se pudo verificar la fuente", certificate: "No se pudo verificar el certificado. Pega el texto de la fuente para continuar." },
  fr: { mcpResult: "Outil externe", failed: "Échec", exit: "Code de sortie", signal: "Signal", stdout: "Sortie", stderr: "Journal des erreurs", permissionRequired: "Une autorisation supplémentaire est requise.", nonText: "Sortie non textuelle", noOutput: "Aucune sortie.", preview: "Aperçu de la sortie", unverified: "La source n’a pas pu être vérifiée", certificate: "Échec de la vérification du certificat. Collez le texte source pour continuer." },
  ja: { mcpResult: "外部ツール", failed: "失敗", exit: "終了コード", signal: "シグナル", stdout: "出力", stderr: "エラーログ", permissionRequired: "追加の権限が必要です。", nonText: "テキスト以外の出力", noOutput: "出力なし", preview: "出力プレビュー", unverified: "出典を確認できませんでした", certificate: "証明書の検証に失敗しました。元のテキストを貼り付けて続行できます。" },
  en: {
    mcpResult: "External tool",
    failed: "Failed",
    exit: "Exit code",
    signal: "Signal",
    stdout: "Output",
    stderr: "Error log",
    permissionRequired: "Additional permission required.",
    nonText: "Non-text tool output",
    noOutput: "No output.",
    preview: "Output preview",
    unverified: "Source could not be verified",
    certificate: "Certificate verification failed. You can paste the source text to continue.",
  },
  zh: {
    mcpResult: "外部工具",
    failed: "失败",
    exit: "退出码",
    signal: "信号",
    stdout: "输出",
    stderr: "错误日志",
    permissionRequired: "需要额外权限。",
    nonText: "非文本工具输出",
    noOutput: "无输出。",
    preview: "输出预览",
    unverified: "来源尚未核实",
    certificate: "来源网站的证书验证失败。可以粘贴原文继续整理。",
  },
};

export function toolResultCopy(locale: keyof typeof copy) {
  return copy[locale];
}

export function approvalNodeKind(question: AgentQuestion) {
  if (question.kind === "sandbox_escalation") return "sandboxApproval";
  if (question.kind === "mcp_approval") return "mcpApproval";
  if (question.kind === "edit_review") {
    if (question.options.some(option => option.id === "draft-reviewed")) return undefined;
    if (question.options.some(option => option.id.startsWith("run-script-once-"))) return "scriptApproval";
    return "editApproval";
  }
}

type ApprovalKind = NonNullable<ReturnType<typeof approvalNodeKind>>;

function formatTechnicalDetail(label: string, value: string, kind: ApprovalKind): string {
  if (label === "Script source") {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* keep original */
    }
  }
  if (kind === "editApproval") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        /* keep original */
      }
    }
    const lastNewline = trimmed.lastIndexOf("\n");
    if (lastNewline > 0) {
      const prefix = trimmed.slice(0, lastNewline);
      const tail = trimmed.slice(lastNewline + 1).trim();
      if (tail.startsWith("{") || tail.startsWith("[")) {
        try {
          return `${prefix}\n${JSON.stringify(JSON.parse(tail), null, 2)}`;
        } catch {
          /* keep original */
        }
      }
    }
  }
  return value;
}

const numberFormatLabels: Record<keyof typeof copy, Record<string, string>> = {
  de: { auto: "automatisch", text: "Text", number: "Zahl", percent: "Prozent", currency: "Währung", accounting: "Buchhaltung", date: "Datum", time: "Uhrzeit", fraction: "Bruch", scientific: "wissenschaftlich", special: "Sonderformat" },
  es: { auto: "automático", text: "texto", number: "número", percent: "porcentaje", currency: "moneda", accounting: "contabilidad", date: "fecha", time: "hora", fraction: "fracción", scientific: "científico", special: "especial" },
  fr: { auto: "automatique", text: "texte", number: "nombre", percent: "pourcentage", currency: "monnaie", accounting: "comptabilité", date: "date", time: "heure", fraction: "fraction", scientific: "scientifique", special: "spécial" },
  ja: { auto: "自動", text: "文字列", number: "数値", percent: "パーセント", currency: "通貨", accounting: "会計", date: "日付", time: "時刻", fraction: "分数", scientific: "指数", special: "その他" },
  en: {
    auto: "auto", text: "text", number: "number", percent: "percent", currency: "currency",
    accounting: "accounting", date: "date", time: "time", fraction: "fraction", scientific: "scientific", special: "special",
  },
  zh: {
    auto: "自动", text: "文本", number: "数字", percent: "百分比", currency: "货币",
    accounting: "会计", date: "日期", time: "时间", fraction: "分数", scientific: "科学计数", special: "特殊",
  },
};

const alignLabels: Record<keyof typeof copy, Record<string, string>> = {
  de: { left: "linksbündig", center: "zentriert", right: "rechtsbündig", justify: "Blocksatz" },
  es: { left: "izquierda", center: "centrado", right: "derecha", justify: "justificado" },
  fr: { left: "à gauche", center: "centré", right: "à droite", justify: "justifié" },
  ja: { left: "左揃え", center: "中央揃え", right: "右揃え", justify: "両端揃え" },
  en: { left: "left-aligned", center: "centered", right: "right-aligned", justify: "justified" },
  zh: { left: "左对齐", center: "居中", right: "右对齐", justify: "两端对齐" },
};

function formatStyleSummary(
  details: NonNullable<NonNullable<AgentQuestion["approvalScope"]>["editSummary"]>["styleDetails"],
  styleKeys: string[] | undefined,
  locale: keyof typeof copy,
): string {
  const parts: string[] = [];
  if (details?.numberFormat) {
    const base = numberFormatLabels[locale][details.numberFormat] ?? details.numberFormat;
    if (typeof details.precision === "number") {
      parts.push(locale === "zh" ? `${base}（${details.precision} 位小数）` : `${base} (${details.precision} decimals)`);
    } else {
      parts.push(base);
    }
  }
  if (details?.align) parts.push(alignLabels[locale][details.align] ?? details.align);
  if (details?.bold === true) parts.push(locale === "zh" ? "加粗" : "bold");
  if (details?.italic === true) parts.push(locale === "zh" ? "斜体" : "italic");
  if (details?.background) parts.push(locale === "zh" ? `背景色 ${details.background}` : `fill ${details.background}`);
  if (details?.color) parts.push(locale === "zh" ? `字色 ${details.color}` : `text ${details.color}`);
  if (parts.length > 0) return parts.join(locale === "zh" ? "、" : ", ");
  if (styleKeys?.length) return styleKeys.slice(0, 4).join(", ");
  return locale === "zh" ? "单元格样式" : "cell styles";
}

function formatEditSummary(
  scope: AgentQuestion["approvalScope"],
  locale: keyof typeof copy,
): string | null {
  const summary = scope?.editSummary;
  const target = scope?.target;
  if (!summary) return target ?? null;

  const isZh = locale === "zh";
  switch (summary.action) {
    case "format_cells": {
      const styleText = formatStyleSummary(summary.styleDetails, summary.styleKeys, locale);
      return isZh
        ? `设置${target ? ` ${target} ` : "单元格"}格式：${styleText}`
        : `Format ${target ?? "cells"}: ${styleText}`;
    }
    case "replace_formulas": {
      const cells = summary.cells ?? 0;
      const formulas = summary.formulas ?? 0;
      if (isZh) {
        return `将覆盖${target ? ` ${target} ` : "目标区域"}中的公式${cells ? `（共 ${cells} 个单元格${formulas ? `，含 ${formulas} 个公式` : ""}）` : ""}`;
      }
      return `Replace formulas in ${target ?? "target range"}${cells ? ` (${cells} ${cells === 1 ? "cell" : "cells"}${formulas ? `, ${formulas} ${formulas === 1 ? "formula" : "formulas"}` : ""})` : ""}`;
    }
    case "clear_cells": {
      const cells = summary.cells ?? 0;
      return isZh
        ? `清空${target ? ` ${target} ` : ""}共 ${cells} 个单元格`
        : `Clear ${cells} ${cells === 1 ? "cell" : "cells"}${target ? ` in ${target}` : ""}`;
    }
    case "write_cells": {
      const cells = summary.cells ?? 0;
      const formulas = summary.formulas ?? 0;
      if (isZh) {
        return `向${target ? ` ${target} ` : "工作表"}写入 ${cells} 个单元格${formulas ? `（含 ${formulas} 个公式）` : ""}`;
      }
      return `Write ${cells} ${cells === 1 ? "cell" : "cells"}${target ? ` in ${target}` : ""}${formulas ? ` (includes ${formulas} ${formulas === 1 ? "formula" : "formulas"})` : ""}`;
    }
    case "delete_rows":
    case "insert_rows":
    case "delete_columns":
    case "insert_columns": {
      const isDelete = summary.action.startsWith("delete_");
      const isRows = summary.action.endsWith("_rows");
      const start = summary.startIndex ?? 1;
      const count = summary.count ?? 1;
      const end = start + count - 1;
      const rangeStr = count > 1 ? `${start}–${end}` : String(start);
      if (isZh) {
        const unit = isRows ? "行" : "列";
        return isDelete
          ? `删除第 ${rangeStr} ${unit}（共 ${count} ${unit}）`
          : `在第 ${start} ${unit}位置插入 ${count} ${unit}`;
      }
      const unit = isRows ? (count === 1 ? "row" : "rows") : (count === 1 ? "column" : "columns");
      return isDelete
        ? `Delete ${isRows ? "row" : "column"} ${rangeStr} (${count} ${unit})`
        : `Insert ${count} ${unit} at ${isRows ? "row" : "column"} ${start}`;
    }
    case "add_worksheet":
      return isZh
        ? `新建工作表${summary.sheetName ? `「${summary.sheetName}」` : ""}`
        : `Add worksheet${summary.sheetName ? ` "${summary.sheetName}"` : ""}`;
    case "rename_worksheet":
      return isZh
        ? `将工作表重命名为${summary.sheetName ? `「${summary.sheetName}」` : "新名称"}`
        : `Rename worksheet${summary.sheetName ? ` to "${summary.sheetName}"` : ""}`;
    case "add_chart":
      return isZh
        ? `基于${target ? ` ${target} ` : "选中区域"}插入图表`
        : `Insert chart${target ? ` from ${target}` : ""}`;
    case "insert_image":
      return isZh
        ? `在${target ? ` ${target} ` : "工作表中"}插入图片`
        : `Insert image${target ? ` at ${target}` : ""}`;
    case "set_column_width": {
      const count = summary.count ?? 0;
      return isZh ? `调整 ${count} 列的列宽` : `Adjust width for ${count} ${count === 1 ? "column" : "columns"}`;
    }
    case "set_frozen_rows": {
      const count = summary.count ?? 0;
      if (count === 0) return isZh ? "取消冻结行" : "Unfreeze rows";
      return isZh ? `冻结前 ${count} 行` : `Freeze top ${count} ${count === 1 ? "row" : "rows"}`;
    }
    case "catalog_cleanup": {
      const count = summary.count ?? 0;
      return isZh ? `批量清理 ${count} 行数据` : `Apply catalog cleanup to ${count} ${count === 1 ? "row" : "rows"}`;
    }
    case "replace_text":
      return isZh ? "替换文档中的指定文本" : "Replace the matched text in this document.";
    case "edit_slides": {
      const count = summary.count ?? 1;
      return isZh ? `应用 ${count} 项幻灯片修改` : `Apply ${count} slide ${count === 1 ? "edit" : "edits"}.`;
    }
    case "write_file":
      return summary.overwrite
        ? (isZh ? "将覆盖项目中的现有文件。" : "This will overwrite the existing file in this project.")
        : (isZh ? "将在项目中写入该文件。" : "Write this file in the project.");
    default:
      return target ?? null;
  }
}

function editIconName(scope: AgentQuestion["approvalScope"]) {
  if (scope?.highRisk) return "LockKeyhole" as const;
  const name = scope?.fileName?.toLowerCase() ?? "";
  if (name.endsWith(".xlsx") || name.endsWith(".xls") || name.endsWith(".csv") || scope?.toolName?.startsWith("workbook.") || scope?.toolName?.startsWith("sheet.")) {
    return "Table2" as const;
  }
  if (name.endsWith(".pptx") || name.endsWith(".ppt") || scope?.toolName?.startsWith("presentation.")) {
    return "Presentation" as const;
  }
  return "FileText" as const;
}

function basenameOf(raw: string): string {
  const cleaned = raw.replace(/^"|"$/g, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? cleaned;
}

export function ToolApproval({ kind, task, question, agent }: {
  kind: ApprovalKind;
  task: AgentTask;
  question: AgentQuestion;
  agent: Agent;
}) {
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);

  const scope = question.approvalScope;
  const details = question.details ?? [];
  const isEdit = kind === "editApproval";
  const network =
    kind === "sandboxApproval" &&
    (scope?.network === true || details.some(detail => detail.label === "Outbound network"));
  const requestedPaths = isEdit ? [] : [
    ...(scope?.readPaths ?? []),
    ...(scope?.writePaths ?? []),
    ...details
      .filter(detail => detail.label === "Allow reading" || detail.label === "Allow writing")
      .map(detail => detail.value),
  ].filter((value, index, array) => Boolean(value) && array.indexOf(value) === index);
  const purpose = details.find(detail => detail.label === "Purpose")?.value;
  const mcpToolName = scope?.toolName ?? details.find(detail => detail.label === "Tool")?.value ?? "";

  const heading = (() => {
    if (isEdit) {
      if (scope?.fileName) {
        if (scope.editSummary?.action === "write_file") {
          return scope.editSummary.overwrite
            ? t("dx.approval.overwriteFileTitle", { name: scope.fileName })
            : t("dx.approval.writeFileTitle", { name: scope.fileName });
        }
        return t("dx.approval.editTitle", { name: scope.fileName });
      }
      return question.text || t("dx.review.title");
    }
    if (network) return t("dx.approval.networkTitle");
    if (kind === "sandboxApproval") return t("dx.approval.filesTitle");
    if (kind === "mcpApproval") return t("dx.approval.mcpTitle");
    return t("dx.approval.scriptTitle");
  })();

  const summary = (() => {
    if (isEdit) {
      const generated = formatEditSummary(scope, locale);
      if (generated) return generated;
      return scope?.fileName ? t("dx.approval.editBodyFallback") : "";
    }
    if (network) {
      return requestedPaths.length > 0
        ? t("dx.approval.networkAndFilesBody")
        : t("dx.approval.networkBody");
    }
    if (kind === "sandboxApproval") return t("dx.approval.filesBody");
    if (kind === "mcpApproval") return t("dx.approval.mcpBody", { name: mcpToolName || t("dx.run.tool.mcp", { name: "MCP" }) });
    return t("dx.approval.scriptBody");
  })();

  const current = task.status === "awaiting-review" &&
    agent.task?.id === task.id && agent.task.question?.id === question.id;

  async function submit(optionId: string) {
    if (!current || submitting.current) return;
    submitting.current = true;
    setPending(true);
    try {
      await agent.answer({ optionId });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  const iconName = isEdit ? editIconName(scope) : network ? "Globe" : "LockKeyhole";
  const examples = isEdit ? scope?.editSummary?.examples : undefined;

  return (
    <form
      className={scope?.highRisk ? "dx-agent-question dx-tool-approval dx-approval-high-risk" : "dx-agent-question dx-tool-approval"}
      data-form="task-input"
      data-id={task.id}
      data-approval={kind}
      aria-labelledby={titleId}
      aria-busy={pending}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="dx-tool-node-heading">
        <Icon name={iconName} size={15} />
        <strong id={titleId}>{heading}</strong>
        {scope?.highRisk ? <span className="dx-approval-risk-badge">{t("dx.approval.highRiskBadge")}</span> : null}
      </div>
      {summary ? <p className="dx-approval-summary">{purpose ? `${purpose} — ${summary}` : summary}</p> : null}
      {requestedPaths.length > 0 ? (
        <div className="dx-approval-files" aria-label={t("dx.approval.targetFiles")}>
          {requestedPaths.map((filePath) => (
            <span key={filePath} className="dx-approval-file-chip" title={filePath}>
              {basenameOf(filePath)}
            </span>
          ))}
        </div>
      ) : null}
      {isEdit && question.changes?.length ? (
        <div className="dx-review-diff">
          {question.changes.map((change, index) => (
            <section key={index}>
              <strong>{t("dx.review.before")}</strong>
              <pre>{change.before || "—"}</pre>
              <strong>{t("dx.review.after")}</strong>
              <pre>{change.after || "—"}</pre>
            </section>
          ))}
        </div>
      ) : null}
      {examples?.length ? (
        <ul className="dx-approval-examples">
          {examples.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
      <div className="dx-approval-actions" role="group" aria-label={t("dx.run.suggestedAnswers")}>
        {question.options.map((option, index) => {
          const isReject = option.id === "reject";
          const isAllowTurn = option.id === "approve-turn";
          const isPrimary = isEdit
            ? (!isReject && !isAllowTurn && (option.id === "approve" || index === 0))
            : !isReject;
          const label = isEdit
            ? isReject
              ? t("dx.review.reject")
              : isAllowTurn
                ? t("dx.approval.allowTurn")
                : t("dx.review.apply")
            : isReject
              ? t(network ? "dx.approval.rejectNetwork" : "dx.approval.reject")
              : t(network ? "dx.approval.allowNetwork" : "dx.approval.allowOnce");
          return (
            <button
              key={option.id}
              type="button"
              className={isPrimary ? "dx-btn dx-primary" : "dx-btn"}
              data-act="agent-answer"
              data-option-id={option.id}
              disabled={!current || pending}
              title={option.description}
              onClick={() => void submit(option.id)}
            >
              {label}
            </button>
          );
        })}
      </div>
      {details.length > 0 ? (
        <details className="dx-approval-tech">
          <summary>
            <Icon name="ChevronRight" size={12} />
            <span>{t("dx.approval.showTechnical")}</span>
          </summary>
          <dl className="dx-definition dx-agent-question-details" data-question-details>
            {details.map(({ label, value }, index) => (
              <div key={index}>
                <dt>{label}</dt>
                <dd>
                  <pre className="dx-tool-node-output">{formatTechnicalDetail(label, value, kind)}</pre>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </form>
  );
}

function parseOutput(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function scriptOutput(parsed: unknown) {
  if (!parsed || typeof parsed !== "object" || !("stdout" in parsed) || typeof parsed.stdout !== "string" ||
      !("stderr" in parsed) || typeof parsed.stderr !== "string") return;
  return {
    stdout: parsed.stdout,
    stderr: parsed.stderr,
    code: "code" in parsed && typeof parsed.code === "number" ? parsed.code : undefined,
    signal: "signal" in parsed && typeof parsed.signal === "string" ? parsed.signal : undefined,
    requiresApproval: "requiresApproval" in parsed && parsed.requiresApproval === true,
  };
}

function mcpOutput(parsed: unknown, nonText: string) {
  if (!Array.isArray(parsed)) return;
  return parsed.map(item => item?.type === "text" && typeof item.text === "string" ? item.text : nonText).join("\n\n");
}

export type ToolResult = NonNullable<AgentTask["toolResults"]>[number];

export function unverifiedSource(result?: ToolResult) {
  if (result?.name !== "script_run_with_network") return;
  const raw = result.text.slice(0, 16_384);
  const script = scriptOutput(parseOutput(raw));
  const output = script ? `${script.stderr}\n${script.stdout}` : raw.replace(/\\n/g, "\n");
  const failure = /^(?:(?:ERR(?:OR)?[\t :]+)?(?:<urlopen error |(?:urllib\.error\.)?URLError[:(])[^\n]*(?:SSLCertVerificationError|CERTIFICATE_VERIFY_FAILED)|(?:ssl\.)?SSLCertVerificationError[:(]|ERR(?:OR)?[\t :]+CERTIFICATE_VERIFY_FAILED\b|curl:\s*\(60\)\s+(?:SSL|server certificate))/im.exec(output);
  if (!failure) return;
  const url = output.slice(0, failure.index).trimEnd().match(/(?:^|\n)URL\s+(https?:\/\/[^\s]+)$/i)?.[1];
  let host = "";
  if (url) {
    try { host = new URL(url).hostname; } catch { /* Malformed script output has no displayable host. */ }
  }
  return { host };
}

export function sourceIssueOf(task: AgentTask): { kind: "declined" | "empty" | "unavailable"; host?: string } | undefined {
  if (task.sourceLookup === "found") return;
  if (task.networkDeclined) return { kind: "declined" };
  const networkResult = task.toolResults && [...task.toolResults].reverse().find(result => result.name === "script_run_with_network");
  const certificate = unverifiedSource(networkResult);
  if (certificate) return { kind: "unavailable", host: certificate.host };
  if (task.sourceLookup === "unavailable") {
    const target = task.steps.flatMap(step => step.calls ?? []).reverse().find(call =>
      call.name === "web_fetch" && (call.sourceLookup === "unavailable" || call.status === "failed"))?.target;
    if (target) {
      try { return { kind: "unavailable", host: new URL(target).hostname }; } catch { /* Not a URL. */ }
    }
  }
  if (task.sourceLookup) return { kind: task.sourceLookup };
}

export function WebLookupAttempts({ calls, taskStatus }: { calls: AgentStepCall[]; taskStatus?: AgentTask["status"] }) {
  const t = useT();
  const lookups = calls.filter(call => call.status !== "skipped" && (call.name === "web_search" || call.name === "web_fetch"));
  if (!lookups.length) return null;

  function effectiveStatus(call: AgentStepCall): AgentStepCall["status"] | "stopped" {
    if (call.status !== "running") return call.status;
    return taskStatus === "done" ? "stopped" : "running";
  }

  function outcome(call: AgentStepCall) {
    const status = effectiveStatus(call);
    if (status === "running") return t("dx.run.aria.inProgress");
    if (status === "stopped") return t("dx.run.aria.stopped");
    if (call.sourceLookup === "empty" || (call.name === "web_search" && call.summary === "0 results")) {
      return t("dx.run.lookup.empty");
    }
    if (call.sourceLookup === "unavailable" || call.status === "failed") return t("dx.run.lookup.unavailable");
    if (call.sourceLookup === "found") return t("dx.run.lookup.found");
    return t("dx.run.lookup.finished");
  }

  return (
    <details className="dx-agent-tool dx-tool-result" data-web-lookups>
      <summary>
        <span className="dx-tool-node-heading">
          <Icon name="Search" />
          <span>{t("dx.run.lookup.title")}</span>
        </span>
        <small>{t("dx.run.lookup.attemptCount", { count: lookups.length })}</small>
        <Icon name="ChevronRight" size={12} />
      </summary>
      <ul className="dx-step-calls dx-agent-tool-detail">
        {lookups.map(call => (
          <li key={call.callId} className="dx-step-call" data-call-status={effectiveStatus(call)}>
            <div className="dx-step-call-head">
              <span>{t(`dx.run.tool.${call.name}`)}{call.target ? `: ${call.target}` : ""}</span>
              <small>{outcome(call)}</small>
            </div>
            {call.name === "web_search" && /^[1-9]\d* results$/.test(call.summary ?? "") ? (
              <p className="dx-step-call-summary">{call.summary}</p>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ToolResultDetail({ result }: { result: ToolResult }) {
  const text = copy[useLocale()];
  const raw = result.text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
  const truncated = result.truncated || raw.length < result.text.length;
  const parsed = truncated ? null : parseOutput(raw);
  const script = result.kind === "script" ? scriptOutput(parsed) : undefined;
  const output = result.kind === "mcp" ? mcpOutput(parsed, text.nonText) ?? raw : raw;
  const certificateIssue = unverifiedSource(result);

  return (
    <>
      {certificateIssue ? (
        <p>{[certificateIssue.host, text.certificate].filter(Boolean).join(" · ")}</p>
      ) : null}
      {script ? (
        <>
          {script.code !== undefined && script.code !== 0 ? <p>{text.exit}: {script.code}</p> : null}
          {script.signal ? <p>{text.signal}: {script.signal}</p> : null}
          {script.requiresApproval ? <p>{text.permissionRequired}</p> : null}
          {script.stdout ? <><strong>{text.stdout}</strong><pre className="dx-tool-node-output">{script.stdout}</pre></> : null}
          {script.stderr ? <><strong>{text.stderr}</strong><pre className="dx-tool-node-output">{script.stderr}</pre></> : null}
          {!script.stdout && !script.stderr ? <p>{text.noOutput}</p> : null}
        </>
      ) : output ? <pre className="dx-tool-node-output">{output}</pre> : <p>{text.noOutput}</p>}
      {truncated ? <p>{text.preview}</p> : null}
    </>
  );
}
