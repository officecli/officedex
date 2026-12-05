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
              <dd><pre className="dx-tool-node-output">{value}</pre></dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="dx-agent-answer-options" role="group" aria-label={t("dx.run.suggestedAnswers")}>
        {question.options.map(option => (
          <button key={option.id} type="button" data-act="agent-answer" aria-pressed={picked === option.id}
            disabled={!current || pending} title={option.description}
            onClick={() => setPicked(option.id)}>
            {option.label}
          </button>
        ))}
      </div>
      <div className="dx-actions">
        <button type="submit" className="dx-btn dx-primary" disabled={!current || pending || !selected}>
          {t("dx.run.continue")}
        </button>
        <button type="button" className="dx-btn" data-act="task-stop" data-id={task.id}
          disabled={!current || pending} onClick={() => void agent.stop(task.id)}>
          {t("dx.run.stop")}
        </button>
      </div>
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

export function ToolResultCard({ result }: { result: NonNullable<AgentTask["toolResults"]>[number] }) {
  const text = copy[useLocale()];
  const raw = result.text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
  const truncated = result.truncated || raw.length < result.text.length;
  const parsed = truncated ? null : parseOutput(raw);
  const script = result.kind === "script" ? scriptOutput(parsed) : undefined;
  const output = result.kind === "mcp" ? mcpOutput(parsed, text.nonText) ?? raw : raw;
  const title = result.kind === "mcp" ? text.mcpResult : text.scriptResult;

  return (
    <details className="dx-agent-tool dx-tool-result" data-tool-result={result.kind}>
      <summary>
        <span className="dx-tool-node-heading">
          <Icon name={result.failed ? "CircleHelp" : "CircleCheck"} size={16} />
          <span>{title}{result.name ? ` · ${result.name}` : ""}</span>
        </span>
        <small>{result.failed ? text.failed : text.completed}</small>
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
      </div>
    </details>
  );
}
