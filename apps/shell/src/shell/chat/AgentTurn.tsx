import { useT } from "@officedex/ui-shared/i18n";
import { useEffect, useState } from "react";
import type { Agent } from "../agent/AgentContext";
import type { AgentMessage } from "../../shared/uiPort";
import { Icon } from "../kit/Icon";
import { useShell } from "../state/ShellContext";
import { AgentRun } from "./AgentRun";
import type { Turn } from "./buildTurns";
import { MarkdownText } from "./MarkdownText";

function AgentText({ messages }: { messages: readonly AgentMessage[] }) {
  return messages.map(message => <div key={message.id} className="dx-message"><MarkdownText text={message.text} /></div>);
}

export function CopyTurnText({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const label = t(copied ? "dx.message.copied" : "dx.message.copy");
  return <button type="button" className="dx-message-action" data-act="copy-message" aria-label={label} title={label}
    onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false))}>
    <Icon name={copied ? "Check" : "Copy"} size={14} />
  </button>;
}

export function AgentTurn({ turn, agent, highlighted, onPasteSource }: {
  turn: Turn;
  agent: Agent;
  highlighted?: boolean;
  onPasteSource?: () => void;
}) {
  const t = useT();
  const { state, activeFile } = useShell();
  const { user, attempts, preamble, reply, isLatest } = turn;
  const folderId = state.chat?.folderId ?? activeFile?.folderId;
  const copyText = (reply.length ? reply : preamble).map(message => message.text).join("\n\n");

  return (
    <section className="dx-turn" data-turn-id={turn.id} data-latest={isLatest ? "" : undefined}>
      {user ? <div className={highlighted ? "dx-message dx-user dx-timeline-target" : "dx-message dx-user"}>
        {user.reference?.text ? <blockquote>{user.reference.text}</blockquote> : null}
        {user.text}
        {user.reference ? <p className="dx-metadata">{user.reference.label}</p> : null}
      </div> : null}
      {preamble.length || reply.length || attempts.length ? <div className="dx-turn-agent">
        <AgentText messages={preamble} />
        {attempts.map((task, index) => {
          const priorAttempt = index < attempts.length - 1;
          return <AgentRun key={task.id} {...{ task, agent, isLatest, priorAttempt, onPasteSource }}
            approvalReplies={turn.approvalReplies}
            attemptNumber={task.attempt && task.attempt > 1 ? task.attempt : index + 1}
            earlierAttempts={priorAttempt ? undefined : attempts.slice(0, index)}
            copyText={copyText}
            reply={priorAttempt ? undefined : <AgentText messages={reply} />}
          />;
        })}
        {attempts.length === 0 ? <>
          <AgentText messages={reply} />
          {copyText ? <div className="dx-turn-actions" role="group" aria-label={t("dx.message.actionsAria")}>
            <CopyTurnText text={copyText} />
            {user?.text && folderId ? <button type="button" className="dx-message-action" data-act="regenerate-message"
              disabled={agent.busy || Boolean(agent.task?.question)} aria-label={t("dx.message.regenerate")}
              title={t("dx.message.regenerate")} onClick={() => void agent.send({
                text: user.text, folderId, activeFileId: state.activeFileId, mentions: [], attachments: [],
                ...(user.reference ? { reference: user.reference } : {}),
              })}><Icon name="RotateCcw" size={14} /></button> : null}
          </div> : null}
        </> : null}
      </div> : null}
    </section>
  );
}
