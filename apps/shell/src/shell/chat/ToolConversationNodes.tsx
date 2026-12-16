import { useState } from "react";
import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentStepCall, AgentTask } from "../../shared/uiPort";
import { Icon } from "../kit/Icon";
import { usePort } from "../port/PortContext";

const copy = {
  de: { mcpResult: "Externes Werkzeug", arguments: "Argumente", result: "Ergebnis", failed: "Fehlgeschlagen", exit: "Exitcode", signal: "Signal", stdout: "Ausgabe", stderr: "Fehlerprotokoll", permissionRequired: "Zusätzliche Berechtigung erforderlich.", nonText: "Nichttextausgabe", noOutput: "Keine Ausgabe.", preview: "Ausgabevorschau", unverified: "Quelle konnte nicht verifiziert werden", certificate: "Zertifikatsprüfung fehlgeschlagen. Fügen Sie den Quelltext ein, um fortzufahren." },
  es: { mcpResult: "Herramienta externa", arguments: "Argumentos", result: "Resultado", failed: "Error", exit: "Código de salida", signal: "Señal", stdout: "Salida", stderr: "Registro de errores", permissionRequired: "Se requiere permiso adicional.", nonText: "Salida no textual", noOutput: "Sin salida.", preview: "Vista previa", unverified: "No se pudo verificar la fuente", certificate: "No se pudo verificar el certificado. Pega el texto de la fuente para continuar." },
  fr: { mcpResult: "Outil externe", arguments: "Arguments", result: "Résultat", failed: "Échec", exit: "Code de sortie", signal: "Signal", stdout: "Sortie", stderr: "Journal des erreurs", permissionRequired: "Une autorisation supplémentaire est requise.", nonText: "Sortie non textuelle", noOutput: "Aucune sortie.", preview: "Aperçu de la sortie", unverified: "La source n’a pas pu être vérifiée", certificate: "Échec de la vérification du certificat. Collez le texte source pour continuer." },
  ja: { mcpResult: "外部ツール", arguments: "引数", result: "結果", failed: "失敗", exit: "終了コード", signal: "シグナル", stdout: "出力", stderr: "エラーログ", permissionRequired: "追加の権限が必要です。", nonText: "テキスト以外の出力", noOutput: "出力なし", preview: "出力プレビュー", unverified: "出典を確認できませんでした", certificate: "証明書の検証に失敗しました。元のテキストを貼り付けて続行できます。" },
  en: {
    mcpResult: "External tool",
    arguments: "Arguments",
    result: "Result",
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
    arguments: "参数",
    result: "结果",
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
  if (task.networkDeclined) {
    const lastDecline = task.resolvedApprovals?.slice().reverse().find(approval => approval.kind === "sandbox_escalation" &&
      approval.optionId === "reject" && (approval.approvalScope?.network ||
        approval.details?.some(detail => detail.label === "Outbound network")));
    // A typed refusal has already supplied the next instruction in this turn.
    if (!lastDecline?.reason) return { kind: "declined" };
  }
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

const LOOKUP_PREVIEW_LIMIT = 8;

function lookupUrl(target: string) {
  try {
    const url = new URL(target);
    if (url.protocol === "https:" || url.protocol === "http:") return url;
  } catch {
    // Malformed targets are still useful as plain text.
  }
}

function WebLookupRow({ call, taskStatus }: { call: AgentStepCall; taskStatus: AgentTask["status"] }) {
  const t = useT();
  const port = usePort();
  const page = call.name === "web_fetch";
  const target = call.target ?? "";
  const url = page ? lookupUrl(target) : undefined;
  const summary = call.summary?.trim() ?? "";
  const status = call.status === "running" && taskStatus === "done" ? "stopped" : call.status;
  const unavailable = status === "failed" || call.sourceLookup === "unavailable";
  const empty = call.sourceLookup === "empty" || (!page && summary === "0 results");
  const resultCount = !page && /^([1-9]\d*) results$/.exec(summary)?.[1];
  const host = url?.hostname.replace(/^www\./i, "");
  const fallback = page ? target.replace(/^https?:\/\//i, "").replace(/^www\./i, "") : target;
  // A title-less fetch can project a URL or a raw JSON excerpt as its summary.
  const hasTitle = page && !unavailable && !empty && summary && !/^(?:https?:\/\/|www\.|[{\[])/i.test(summary);
  const label = (hasTitle ? summary : fallback) || t(`dx.run.tool.${call.name}`);
  const icon = status === "stopped" ? "Clock3" : unavailable ? "CircleHelp" : page ? "Globe" : "Search";
  const meta = status === "running" ? t("dx.run.aria.inProgress")
    : status === "stopped" ? t("dx.run.aria.stopped")
    : unavailable ? t("dx.run.lookup.unavailable")
    : empty ? t("dx.run.lookup.empty")
    : resultCount ? t(resultCount === "1" ? "dx.run.lookup.result" : "dx.run.lookup.results", { count: resultCount })
    : host;
  const content = (
    <>
      <span className="dx-step-indicator" aria-hidden="true">
        {status === "running" ? <span className="dx-spinner" /> : <Icon name={icon} size={14} />}
      </span>
      <span className="dx-lookup-label" title={target}>{label}</span>
      {meta ? <small title={meta}>{meta}</small> : null}
      {url ? <Icon name="ArrowUpRight" size={12} className="dx-lookup-external" /> : null}
    </>
  );
  return (
    <li className="dx-step-call" data-call-status={status} data-unavailable={unavailable || undefined}>
      {url ? (
        <button type="button" className="dx-step-call-head" data-act="open-lookup"
          onClick={() => void port.system.openExternal(target).catch(() => undefined)}>
          {content}
        </button>
      ) : <div className="dx-step-call-head">{content}</div>}
    </li>
  );
}

export function WebLookupAttempts({ calls, taskStatus, initialOpen, onOpenChange }: {
  calls: AgentStepCall[];
  taskStatus: AgentTask["status"];
  initialOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(initialOpen);
  const [showAll, setShowAll] = useState(false);
  const lookups = calls.filter(call => call.status !== "skipped" && (call.name === "web_search" || call.name === "web_fetch"));
  if (!lookups.length) return null;

  const searches = lookups.filter(call => call.name === "web_search").length;
  const pages = lookups.length - searches;
  const counts = [
    searches && t(searches === 1 ? "dx.run.lookup.search" : "dx.run.lookup.searches", { count: searches }),
    pages && t(pages === 1 ? "dx.run.lookup.page" : "dx.run.lookup.pages", { count: pages }),
  ].filter(Boolean).join(" · ");
  const visible = showAll ? lookups : lookups.slice(0, LOOKUP_PREVIEW_LIMIT);

  return (
    <details className="dx-agent-tool" data-web-lookups open={open}>
      <summary onClick={event => {
        event.preventDefault();
        setOpen(!open);
        onOpenChange(!open);
      }}>
        <span className="dx-tool-node-heading">
          <Icon name="Search" size={14} />
          <span title={t("dx.run.lookup.title")}>{t("dx.run.lookup.title")}</span>
        </span>
        <small title={counts}>{counts}</small>
        <Icon name="ChevronRight" size={12} />
      </summary>
      <div className="dx-lookup-rail">
        <ul className="dx-step-calls">
          {visible.map(call => <WebLookupRow key={call.callId} call={call} taskStatus={taskStatus} />)}
        </ul>
        {visible.length < lookups.length ? (
          <button type="button" data-act="show-more-lookups" onClick={() => setShowAll(true)}>
            {t("dx.run.lookup.showMore", { count: lookups.length - visible.length })}
          </button>
        ) : null}
      </div>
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
  const hasMcpArguments =
    result.kind === "mcp" &&
    Boolean(result.arguments && typeof result.arguments === "object" && Object.keys(result.arguments).length > 0);
  const formattedArguments = hasMcpArguments ? JSON.stringify(result.arguments, null, 2) : "";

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
      ) : hasMcpArguments ? (
        <>
          <strong>{text.arguments}</strong>
          <pre className="dx-tool-node-output">{formattedArguments}</pre>
          <strong>{text.result}</strong>
          {output ? <pre className="dx-tool-node-output">{output}</pre> : <p>{text.noOutput}</p>}
        </>
      ) : output ? <pre className="dx-tool-node-output">{output}</pre> : <p>{text.noOutput}</p>}
      {truncated ? <p>{text.preview}</p> : null}
    </>
  );
}
