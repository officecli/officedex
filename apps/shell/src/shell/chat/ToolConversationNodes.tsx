import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentStepCall, AgentTask } from "../../shared/uiPort";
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
