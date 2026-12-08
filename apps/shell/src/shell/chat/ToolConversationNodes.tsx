import { useId, useRef, useState } from "react";
import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestion, AgentStepCall, AgentTask } from "../../shared/uiPort";
import type { Agent } from "../agent/AgentContext";
import { Icon } from "../kit/Icon";

const copy = {
  en: {
    scriptResult: "Helper step",
    mcpResult: "External tool",
    completed: "Done",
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
    ran: "Finished",
    earlier: "Earlier attempts",
  },
  zh: {
    scriptResult: "辅助处理",
    mcpResult: "外部工具",
    completed: "已完成",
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
    ran: "已完成",
    earlier: "此前的尝试",
  },
};

export function approvalNodeKind(question: AgentQuestion) {
  if (question.kind === "sandbox_escalation") return "sandboxApproval";
  if (question.kind === "mcp_approval") return "mcpApproval";
  if (question.kind === "edit_review" && question.options.some(option => option.id.startsWith("run-script-once-"))) {
    return "scriptApproval";
  }
}

type ApprovalKind = NonNullable<ReturnType<typeof approvalNodeKind>>;

function formatTechnicalDetail(label: string, value: string): string {
  if (label === "Script source") {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* keep original */
    }
  }
  return value;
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
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);

  const scope = question.approvalScope;
  const details = question.details ?? [];
  const network =
    kind === "sandboxApproval" &&
    (scope?.network === true || details.some(detail => detail.label === "Outbound network"));
  const requestedPaths = [
    ...(scope?.readPaths ?? []),
    ...(scope?.writePaths ?? []),
    ...details
      .filter(detail => detail.label === "Allow reading" || detail.label === "Allow writing")
      .map(detail => detail.value),
  ].filter((value, index, array) => Boolean(value) && array.indexOf(value) === index);
  const purpose = details.find(detail => detail.label === "Purpose")?.value;
  const mcpToolName = scope?.toolName ?? details.find(detail => detail.label === "Tool")?.value ?? "";

  const heading = (() => {
    if (network) return t("dx.approval.networkTitle");
    if (kind === "sandboxApproval") return t("dx.approval.filesTitle");
    if (kind === "mcpApproval") return t("dx.approval.mcpTitle");
    return t("dx.approval.scriptTitle");
  })();

  const summary = (() => {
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

  return (
    <form
      className="dx-agent-question dx-tool-approval"
      data-form="task-input"
      data-id={task.id}
      data-approval={kind}
      aria-labelledby={titleId}
      aria-busy={pending}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="dx-tool-node-heading">
        <Icon name={network ? "Globe" : "LockKeyhole"} size={15} />
        <strong id={titleId}>{heading}</strong>
      </div>
      <p className="dx-approval-summary">{purpose ? `${purpose} — ${summary}` : summary}</p>
      {requestedPaths.length > 0 ? (
        <div className="dx-approval-files" aria-label={t("dx.approval.targetFiles")}>
          {requestedPaths.map((filePath) => (
            <span key={filePath} className="dx-approval-file-chip" title={filePath}>
              {basenameOf(filePath)}
            </span>
          ))}
        </div>
      ) : null}
      <div className="dx-approval-actions" role="group" aria-label={t("dx.run.suggestedAnswers")}>
        {question.options.map((option) => {
          const isReject = option.id === "reject";
          return (
            <button
              key={option.id}
              type="button"
              className={isReject ? "dx-btn" : "dx-btn dx-primary"}
              data-act="agent-answer"
              data-option-id={option.id}
              disabled={!current || pending}
              title={option.description}
              onClick={() => void submit(option.id)}
            >
              {isReject
                ? t(network ? "dx.approval.rejectNetwork" : "dx.approval.reject")
                : t(network ? "dx.approval.allowNetwork" : "dx.approval.allowOnce")}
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
                  <pre className="dx-tool-node-output">{formatTechnicalDetail(label, value)}</pre>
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

type ToolResult = NonNullable<AgentTask["toolResults"]>[number];

function unverifiedSource(result?: ToolResult) {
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
  if (task.sourceLookup) return { kind: task.sourceLookup };
}

export function WebLookupAttempts({ calls }: { calls: AgentStepCall[] }) {
  const t = useT();
  const lookups = calls.filter(call => call.status !== "skipped" && (call.name === "web_search" || call.name === "web_fetch"));
  if (!lookups.length) return null;

  function outcome(call: AgentStepCall) {
    if (call.status === "running") return t("dx.run.aria.inProgress");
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
        <span>{t("dx.run.lookup.title")}</span>
        <small>{t("dx.run.lookup.attemptCount", { count: lookups.length })}</small>
        <Icon name="ChevronRight" size={12} />
      </summary>
      <ul className="dx-step-calls dx-agent-tool-detail">
        {lookups.map(call => (
          <li key={call.callId} className="dx-step-call" data-call-status={call.status}>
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

export function ToolAttempts({ results }: { results: ToolResult[] }) {
  const text = copy[useLocale()];
  const groups: ToolResult[][] = [];
  for (const result of results) {
    const previous = groups.at(-1);
    if (result.purpose && previous?.[0].purpose === result.purpose && previous[0].name === result.name) previous.push(result);
    else groups.push([result]);
  }
  return <>{groups.map(group => <ToolResultCard key={group[0].callId} result={group[group.length - 1]} history={
    group.length > 1 && <details>
      <summary>{text.earlier} ({group.length - 1})</summary>
      {group.slice(0, -1).map(result => <ToolResultCard key={result.callId} result={result} />)}
    </details>
  } />)}</>;
}

export function ToolResultCard({ result, history }: { result: ToolResult; history?: React.ReactNode }) {
  const text = copy[useLocale()];
  const raw = result.text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
  const truncated = result.truncated || raw.length < result.text.length;
  const parsed = truncated ? null : parseOutput(raw);
  const script = result.kind === "script" ? scriptOutput(parsed) : undefined;
  const output = result.kind === "mcp" ? mcpOutput(parsed, text.nonText) ?? raw : raw;
  const title = result.kind === "mcp" ? text.mcpResult : text.scriptResult;
  const certificateIssue = unverifiedSource(result);

  return (
    <details className="dx-agent-tool dx-tool-result" data-tool-result={result.kind}>
      <summary>
        <span className="dx-tool-node-heading">
          <Icon name={result.failed || certificateIssue ? "CircleHelp" : "CircleCheck"} size={15} />
          <span>{certificateIssue ? [result.purpose, certificateIssue.host, text.certificate].filter(Boolean).join(" · ") :
            result.purpose ?? [title, result.name].filter(Boolean).join(" · ")}</span>
        </span>
        <small>{certificateIssue ? text.unverified : result.failed ? text.failed : script ? text.ran : text.completed}</small>
        <Icon name="ChevronRight" size={12} />
      </summary>
      <div className="dx-agent-tool-detail">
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
        {history}
      </div>
    </details>
  );
}
