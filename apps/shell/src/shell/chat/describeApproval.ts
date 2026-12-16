import type { Locale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestion } from "../../shared/uiPort";
import { approvalNodeKind } from "@officedex/contracts/approval";
export { approvalNodeKind };

export type ApprovalKind = NonNullable<ReturnType<typeof approvalNodeKind>>;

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

const numberFormatLabels: Record<Locale, Record<string, string>> = {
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

const alignLabels: Record<Locale, Record<string, string>> = {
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
  locale: Locale,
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
  locale: Locale,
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

export function basenameOf(raw: string): string {
  const cleaned = raw.replace(/^"|"$/g, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? cleaned;
}

type ApprovalDescriptionInput = Partial<Pick<AgentQuestion, "text" | "approvalScope" | "details" | "changes">>;

export function describeApproval(kind: ApprovalKind, question: ApprovalDescriptionInput, locale: Locale, t: ReturnType<typeof useT>) {
  const approvalScope = question.approvalScope;
  const rawDetails = question.details ?? [];
  const edit = kind === "editApproval";
  const network = kind === "sandboxApproval" &&
    (approvalScope?.network === true || rawDetails.some(detail => detail.label === "Outbound network"));
  const files = edit ? [] : [...new Set([
    ...(approvalScope?.readPaths ?? []),
    ...(approvalScope?.writePaths ?? []),
    ...rawDetails.filter(detail => ["Allow reading", "Allow writing"].includes(detail.label)).map(detail => detail.value),
  ].filter(Boolean))];
  const purpose = rawDetails.find(detail => detail.label === "Purpose")?.value.trim() || undefined;
  const type = edit ? "edit" : network ? "network" : kind === "sandboxApproval" ? "files" : kind === "mcpApproval" ? "mcp" : "script";
  const name = edit ? approvalScope?.fileName : approvalScope?.toolName ?? rawDetails.find(detail => detail.label === "Tool")?.value;
  const write = edit && approvalScope?.editSummary?.action === "write_file";
  const overwrite = write && approvalScope.editSummary?.overwrite === true;
  const highRisk = approvalScope?.highRisk === true || overwrite;
  const sessionLabel = highRisk || approvalScope?.network || files.length ? undefined
    : edit ? t("dx.approval.allowEdits")
    : kind === "scriptApproval" ? t("dx.approval.allowScripts")
    : kind === "mcpApproval" && name ? t("dx.approval.allowTool", { tool: name }) : undefined;
  const title = edit
    ? name ? t(`dx.approval.${overwrite ? "overwriteFile" : write ? "writeFile" : "edit"}Title`, { name }) : question.text || t("dx.review.title")
    : t(`dx.approval.${type}Title`, { name: name || "MCP" });
  return {
    type, name, title, purpose, highRisk, files, sessionLabel,
    icon: edit ? editIconName(approvalScope) : network ? "Globe" as const : "LockKeyhole" as const,
    scope: edit ? formatEditSummary(approvalScope, locale) ?? t("dx.approval.editBodyFallback")
      : t(`dx.approval.${network && files.length ? "networkAndFiles" : type}Body`),
    verb: t(overwrite ? "dx.approval.overwrite" : edit ? "dx.review.apply" : "dx.approval.allowOnce"),
    examples: edit ? approvalScope?.editSummary?.examples ?? [] : [],
    changes: edit ? question.changes ?? [] : [],
    details: rawDetails.map(({ label, value }) => ({ label, value: formatTechnicalDetail(label, value, kind) })),
  };
}
