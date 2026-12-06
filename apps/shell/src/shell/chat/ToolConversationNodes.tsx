import { useId, useRef, useState } from "react";
import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestion, AgentTask } from "../../shared/uiPort";
import type { Agent } from "../agent/AgentContext";
import { Icon } from "../kit/Icon";

const copy = {
  en: {
    scriptApproval: "Script approval",
    sandboxApproval: "Sandbox exception",
    mcpApproval: "MCP tool approval",
    scriptResult: "Script result",
    mcpResult: "MCP tool result",
    completed: "Succeeded",
    failed: "Failed",
    exit: "Exit code",
    signal: "Signal",
    stdout: "Standard output",
    stderr: "Standard error",
    permissionRequired: "Additional sandbox permission required.",
    nonText: "Non-text MCP output",
    noOutput: "No output.",
    preview: "Output preview",
    allowNetwork: "Allow once and continue",
    rejectNetwork: "Reject this network request",
    unverified: "A source could not be verified",
    certificate: "Certificate verification failed. You can paste the source text to continue.",
    ran: "Script finished",
    earlier: "Earlier attempts",
  },
  zh: {
    scriptApproval: "脚本审批",
    sandboxApproval: "沙箱例外",
    mcpApproval: "MCP 工具审批",
    scriptResult: "脚本结果",
    mcpResult: "MCP 工具结果",
    completed: "成功",
    failed: "失败",
    exit: "退出码",
    signal: "信号",
    stdout: "标准输出",
    stderr: "标准错误",
    permissionRequired: "需要额外的沙箱权限。",
    nonText: "非文本 MCP 输出",
    noOutput: "无输出。",
    preview: "输出预览",
    allowNetwork: "允许一次并继续",
    rejectNetwork: "拒绝这次联网",
    unverified: "有来源尚未核实",
    certificate: "来源网站的证书验证失败。可以粘贴原文继续整理。",
    ran: "脚本已运行结束",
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

export function ToolApproval({ kind, task, question, agent }: {
  kind: ApprovalKind;
  task: AgentTask;
  question: AgentQuestion;
  agent: Agent;
}) {
  const t = useT();
  const text = copy[useLocale()];
  const titleId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const network = kind === "sandboxApproval" && question.details?.some(detail => detail.label === "Outbound network");
  const selected = question.options.find(option => option.id === picked);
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
    <form className="dx-agent-question dx-tool-approval" data-form="task-input" data-id={task.id}
      data-approval={kind} aria-labelledby={titleId} aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (selected) void submit(selected.id);
      }}>
      <div className="dx-tool-node-heading">
        <Icon name="LockKeyhole" size={16} />
        <strong id={titleId}>{text[kind]}</strong>
      </div>
      <p>{question.text}</p>
      {question.details?.length ? (
        <dl className="dx-definition dx-agent-question-details" data-question-details>
          {question.details.map(({ label, value }, index) => (
            <div key={index}>
              <dt>{label}</dt>
              <dd>{label === "Script source" ? <details><summary>{label}</summary><pre className="dx-tool-node-output">{value}</pre></details> :
                <pre className="dx-tool-node-output">{value}</pre>}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="dx-agent-answer-options" role="group" aria-label={t("dx.run.suggestedAnswers")}>
        {question.options.map(option => (
          <button key={option.id} type="button" data-act="agent-answer" aria-pressed={network ? undefined : picked === option.id}
            disabled={!current || pending} title={option.description}
            onClick={() => network ? void submit(option.id) : setPicked(option.id)}>
            {network ? (option.id === "reject" ? text.rejectNetwork : text.allowNetwork) : option.label}
          </button>
        ))}
      </div>
      {!network && <div className="dx-actions">
        <button type="submit" className="dx-btn dx-primary" disabled={!current || pending || !selected}>
          {t("dx.run.continue")}
        </button>
        <button type="button" className="dx-btn" data-act="task-stop" data-id={task.id}
          disabled={!current || pending} onClick={() => void agent.stop(task.id)}>
          {t("dx.run.stop")}
        </button>
      </div>}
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
          <Icon name={result.failed || certificateIssue ? "CircleHelp" : "CircleCheck"} size={16} />
          <span>{certificateIssue ? [result.purpose, certificateIssue.host, text.certificate].filter(Boolean).join(" · ") :
            result.purpose ?? [title, result.name].filter(Boolean).join(" · ")}</span>
        </span>
        <small>{certificateIssue ? text.unverified : result.failed ? text.failed : script ? text.ran : text.completed}</small>
        <Icon name="ChevronRight" size={12} />
      </summary>
      <div className="dx-agent-tool-detail">
        {script ? (
          <>
            {script.code !== undefined ? <p>{text.exit}: {script.code}</p> : null}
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
