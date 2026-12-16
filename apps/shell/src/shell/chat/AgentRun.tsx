import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { AgentQuestionItem, AgentQuestionOption } from "../../shared/uiPort";
import type { Agent } from "../agent/AgentContext";
import { wasConfirmedByUser } from "../agent/confirmedSuggestions";
import { formatDateTime, formatElapsed } from "../kit/format";
import { FileIcon, Icon, extensionOf, type IconName } from "../kit/Icon";
import { closeModal, openModal, openPopover } from "../kit/layers";
import { useLibraryActions } from "../nav/useLibraryActions";
import { usePort } from "../port/PortContext";
import { openReplaceFile } from "./ReplaceFileDialog";
import { DocumentReviewCard } from "./DocumentReviewCard";
import { WordDraftReview } from "./WordDraftReview";
import { OUTLINE_GATE_KIND, type AgentMessage, type AgentOutlinePage, type AgentStep, type AgentTask, type AgentSuggestion, type FileMeta } from "../../shared/uiPort";
import { useComposerSettings } from "../composer/useComposerSettings";
import { useShell } from "../state/ShellContext";
import { RUN_DATA_STATUS, RUN_TITLE_KEY, isRunning, runStateOf, type RunState } from "./runState";
import { useReconnect } from "../pages/OfflineBanner";
import { useOnline } from "../state/useOnline";
import { humanizeRunError } from "./humanizeRunError";
import { isModelRequestStep } from "./buildTurns";
import {
  sourceIssueOf,
  toolResultCopy,
  ToolResultDetail,
  unverifiedSource,
  WebLookupAttempts,
  type ToolResult,
} from "./ToolConversationNodes";
import { approvalNodeKind } from "./describeApproval";
import { ApprovalRecord } from "./ApprovalRecord";

type Translate = ReturnType<typeof useT>;

/**
 * Which disclosure the user opened or closed, by task. Module state, so a task
 * update — which re-renders the whole conversation — keeps the user's choice
 * instead of snapping Progress open again (AGENT-STATE-STANDARD §05).
 */
const progressChoice = new Map<string, boolean>();
const stepChoice = new Map<string, boolean>();
const mcpServerNameCache = new WeakMap<object, Map<string, string>>();

function fallbackMcpServerName(serverId?: string): string {
  if (!serverId) return "";
  if (serverId === "builtin-obsidian") return "Obsidian";
  const cleaned = serverId.replace(/^(?:builtin|mcp)[-_]/i, "");
  // Avoid turning opaque UUIDs or long random hex IDs into fake server titles.
  if (!cleaned || /^[0-9a-f-]{16,}$/i.test(cleaned)) return "";
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function formatMcpToolAction(
  meta: { serverId?: string; toolName?: string } | undefined,
  serverNames?: ReadonlyMap<string, string>,
): string | undefined {
  const rawTool = meta?.toolName?.trim();
  if (!rawTool) return undefined;
  const serverName = (meta?.serverId ? serverNames?.get(meta.serverId) : undefined) || fallbackMcpServerName(meta?.serverId);
  if (!serverName) return rawTool;
  const normalizedServer = serverName.toLowerCase().replace(/[^a-z0-9]/g, "");
  let shortTool = rawTool;
  const prefixMatch = /^([a-z0-9]+)[-_](.+)$/i.exec(rawTool);
  if (prefixMatch) {
    const prefix = prefixMatch[1]!.toLowerCase();
    if (prefix === normalizedServer) {
      shortTool = prefixMatch[2]!;
    }
  }
  return `${serverName} · ${shortTool}`;
}

function taskHasMcpServerIds(task: AgentTask): string[] {
  const ids = new Set<string>();
  for (const step of task.steps) {
    for (const call of step.calls ?? []) {
      if (call.serverId) ids.add(call.serverId);
    }
  }
  for (const result of task.toolResults ?? []) {
    if (result.serverId) ids.add(result.serverId);
  }
  return [...ids];
}

function useMcpServerNames(task: AgentTask): ReadonlyMap<string, string> {
  const port = usePort();
  const serverIds = taskHasMcpServerIds(task);
  const key = serverIds.join(",");
  const cached = port.mcp ? mcpServerNameCache.get(port.mcp) : undefined;
  const [names, setNames] = useState<Map<string, string>>(() => cached ?? new Map());

  useEffect(() => {
    if (!port.mcp || !serverIds.length) return;
    const existing = mcpServerNameCache.get(port.mcp);
    if (existing && serverIds.every(id => existing.has(id))) {
      setNames(existing);
      return;
    }
    let active = true;
    port.mcp.snapshot(false).then(({ servers }) => {
      if (!active || !port.mcp) return;
      const next = new Map<string, string>();
      for (const server of servers) {
        next.set(server.config.id, server.config.name);
      }
      mcpServerNameCache.set(port.mcp, next);
      setNames(next);
    }, () => undefined);
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [port.mcp, key]);

  return names;
}

const STATUS_ICON: Record<RunState, IconName | "spinner"> = {
  queued: "Clock3",
  planning: "spinner",
  reading: "spinner",
  working: "spinner",
  checking: "spinner",
  input: "Clock3",
  review: "Clock3",
  complete: "CircleCheck",
  stopped: "Pause",
  rejected: "CircleCheck",
  failed: "CircleHelp",
  partial: "CircleHelp",
  offline: "CircleHelp",
};

function summaryOf(state: RunState, task: AgentTask, artifact: FileMeta | null, t: Translate): string {
  if (isRunning(state) && task.updatedRequirement) {
    const text = Array.from(task.updatedRequirement);
    return t("dx.run.summary.revised", { text: text.length > 160 ? `${text.slice(0, 160).join("")}…` : task.updatedRequirement });
  }
  if (isRunning(state) && task.wordDraft?.paragraphs.length) {
    return t("dx.run.summary.drafting", { title: task.wordDraft.title, count: task.wordDraft.paragraphs.length });
  }
  if (task.noChanges) return t("shell.edit.noChangesMade");
  switch (state) {
    case "queued":
      return t("dx.run.summary.queued");
    case "input":
      return task.question && approvalNodeKind(task.question) ? "" : t("dx.run.summary.input");
    case "review":
      if (artifact || task.artifact) {
        const pending = new Set([task.suggestion, ...(task.batch ?? []).map(item => item.suggestion)]
          .flatMap(suggestion => suggestion && !suggestion.applied ? [suggestion.id] : []));
        if (pending.size) return t("dx.run.summary.draftDecisions", { count: pending.size });
      }
      return t("dx.run.summary.review");
    case "complete":
      if (task.suggestion?.applied) {
        const approved = task.suggestion.confirmed === true || wasConfirmedByUser(task.suggestion.id);
        return t(approved ? "dx.run.summary.applied" : "dx.run.summary.appliedDirect");
      }
      if (artifact || task.artifact) return t("dx.run.summary.fileReady");
      return t("dx.run.summary.finished");
    case "rejected":
      // A decision the user made, said as one; never a leftover error line.
      return t("dx.run.summary.rejected");
    case "failed":
    case "partial":
    case "offline":
    case "stopped":
      return (
        t(
          state === "stopped"
            ? "dx.run.summary.stopped"
            : state === "offline"
              ? "dx.run.summary.offline"
              : state === "partial"
                ? "dx.run.summary.partial"
                : "dx.run.summary.attention",
        )
      );
    case "planning":
    case "reading":
    case "working":
    case "checking":
      return "";
  }
}

const isOutlineGate = (task: AgentTask): boolean => {
  if (task.documentType !== "pptx" || (task.outline?.length ?? 0) === 0 || !task.question) return false;
  if (task.question.kind === OUTLINE_GATE_KIND) return true;
  return task.question.allowFreeform === false && task.question.options.length === 1;
};

/**
 * One attempt inside the turn. Only the current attempt has recovery controls.
 */
export function AgentRun({ task, agent, isLatest = true, priorAttempt = false, attemptNumber, earlierAttempts,
  reply, copyText, onPasteSource, approvalReplies }: {
  task: AgentTask;
  agent: Agent;
  isLatest?: boolean;
  priorAttempt?: boolean;
  attemptNumber?: number;
  earlierAttempts?: readonly AgentTask[];
  reply?: ReactNode;
  approvalReplies?: ReadonlyMap<string, AgentMessage>;
  copyText?: string;
  onPasteSource?: () => void;
}) {
  const t = useT();
  const { files, dispatch } = useShell();
  const library = useLibraryActions();
  const port = usePort();
  const settings = useComposerSettings();
  const reportedState = runStateOf(task);
  const draftGate = task.question?.options.some(option => option.id === "draft-reviewed");
  const decisions = task.wordDraft?.paragraphs.filter(p => p.proposal !== undefined) ?? [];
  // A steering message can be the newest transcript item while the draft
  // still belongs to the original run.
  const reviewOpen = !priorAttempt && task.id === agent.task?.id &&
    task.finishedAt === undefined && !task.artifact && Boolean(task.wordDraft?.paragraphs.length);
  const running = isRunning(reportedState);
  const [, tick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [retryPending, setRetryPending] = useState(false);
  const retryInFlight = useRef(false);
  const statusRowRef = useRef<HTMLDivElement>(null);
  const draftReviewRef = useRef<HTMLDetailsElement>(null);
  const hadActivityRef = useRef(false);
  const activityFocusRef = useRef(false);

  // The clock moves once a second while the run does, and not otherwise.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const artifact = useMemo(() => files.find((file) => file.artifactTaskId === task.id) ?? null, [files, task.id]);
  const reviewTarget = useMemo(
    () => (task.suggestion ? (files.find((file) => file.id === task.suggestion!.targetFileId) ?? null) : null),
    [files, task.suggestion],
  );

  const online = useOnline();
  const onReconnect = useReconnect();

  const hasResult = Boolean(artifact || task.artifact || task.suggestion || task.noChanges || task.batch);
  const source = task.status === "done" && !hasResult && reportedState !== "stopped" && reportedState !== "offline"
    ? sourceIssueOf(task)
    : undefined;
  const state = reportedState === "complete" && source
    ? source.kind === "declined" ? "rejected" : "partial"
    : reportedState;
  const approvalKind = task.question ? approvalNodeKind(task.question) : undefined;
  const outlineGate = Boolean(task.question && !approvalKind && isOutlineGate(task));
  const activity = state ? analyzeActivity(task, outlineGate, t) : null;
  const hasActivity = Boolean(activity?.hasActivity);

  useLayoutEffect(() => {
    if (hadActivityRef.current && !hasActivity && activityFocusRef.current && statusRowRef.current) {
      statusRowRef.current.focus();
      activityFocusRef.current = false;
    }
    hadActivityRef.current = hasActivity;
  }, [hasActivity]);

  const serverNames = useMcpServerNames(task);
  if (!state || !activity) return null;

  const icon = STATUS_ICON[state];
  const activeGoal = running ? currentGoal(task, t, serverNames) : "";
  const statusLabel = t(source && state === "partial" ? "dx.run.sourcesNeeded" :
    task.noChanges ? "shell.edit.noChangesMade" :
    state === "input" && approvalKind ? "dx.run.approval" : RUN_TITLE_KEY[state]);
  const elapsed =
    task.startedAt !== undefined ? formatElapsed((task.finishedAt ?? Date.now()) - task.startedAt) : "";

  const retry = async (recover: boolean) => {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetryPending(true);
    try {
      if (source && agent.task?.id === task.id) await agent.retrySource(task.id);
      else if (task.status === "paused") await agent.resume();
      else if (task.batch) await agent.retryBatch(task.id);
      else if (recover && task.recovery) await agent.resumeFailed(task.id);
      else await agent.retry(task.id);
    } finally {
      retryInFlight.current = false;
      setRetryPending(false);
    }
  };

  const reviewSuggestion = (suggestion: AgentSuggestion, target = reviewTarget) => {
    openModal({
      title: t("dx.review.title"),
      className: "wide",
      render: () => (
        <>
          <p>{task.title}</p>
          <section className="dx-plan-card dx-review-card">
            <div className="dx-row">
              {target ? <FileIcon ext={extensionOf(target)} /> : null}
              <strong>{target?.name ?? t("shell.task.theFile")}</strong>
              <span className="dx-pill dx-end">{t(suggestion.applied ? "dx.review.applied" : "dx.status.review")}</span>
            </div>
            <p className="dx-helper">{suggestion.summary}</p>
            <SuggestionDiff id={suggestion.id} agent={agent} />
            <div className="dx-actions">
              {suggestion.applied ? (
                <button
                  type="button"
                  className="dx-btn"
                  data-act="undo-change"
                  disabled={!suggestion.undoable}
                  onClick={() => {
                    closeModal();
                    void agent.undoSuggestion(suggestion.id);
                  }}
                >
                  {t("dx.run.undo")}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="dx-btn"
                    data-act="reject-change"
                    onClick={() => { closeModal(); void agent.rejectSuggestion(suggestion.id); }}
                  >
                    {t("dx.review.reject")}
                  </button>
                  <button
                    type="button"
                    className="dx-btn dx-primary"
                    data-act="apply-change"
                    onClick={() => {
                      closeModal();
                      void agent.applySuggestion(suggestion.id);
                    }}
                  >
                    {t("dx.review.apply")}
                  </button>
                </>
              )}
            </div>
          </section>
          <div className="dx-form-actions">
            <button type="button" className="dx-btn" data-act="modal-close" onClick={closeModal}>
              {t("dx.action.close")}
            </button>
          </div>
        </>
      ),
    });
  };

  const details = (event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget;
    const taskId = task.logicalTaskId ?? task.id;
    const modelLabel =
      task.modelName ??
      (task.modelId ? settings.models.find((model) => model.id === task.modelId)?.name ??
        (/^[a-f0-9]{64}$/.test(task.modelId) ? t("dx.provider.unavailable") : task.modelId) : null) ??
      settings.models.find((model) => model.id === settings.value.selectedModelId)?.name ??
      t("settings.about.productName");
    const relatedNames = [
      ...new Set(
        [
          task.targetFileName,
          artifact?.name,
          reviewTarget?.name,
          ...(task.batch?.map((item) => item.name) ?? []),
        ].filter((name): name is string => Boolean(name)),
      ),
    ];
    const showModelLink = task.failureKind === "model" ||
      (state === "failed" && /^(?:Error: )?OfficeCLI needs a configured generation provider\./.test(task.errorDetail ?? task.error ?? ""));

    openPopover({
      anchor,
      label: t("dx.run.detailsTitle"),
      title: t("dx.run.detailsTitle"),
      side: "above",
      className: "task-details-popover",
      render: (close) => (
        <TaskDetailsPopover
          statusLabel={statusLabel}
          statusKey={RUN_DATA_STATUS[state]}
          started={task.startedAt ? formatDateTime(task.startedAt) : ""}
          modelLabel={modelLabel}
          taskId={taskId}
          attempts={task.attempt ?? 1}
          fileNames={relatedNames}
          files={files}
          onOpenFile={(fileId) => {
            close();
            void library.openFile(fileId);
          }}
          errorSummary={task.error || task.errorDetail ? humanizeRunError(task, t, source?.host) : undefined}
          errorDetail={task.errorDetail ?? task.error}
          batchErrors={task.batch?.filter((item) => item.errorDetail) ?? []}
          showModelLink={showModelLink}
          onOpenModels={() => {
            close();
            dispatch({ type: "go", page: "settings", section: "models" });
          }}
        />
      ),
    });
  };

  const recoveryBlocked = retryPending || agent.busy || Boolean(agent.task?.question);
  const failed = state === "failed" || state === "partial" || state === "offline";
  const showError = !priorAttempt && (failed || Boolean(source));
  const replaceFile = failed && task.failureKind === "input";
  const canPaste = !priorAttempt && Boolean(source && onPasteSource && agent.task?.id === task.id);
  const reconnect = state === "offline" && !online;
  const models = task.failureKind === "model" ||
    (failed && /^(?:Error: )?OfficeCLI needs a configured generation provider\./.test(task.errorDetail ?? task.error ?? ""));
  const tryAgain = !priorAttempt && isLatest && failed && !replaceFile;
  const undo = task.suggestion?.applied && !task.suggestion.granularReview;
  const hasActions = !priorAttempt && (canPaste || replaceFile || tryAgain || reconnect || models || undo);
  const attempt = attemptNumber ?? task.attempt ?? 1;

  const awaitingFirstToken = running && !hasActivity;
  const liveLabel = running ? activeGoal || summaryOf(state, task, artifact, t) || statusLabel : "";
  const statusContent = (
    <span className="dx-agent-run-status">
      {icon === "spinner" ? <span className="dx-spinner" /> : <Icon name={icon} />}
      <span
        className={running ? "dx-agent-status-label dx-agent-status-live" : "dx-agent-status-label"}
        data-awaiting-token={awaitingFirstToken ? "true" : undefined}
        role="status"
      >
        {liveLabel ||
          (state === "complete" && !task.noChanges && elapsed ? t("dx.turn.workedFor", { elapsed }) : statusLabel)}
      </span>
      {elapsed && (state !== "complete" || task.noChanges) ? <span className="dx-agent-elapsed" data-elapsed={task.id}
        aria-hidden={running || undefined}>· {elapsed}</span> : null}
    </span>
  );

  return (
    <article
      className="dx-task-card dx-agent-run"
      data-task={task.id}
      data-status={RUN_DATA_STATUS[state]}
      aria-label={`${statusLabel}: ${task.title}`}
    >
      {attempt > 1 ? <div className="dx-agent-attempt">{t("dx.run.attempt", { count: attempt })}</div> : null}
      {activity.hasActivity ? (
        <ActivityDisclosure
          task={task}
          running={running}
          state={state}
          statusContent={statusContent}
          liveLabel={liveLabel}
          activity={activity}
          outlineGate={outlineGate}
          onFocusPresence={(present) => { activityFocusRef.current = present; }}
        />
      ) : (
        <div ref={statusRowRef} tabIndex={-1} className="dx-agent-process-summary">
          {statusContent}
        </div>
      )}

      {showError ? <p className="dx-agent-summary dx-agent-error-summary">
        {source?.kind === "declined" ? t("dx.run.summary.networkDeclined")
          : source?.kind === "empty" ? t("dx.run.summary.sourceEmpty")
          : humanizeRunError(task, t, source?.host)}
      </p> : null}
      {task.resolvedApprovals?.map(record => {
        const message = record.replyMessageId ? approvalReplies?.get(record.replyMessageId) : undefined;
        return <Fragment key={record.gateId}>
          <ApprovalRecord record={record} />
          {message ? <div className="dx-message dx-user">{message.text}</div> : null}
        </Fragment>;
      })}
      {reply}
      {!priorAttempt && earlierAttempts?.map(previous => {
        const previousFile = files.find(file => file.artifactTaskId === previous.id);
        if ((!previousFile && !previous.artifact) || (previousFile && previousFile.id === artifact?.id) ||
            (previous.artifact && previous.artifact.path === task.artifact?.path)) return null;
        return <Artifacts key={previous.id} {...{ agent, running: false, state, files, library, reviewSuggestion }}
          task={{ ...previous, suggestion: null }} artifact={previousFile ?? null} reviewTarget={null} />;
      })}
      {!priorAttempt ? <RunNodes {...{ task, agent, running, state, artifact, reviewTarget, files, library, reviewSuggestion }} blocking={false} /> : null}

      {hasActions ? (
      <div className="dx-actions dx-agent-run-actions">
        {canPaste ? (
          <button type="button" className="dx-btn" data-act="task-paste-source" onClick={onPasteSource}>
            {t("dx.run.pasteSource")}
          </button>
        ) : null}
        {replaceFile ? (
          // The same unreadable file would fail again; the way on is a different one.
          <button
            type="button"
            className="dx-btn"
            data-act="task-replace-file"
            data-id={task.id}
            onClick={() =>
              openReplaceFile({
                task,
                // The words of this request: the user turn the run answers.
                request: [...task.messages].reverse().find((message) => message.role === "user")?.text ?? "",
                files,
                pickFromDisk: port.pickAttachmentPaths,
                onRetry: (replacement) => void agent.retryWithFile(task.id, replacement),
              })
            }
          >
            {t("dx.run.replaceFile")}
          </button>
        ) : tryAgain ? (
          <button
            type="button"
            className="dx-btn"
            disabled={recoveryBlocked || reconnect}
            data-act="task-try-again"
            data-id={task.id}
            onClick={() => void retry(true)}
          >
            {t("dx.turn.tryAgain")}
          </button>
        ) : null}
        {reconnect ? (
          <button type="button" className="dx-btn" data-act="reconnect" onClick={onReconnect}>
            {t("dx.offline.reconnect")}
          </button>
        ) : null}
        {models ? (
          <button
            type="button"
            className="dx-btn"
            data-act="settings"
            data-id="models"
            onClick={() => dispatch({ type: "go", page: "settings", section: "models" })}
          >
            {t("dx.run.models")}
          </button>
        ) : null}
        {undo ? (
          <button
            type="button"
            className="dx-btn"
            data-act="undo-task"
            data-id={task.id}
            disabled={!task.suggestion?.undoable}
            onClick={() => void agent.undoSuggestion(task.suggestion!.id)}
          >
            {t("dx.run.undo")}
          </button>
        ) : null}
      </div>
      ) : null}
      {!priorAttempt && !running ? (
        <div className="dx-turn-actions" role="group" aria-label={t("dx.message.actionsAria")}>
          {copyText ? <button type="button" className="dx-message-action" data-act="copy-message"
            aria-label={t(copied ? "dx.message.copied" : "dx.message.copy")}
            title={t(copied ? "dx.message.copied" : "dx.message.copy")}
            onClick={() => void navigator.clipboard?.writeText(copyText).then(() => setCopied(true), () => setCopied(false))}>
            <Icon name={copied ? "Check" : "Copy"} size={14} />
          </button> : null}
          {!task.question && !replaceFile ? <button type="button" className="dx-message-action" data-act="regenerate-message"
            data-id={task.id} disabled={recoveryBlocked || reconnect}
            aria-label={t("dx.message.regenerate")} title={t("dx.message.regenerate")}
            onClick={() => void retry(false)}><Icon name="RotateCcw" size={14} /></button> : null}
          <button type="button" className="dx-message-action" data-act="task-details" data-id={task.id}
            aria-label={t("dx.run.details")} title={t("dx.run.details")} aria-haspopup="dialog" onClick={details}>
            <Icon name="Info" size={14} />
          </button>
        </div>
      ) : null}
      {reviewOpen && draftGate && decisions.length ? <button type="button" className="dx-btn dx-agent-summary"
        data-act="review-word-draft-pending"
        onClick={() => {
          const panel = draftReviewRef.current;
          if (!panel) return;
          panel.open = true;
          requestAnimationFrame(() => {
            const anchor = panel.querySelector<HTMLElement>(`[data-draft-paragraph="${CSS.escape(decisions[0].id)}"]`);
            anchor?.focus();
            anchor?.scrollIntoView({ block: "center" });
          });
        }}>{t("dx.run.summary.draftDecisions", { count: decisions.length })}</button> : null}
      {reviewOpen ? (
        <WordDraftReview task={task} panelRef={draftReviewRef} />
      ) : null}
      {!priorAttempt ? <RunNodes {...{ task, agent, running, state, artifact, reviewTarget, files, library, reviewSuggestion }} blocking /> : null}
    </article>
  );
}

type RunNodeContext = {
  task: AgentTask;
  agent: Agent;
  running: boolean;
  state: RunState;
  artifact: FileMeta | null;
  reviewTarget: FileMeta | null;
  files: readonly FileMeta[];
  library: ReturnType<typeof useLibraryActions>;
  reviewSuggestion: (suggestion: AgentSuggestion, target?: FileMeta | null) => void;
};

const ConversationNodeRegistry = {
  question: Question,
  outline: ({ task, agent }: RunNodeContext) => <OutlineGate question={task.question!} pages={task.outline ?? []}
    onApprove={(optionId, outline) => void agent.answer({ optionId, outline })} />,
  recovery: Recovery,
  queued: Queued,
  batch: Batch,
  artifacts: Artifacts,
};

function RunNodes(props: RunNodeContext & { blocking: boolean }) {
  const { task, artifact } = props;
  const { question } = task;
  const approval = question && approvalNodeKind(question);
  const outlineGate = question && !approval && isOutlineGate(task);
  const nodes: Array<{ kind: keyof typeof ConversationNodeRegistry; id?: string }> = [];
  if (props.blocking) {
    if (question && !approval && !question.options.some(option => option.id === "draft-reviewed")) nodes.push({ kind: outlineGate ? "outline" : "question", id: question.id });
  } else {
    if (task.recovery) nodes.push({ kind: "recovery" });
    if (task.queued?.length) nodes.push({ kind: "queued" });
    if (task.batch) nodes.push({ kind: "batch" });
    if (artifact || task.artifact || task.suggestion) nodes.push({ kind: "artifacts" });
  }
  return (
    <>
      {nodes.map(({ kind, id }) => {
        const Node = ConversationNodeRegistry[kind];
        return <Node key={id ? `${kind}:${id}` : kind} {...props} />;
      })}
    </>
  );
}

function resolveToolLabel(
  t: ReturnType<typeof useT>,
  name: string,
  meta?: { serverId?: string; toolName?: string },
  serverNames?: ReadonlyMap<string, string>,
): string {
  const mcpAction = formatMcpToolAction(meta, serverNames);
  if (mcpAction) return mcpAction;
  if (name.startsWith("mcp_")) return t("dx.run.tool.mcp", { name: name.slice(4) });
  const key = `dx.run.tool.${name}`;
  const translated = t(key);
  return translated === key ? name.replaceAll("_", " ") : translated;
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function isGenericModelStep(t: Translate, step: AgentStep): boolean {
  const translated = t(`shell.task.step.${step.id}`);
  if (translated !== `shell.task.step.${step.id}`) return false;
  return isModelRequestStep(step);
}

function resolveStepLabel(t: ReturnType<typeof useT>, step: AgentStep, serverNames?: ReadonlyMap<string, string>): string {
  const translated = t(`shell.task.step.${step.id}`);
  if (translated !== `shell.task.step.${step.id}`) return translated;
  if (step.calls?.length) {
    if (step.calls.length === 1) {
      const [call] = step.calls;
      const action = resolveToolLabel(t, call.name, call, serverNames);
      return call.target ? t("dx.run.stepActionWithTarget", { action, target: call.target }) : action;
    }
    const names = Array.from(new Set(step.calls.map(call => resolveToolLabel(t, call.name, call, serverNames)))).join(", ");
    return t("dx.run.stepMultiAction", { count: step.calls.length, names });
  }
  if (isModelRequestStep(step)) return t("dx.run.thinking");
  return step.label;
}

function reasoningTextOf(step: AgentStep): string {
  return typeof step.reasoning === "string" ? step.reasoning.trim() : "";
}

function currentGoal(task: AgentTask, t: Translate, serverNames?: ReadonlyMap<string, string>): string {
  const step = [...task.steps].reverse().find(step => step.state === "active");
  const lookup = step?.calls?.find(call => call.status === "running" &&
    ["web_search", "web_fetch", "script_run_with_network"].includes(call.name));
  if (lookup) return t("dx.run.goal.findSources");
  const plan = task.plan?.find(step => step.status === "in_progress")?.title.trim();
  if (plan) return plan;
  if (task.updatedRequirement || task.wordDraft?.paragraphs.length) return "";
  const activeCall = step?.calls?.find(call => call.status === "running");
  if (activeCall) {
    const action = resolveToolLabel(t, activeCall.name, activeCall, serverNames);
    return activeCall.target ? t("dx.run.stepActionWithTarget", { action, target: activeCall.target }) : action;
  }
  if (step && !isModelRequestStep(step)) {
    // Named stages own their labels in the timeline. Use the status header
    // for a distinct live detail, or the overall run state when there is none.
    const detail = step.detail?.trim();
    return detail && detail !== resolveStepLabel(t, step, serverNames) ? detail : "";
  }
  if (step?.detail?.trim()) return step.detail.trim();
  const page = task.outline?.find(page => page.state === "generating" || page.state === "repairing");
  if (page) return t(page.state === "repairing" ? "dx.run.goal.repairPage" : "dx.run.goal.writePage", { page: page.slide, title: page.title });
  if (step && reasoningTextOf(step)) return t("dx.run.thinking");
  return "";
}

type ActivitySummary = {
  hasActivity: boolean;
  metaLabel: string;
};

function analyzeActivity(task: AgentTask, outlineGate: boolean, t: Translate): ActivitySummary {
  const calls = task.steps.flatMap(step => step.calls ?? []).filter(call => call.status !== "skipped");
  const reasoningSteps = task.steps.filter(step => Boolean(reasoningTextOf(step)));
  const hasReasoning = reasoningSteps.length > 0;
  const namedSteps = task.steps.filter(step => !isGenericModelStep(t, step));
  const count = calls.length || task.toolResults?.length || namedSteps.length;
  const hasActivity = hasReasoning || count > 0 || Boolean(task.plan?.length || (!outlineGate && task.outline?.length) ||
    task.error || task.errorDetail || task.batch?.some(item => item.error || item.errorDetail));
  const metaLabel = count ? t(count === 1 ? "dx.run.actionCountOne" : "dx.run.actionCount", { count }) : "";
  return { hasActivity, metaLabel };
}

function ActivityDisclosure({
  task,
  running,
  state,
  statusContent,
  liveLabel,
  activity,
  outlineGate,
  onFocusPresence,
}: {
  task: AgentTask;
  running: boolean;
  state: RunState;
  statusContent: ReactNode;
  liveLabel: string;
  activity: ActivitySummary;
  outlineGate: boolean;
  onFocusPresence: (present: boolean) => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const summary = useRef<HTMLElement>(null);
  const focusedContent = useRef(false);
  const timelineRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  useLayoutEffect(() => {
    if (running) stickToBottomRef.current = true;
  }, [running, task.id]);
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (running && el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [running, task, liveLabel, outlineGate]);
  useLayoutEffect(() => {
    if (running) setExpanded(false);
    else if (focusedContent.current) summary.current?.focus();
  }, [running]);
  const allCalls = task.steps.flatMap(step => step.calls ?? []);

  if (running) return (
    <div className="dx-agent-process" data-agent-progress={task.id}>
      <div className="dx-agent-process-summary" tabIndex={-1} onFocus={() => onFocusPresence(true)}
        onBlur={() => onFocusPresence(false)}>{statusContent}</div>
      <div className="dx-agent-timeline" aria-busy="true" ref={timelineRef}
        onScroll={({ currentTarget: el }) => {
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
        }}>
        <ActivityTimeline task={task} running state={state} allCalls={allCalls} t={t} liveLabel={liveLabel} />
        {task.plan?.length ? <PlanChecklist task={task} running state={state} /> : null}
        {task.outline?.length && !outlineGate ? <Pages task={task} running /> : null}
      </div>
    </div>
  );

  return (
    <details
      className="dx-agent-process"
      data-agent-progress={task.id}
      open={expanded}
      onFocusCapture={() => onFocusPresence(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onFocusPresence(false);
        }
      }}
    >
      <summary
        ref={summary}
        className="dx-agent-process-summary"
        onClick={(event) => {
          event.preventDefault();
          setExpanded(value => !value);
        }}
      >
        {statusContent}
        {activity.metaLabel ? <small className="dx-agent-process-meta">· {activity.metaLabel}</small> : null}
        <Icon name="ChevronRight" size={14} />
      </summary>
      <div
        className="dx-agent-timeline"
        onFocus={() => { focusedContent.current = true; }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            focusedContent.current = false;
          }
        }}
      >
        <ActivityTimeline task={task} running={false} expanded={expanded} state={state} allCalls={allCalls} t={t} />
        {task.plan?.length ? <PlanChecklist task={task} running={false} state={state} /> : null}
        {task.outline?.length && !outlineGate ? <Pages task={task} running={false} /> : null}
        {expanded && (task.error || task.errorDetail) ? <RunError summary={humanizeRunError(task, t)} detail={task.errorDetail ?? task.error} /> : null}
        {expanded && task.batch?.filter(item => item.error || item.errorDetail).map(item =>
          <section key={item.fileId} className="dx-batch-error">
            <strong>{item.name}</strong><pre>{item.errorDetail ?? item.error}</pre>
          </section>
        )}
      </div>
    </details>
  );
}

function truncateCodeUnitsSafely(input: string, maxUnits: number): string {
  if (input.length <= maxUnits) return input;
  let end = maxUnits;
  if (end > 0) {
    const last = input.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) end -= 1;
  }
  return input.slice(0, end);
}

function normalizeThoughtText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    // OpenAI Responses reasoning summary parts often arrive back-to-back as `**Title 1****Title 2**`.
    .replace(/([^\s*])\*\*[ \t]*\*\*(?=[^\s*])/g, "$1**\n\n**")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripThoughtMarkdown(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
    .replace(/__([^_\n]+?)__/g, "$1")
    .replace(/\*([^*\n]+?)\*/g, "$1")
    .replace(/^\*\*([^*\n]+)$/, "$1")
    .replace(/^#{1,4}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .trim();
}

function thoughtPreviewText(normalized: string): string {
  const segments = normalized
    .split(/\n+/)
    .map(line => stripThoughtMarkdown(line))
    .filter(Boolean);
  const singleLine = segments.join(" · ").replace(/\s+/g, " ").trim();
  return singleLine.length > 140
    ? `${truncateCodeUnitsSafely(singleLine, 140).trimEnd()}…`
    : singleLine;
}

function renderThoughtCode(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const codePattern = /`([^`\n]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = codePattern.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(<code key={key++} className="dx-thought-code">{match[1]}</code>);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderThoughtInline(line: string, live: boolean): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenPattern = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|\*[^*\n]+?\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenPattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={key++} className="dx-thought-code">{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key++} className="dx-thought-strong">{renderThoughtCode(token.slice(2, -2))}</strong>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key++}>{renderThoughtCode(token.slice(1, -1))}</em>);
    }
    lastIndex = match.index + token.length;
  }

  const tail = line.slice(lastIndex);
  if (tail) {
    // Avoid flashing raw leading `**` while an OpenAI summary heading is mid-stream.
    const streamingHeading = live ? /^\*\*([^*\n]+)$/.exec(tail) : null;
    if (streamingHeading) {
      nodes.push(<strong key={key++} className="dx-thought-strong">{renderThoughtCode(streamingHeading[1])}</strong>);
    } else {
      nodes.push(tail);
    }
  }
  return nodes;
}

function ThoughtContent({ text, live }: { text: string; live: boolean }) {
  const blocks = text.split(/\n{2,}/).map(block => block.trim()).filter(Boolean);
  return (
    <div className="dx-agent-thought-body">
      {blocks.map((block, blockIndex) => {
        const lines = block.split("\n").map(line => line.trimEnd()).filter(line => line.trim().length > 0);
        if (!lines.length) return null;

        if (lines.length === 1) {
          const scopeMatch = /^\[([^\]\n]{1,80})\]$/.exec(lines[0].trim());
          if (scopeMatch) {
            return <div key={blockIndex} className="dx-thought-scope">{scopeMatch[1]}</div>;
          }
        }

        if (lines.every(line => /^[-*+]\s+/.test(line.trim()))) {
          return (
            <ul key={blockIndex} className="dx-thought-list">
              {lines.map((line, lineIndex) => (
                <li key={lineIndex}>{renderThoughtInline(line.trim().replace(/^[-*+]\s+/, ""), live && blockIndex === blocks.length - 1 && lineIndex === lines.length - 1)}</li>
              ))}
            </ul>
          );
        }

        return (
          <p key={blockIndex} className="dx-agent-thought-text">
            {lines.map((line, lineIndex) => {
              const trimmedLine = line.trim();
              const scopeMatch = /^\[([^\]\n]{1,80})\]$/.exec(trimmedLine);
              const isLastLine = live && blockIndex === blocks.length - 1 && lineIndex === lines.length - 1;
              return (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 ? <br /> : null}
                  {scopeMatch
                    ? <span className="dx-thought-scope">{scopeMatch[1]}</span>
                    : renderThoughtInline(trimmedLine.replace(/^#{1,4}\s+/, ""), isLastLine)}
                </Fragment>
              );
            })}
          </p>
        );
      })}
    </div>
  );
}

function ThoughtBlock({
  text,
  live,
  expanded,
  duration,
}: {
  text: string;
  live: boolean;
  expanded: boolean;
  duration?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [scrolledTop, setScrolledTop] = useState(false);

  const normalized = normalizeThoughtText(text);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (live && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
    setScrolledTop(el.scrollTop > 4);
  }, [live, normalized]);

  if (!normalized) return null;

  if (live) {
    return (
      <div
        className="dx-agent-thought dx-agent-thought-live"
        data-agent-thought="live"
        data-scrolled-top={scrolledTop ? "true" : undefined}
        ref={ref}
        onScroll={() => {
          const el = ref.current;
          if (!el) return;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          setScrolledTop(el.scrollTop > 4);
        }}
      >
        <ThoughtContent text={normalized} live />
      </div>
    );
  }

  const preview = thoughtPreviewText(normalized);
  return (
    <details
      className="dx-agent-tool dx-agent-thought-fold"
      data-agent-thought="folded"
      open={expanded}
    >
      <summary>
        <span className="dx-agent-thought-preview">{preview}</span>
        {duration ? <small className="dx-step-duration dx-step-duration-value">{duration}</small> : null}
        <Icon name="ChevronRight" size={12} />
      </summary>
      <div className="dx-agent-tool-detail">
        <ThoughtContent text={normalized} live={false} />
      </div>
    </details>
  );
}

function ActivityTimeline({
  task,
  running,
  expanded = false,
  state,
  allCalls,
  t,
  liveLabel = "",
}: {
  task: AgentTask;
  running: boolean;
  expanded?: boolean;
  state: RunState;
  allCalls: NonNullable<AgentStep["calls"]>;
  t: Translate;
  liveLabel?: string;
}) {
  const toolText = toolResultCopy(useLocale());
  const serverNames = useMcpServerNames(task);
  const lookupKey = `${task.id}:web-lookups`;
  const toolResultsByCallId = new Map<string, ToolResult>();
  for (const result of task.toolResults ?? []) {
    toolResultsByCallId.set(result.callId, result);
  }
  const matchedToolCallIds = new Set<string>();
  const stepEntries: ReactNode[] = [];
  const currentStep = [...task.steps].reverse().find(step => step.state === "active");
  const latestThought = expanded ? [...task.steps].reverse().find(step => reasoningTextOf(step)) : undefined;

  for (let index = 0; index < task.steps.length; index += 1) {
    const step = task.steps[index];
    if (running && step.state === "pending") continue;
    const active = step.state === "active";
    const isDone = step.state === "done";
    const halted = active && !running;
    const generic = isGenericModelStep(t, step);
    const nonWebCalls = (step.calls ?? []).filter(call => running
      ? call.status !== "skipped" : call.name !== "web_search" && call.name !== "web_fetch");

    const reasoning = reasoningTextOf(step);
    const pushThought = (opts: { nested?: boolean } = {}) => {
      if (!reasoning) return;
      const live = running && step === currentStep;
      const thoughtDuration = !opts.nested && isDone ? formatStepDuration(step.durationMs) : "";
      stepEntries.push(
        <li key={`${step.id}:thought`} className="dx-agent-step" data-step-state={live ? "running" : "completed"}>
          <ThoughtBlock
            text={reasoning}
            live={live}
            expanded={step === latestThought}
            duration={thoughtDuration}
          />
        </li>,
      );
    };

    if (generic) pushThought();

    if (nonWebCalls.length > 0) {
      if (!generic) pushThought({ nested: true });
      for (const call of nonWebCalls) {
        const toolResult = toolResultsByCallId.get(call.callId);
        if (toolResult) matchedToolCallIds.add(call.callId);
        const certificateIssue = toolResult ? unverifiedSource(toolResult) : undefined;
        const callState = certificateIssue
          ? "failed"
          : call.status === "done"
            ? "completed"
            : call.status === "failed"
              ? "failed"
              : call.status === "skipped"
                ? "skipped"
                : task.status !== "done" ? "running" : "stopped";
        const callStatusText = t(
          callState === "running"
            ? "dx.run.aria.inProgress"
            : callState === "completed"
              ? "dx.run.aria.complete"
              : callState === "failed"
                ? "dx.run.aria.attention"
                : callState === "skipped"
                  ? "dx.run.aria.skipped"
                  : "dx.run.aria.stopped",
        );
        const action = resolveToolLabel(t, call.name, call, serverNames);
        const title = call.target ? t("dx.run.stepActionWithTarget", { action, target: call.target }) : action;
        if (running && call.status === "running" && title === liveLabel) continue;
        const duration = formatStepDuration(call.durationMs);
        const issueLabel = certificateIssue ? toolText.unverified : callState === "failed" ? toolText.failed : "";
        const callKey = `${task.id}-${step.id}-${call.callId}`;
        const hasDetail = !running && Boolean(toolResult || call.summary);
        const stepMeta = issueLabel || duration ? (
          <small className="dx-step-duration">
            {issueLabel ? <span className="dx-step-status-issue">{issueLabel}</span> : null}
            {duration ? <span className="dx-step-duration-value">{issueLabel ? ` · ${duration}` : duration}</span> : null}
          </small>
        ) : null;

        stepEntries.push(
          <li key={callKey} className="dx-agent-step" data-step-state={callState}>
            <span className="dx-step-indicator" aria-hidden="true">
              {callState === "running"
                ? <span className="dx-spinner" />
                : <Icon name={callState === "completed" ? "Check" : callState === "failed" ? "CircleHelp" : callState === "skipped" ? "Minus" : "Clock3"} size={13} />}
            </span>
            {hasDetail ? (
              <details
                className="dx-agent-tool"
                data-agent-step={callKey}
                data-tool-result={toolResult?.kind}
                open={stepChoice.get(callKey)}
                onToggle={(event) => stepChoice.set(callKey, event.currentTarget.open)}
              >
                <summary>
                  <span><span className="dx-sr-only">{callStatusText}: </span>{title}</span>
                  {stepMeta}
                  <Icon name="ChevronRight" size={12} />
                </summary>
                <div className="dx-agent-tool-detail">
                  {toolResult ? <ToolResultDetail result={toolResult} /> : <p>{call.summary}</p>}
                </div>
              </details>
            ) : (
              <div className="dx-agent-step-row" data-agent-step={callKey}>
                <span><span className="dx-sr-only">{callStatusText}: </span>{title}</span>
                {stepMeta}
              </div>
            )}
          </li>,
        );
      }
      continue;
    }

    if (!generic) {
      const stepState = isDone ? "completed" : active ? (running ? "running" : state === "stopped" ? "stopped" : "failed") : "pending";
      const label = resolveStepLabel(t, step, serverNames);
      const detail = active && running ? step.detail?.trim() : undefined;
      const liveDetail = detail && detail !== label && detail !== liveLabel ? detail : "";
      const duration = formatStepDuration(step.durationMs);
      const key = `${task.id}-${step.id}`;
      stepEntries.push(
        <li key={key} className="dx-agent-step" data-step-state={stepState}>
          <span
            className="dx-step-indicator"
            aria-label={t(
              active && running ? "dx.run.aria.inProgress" : isDone ? "dx.run.aria.complete" : halted ? "dx.run.aria.attention" : "dx.run.aria.pending",
            )}
          >
            {active && running ? <span className="dx-spinner" /> : <Icon name={isDone ? "Check" : halted ? "CircleHelp" : "Clock3"} size={13} />}
          </span>
          <div className="dx-agent-step-row" data-agent-step={key}>
            <span>{label}</span>
            {duration ? <small className="dx-step-duration dx-step-duration-value">{duration}</small> : null}
            {liveDetail ? <small className="dx-step-detail">{liveDetail}</small> : null}
          </div>
        </li>,
      );
      pushThought({ nested: true });
      continue;
    }

    // Generic model step with no tool calls and no reasoning: only render a quiet active tail
    // if there are already earlier actions in the timeline so the user sees the agent resumed thinking.
    if (running && active && !step.calls?.length && !reasoning && index > 0 && liveLabel !== t("dx.run.thinking")) {
      stepEntries.push(
        <li key={`${task.id}-${step.id}`} className="dx-agent-step" data-step-state="running">
          <span className="dx-step-indicator" aria-label={t("dx.run.aria.inProgress")}>
            <span className="dx-spinner" />
          </span>
          <div className="dx-agent-step-row" data-agent-step={`${task.id}-${step.id}`}>
            <span>{t("dx.run.thinking")}</span>
          </div>
        </li>,
      );
    }
  }

  for (const result of running ? [] : task.toolResults ?? []) {
    if (matchedToolCallIds.has(result.callId)) continue;
    const certificateIssue = unverifiedSource(result);
    const resultState = result.failed || certificateIssue ? "failed" : "completed";
    const resultStatusText = t(resultState === "failed" ? "dx.run.aria.attention" : "dx.run.aria.complete");
    const issueLabel = certificateIssue ? toolText.unverified : result.failed ? toolText.failed : "";
    const mcpAction = result.kind === "mcp" ? formatMcpToolAction(result, serverNames) : undefined;
    const baseAction = mcpAction
      ? mcpAction
      : result.name
        ? (result.kind === "mcp" && !result.name.startsWith("mcp_")
          ? t("dx.run.tool.mcp", { name: result.name })
          : resolveToolLabel(t, result.name, result, serverNames))
        : (result.kind === "mcp" ? toolText.mcpResult : t("dx.run.tool.script_run"));
    const title = result.purpose
      ? t("dx.run.stepActionWithTarget", { action: baseAction, target: result.purpose })
      : baseAction;
    const resultKey = `${task.id}-tool-${result.callId}`;

    stepEntries.push(
      <li key={resultKey} className="dx-agent-step" data-step-state={resultState}>
        <span className="dx-step-indicator" aria-hidden="true">
          <Icon name={resultState === "failed" ? "CircleHelp" : "Check"} size={13} />
        </span>
        <details
          className="dx-agent-tool"
          data-agent-step={resultKey}
          data-tool-result={result.kind}
          open={stepChoice.get(resultKey)}
          onToggle={(event) => stepChoice.set(resultKey, event.currentTarget.open)}
        >
          <summary>
            <span><span className="dx-sr-only">{resultStatusText}: </span>{title}</span>
            {issueLabel ? <small className="dx-step-duration"><span className="dx-step-status-issue">{issueLabel}</span></small> : null}
            <Icon name="ChevronRight" size={12} />
          </summary>
          <div className="dx-agent-tool-detail">
            <ToolResultDetail result={result} />
          </div>
        </details>
      </li>,
    );
  }

  return (
    <>
      {!running ? (
        <WebLookupAttempts
          key={lookupKey}
          calls={allCalls}
          taskStatus={task.status}
          initialOpen={stepChoice.get(lookupKey) ?? false}
          onOpenChange={open => stepChoice.set(lookupKey, open)}
        />
      ) : null}
      {stepEntries.length > 0 ? <ol className="dx-agent-steps">{stepEntries}</ol> : null}
    </>
  );
}

function PlanChecklist({ task, running, state }: { task: AgentTask; running: boolean; state: RunState }) {
  const t = useT();
  const plan = task.plan ?? [];
  const key = `${task.id}:plan`;
  const [, setVersion] = useState(0);
  const done = plan.filter(step => step.status === "done").length;
  const waitingForUser = state === "input" || state === "review";
  const paused = task.status === "paused";
  const isOpen = progressChoice.has(key) ? progressChoice.get(key)! : (running || waitingForUser || paused);

  return (
    <details className="dx-agent-process dx-agent-plan" data-agent-plan={task.id} open={isOpen}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          const next = !isOpen;
          progressChoice.set(key, next);
          setVersion(value => value + 1);
        }}
      >
        <Icon name="ChevronRight" size={14} />
        <span>{t("dx.run.plan")}</span>
        <small>{t("dx.run.planCount", { done, total: plan.length })}</small>
      </summary>
      <ol className="dx-agent-plan-list">
        {plan.map((item, index) => {
          const itemState = item.status === "done"
            ? "completed"
            : item.status === "in_progress"
              ? (running ? "running" : paused ? "paused" : waitingForUser ? "waiting" : "stopped")
              : item.status === "failed"
                ? "failed"
                : item.status === "skipped"
                  ? "skipped"
                  : "pending";
          const statusText = t(
            itemState === "completed"
              ? "dx.run.aria.complete"
              : itemState === "running"
                ? "dx.run.aria.inProgress"
                : itemState === "paused"
                  ? "dx.run.aria.paused"
                  : itemState === "waiting"
                    ? "dx.run.input"
                    : itemState === "stopped"
                      ? "dx.run.aria.stopped"
                      : itemState === "failed"
                        ? "dx.run.aria.attention"
                        : itemState === "skipped"
                          ? "dx.run.aria.skipped"
                          : "dx.run.aria.pending",
          );
          return (
            <li key={`${index}:${item.title}`} className="dx-agent-plan-item" data-step-state={itemState}>
              <span className="dx-step-indicator" aria-hidden="true">
                {itemState === "running"
                  ? <span className="dx-spinner" />
                  : <Icon name={itemState === "completed" ? "Check" : itemState === "failed" ? "CircleHelp" : itemState === "skipped" ? "Minus" : "Clock3"} size={12} />}
              </span>
              <span className="dx-sr-only">{statusText}: </span>
              <span>{item.title}</span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function Recovery({ task }: RunNodeContext) {
  const t = useT();
  const { readyPages, totalPages } = task.recovery ?? {};
  return <p className="dx-metadata">{readyPages !== undefined && totalPages !== undefined
    ? t("shell.task.recoveryKept", { ready: readyPages, total: totalPages })
    : t("shell.task.recoveryKeptUnknown")}</p>;
}

function Queued({ task, agent, running }: RunNodeContext) {
  const t = useT();
  return (
    <ul className="dx-agent-queued" aria-label={t("dx.run.queued")}>
      {task.queued?.map((message, index) => (
        <li key={message.id} className="dx-metadata" data-status="queued">
          <strong>{t("dx.run.queued")}</strong> · {message.text}
          {!running && index === 0 ? <button type="button" className="dx-btn" onClick={() => void agent.sendQueued(task.id)}>{t("dx.run.sendQueued")}</button> : null}
          <button type="button" className="dx-btn" onClick={() => void agent.removeQueued(task.id, message.id)}>{t("dx.menu.remove")}</button>
        </li>
      ))}
    </ul>
  );
}

function Batch({ task, files, library, reviewSuggestion }: RunNodeContext) {
  const t = useT();
  return (
    <div className="dx-agent-results" aria-label={t("dx.run.batch")}>
      {task.batch?.map((item) => {
        const target = files.find(file => file.id === item.fileId);
        const suggestion = item.suggestion;
        const result = suggestion ? (suggestion.applied ? target : null) : files.find(file => file.artifactTaskId === item.taskId);
        return <div key={item.fileId} className="dx-agent-result dx-agent-batch-result">
          <span><strong>{item.name}</strong><small>{suggestion && !suggestion.applied ? t("dx.status.review") : t(`dx.run.batch.${item.status}`)}</small></span>
          {result ? <button type="button" className="dx-btn" onClick={() => void library.openFile(result.id)}>{t("dx.menu.open")}</button> : null}
          {suggestion ? <button type="button" className="dx-btn" onClick={() => reviewSuggestion(suggestion, target ?? null)}>{t(suggestion.applied ? "dx.review.applied" : "dx.run.reviewAction")}</button> : null}
        </div>;
      })}
    </div>
  );
}

function Artifacts({ task, artifact, reviewTarget, library, reviewSuggestion }: RunNodeContext) {
  const t = useT();
  const { suggestion } = task;
  const resultName = artifact?.name ?? task.artifact?.name ?? task.artifact?.path.split(/[\\/]/).pop();
  return (
    <div className="dx-agent-results" aria-label={t("dx.run.results")}>
      {suggestion ? (
        <button type="button" className="dx-agent-result" data-act={suggestion.applied ? "open-file" : "review-task"}
          data-id={suggestion.applied ? suggestion.targetFileId : task.id}
          onClick={() => {
            if (!suggestion.applied) reviewSuggestion(suggestion);
            else if (suggestion.targetFileId) void library.openFile(suggestion.targetFileId, { besideChat: true });
            else if (task.artifact) void library.openArtifact(task.artifact.path);
          }}>
          <FileIcon ext={reviewTarget ? extensionOf(reviewTarget) : task.documentType ?? "docx"} size={24} />
          <span>
            <strong>{reviewTarget?.name ?? task.targetFileName ?? t("shell.task.theFile")}</strong>
            <small>{t(suggestion.applied ?
              (suggestion.confirmed === true || wasConfirmedByUser(suggestion.id) ? "dx.run.summary.applied" : "dx.run.summary.appliedDirect")
              : "dx.run.changesReady")}</small>
          </span>
          <Icon name="ChevronRight" size={16} />
        </button>
      ) : (
        <button type="button" className="dx-agent-result" data-act="open-file" data-id={artifact?.id}
          onClick={() => { if (artifact) void library.openFile(artifact.id, { besideChat: true }); else if (task.artifact) void library.openArtifact(task.artifact.path); }}>
          <FileIcon ext={artifact ? extensionOf(artifact) : task.documentType ?? "docx"} size={24} />
          <span>
            <strong>{resultName}</strong>
            <small>{t("dx.run.readyToOpen")}</small>
          </span>
          <Icon name="ArrowUpRight" size={16} />
        </button>
      )}
      {suggestion?.applied && suggestion.undoable && !suggestion.granularReview && (
        <button type="button" className="dx-btn" data-act="review-history" aria-haspopup="dialog"
          onClick={() => reviewSuggestion(suggestion)}>
          {t("dx.run.reviewAction")}
        </button>
      )}
      {suggestion?.granularReview && <DocumentReviewCard task={task} />}
    </div>
  );
}

/**
 * Why a run did not finish, in Details (UX30-08).
 *
 * The summary first, in the interface language, as a paragraph that wraps. The
 * runtime's own text follows behind a disclosure: it is what support needs and
 * it used to be the only thing shown, on one line that the dialog cut off
 * before the part that mattered ("requested exactly 3 s…"). It wraps anywhere,
 * scrolls inside the dialog when long, and can be copied whole.
 */
function RunError({ summary, detail }: { summary?: string; detail?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const technical = detail && detail !== summary ? detail : "";
  return (
    <section className="dx-run-error" data-run-error>
      <p className="dx-error" role="alert">{summary || t("shell.agent.technicalFailure")}</p>
      {technical ? (
        <details>
          <summary>{t("dx.run.technicalDetails")}</summary>
          <div className="dx-run-error-box">
            <div className="dx-run-error-box-head">
              <button
                type="button"
                className="dx-run-error-copy"
                data-act="copy-error"
                data-copied={copied ? "true" : undefined}
                onClick={() =>
                  void navigator.clipboard?.writeText(technical).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  )
                }
              >
                <Icon name={copied ? "Check" : "Copy"} size={12} />
                {t(copied ? "dx.run.copiedDetails" : "dx.run.copyDetails")}
              </button>
            </div>
            <pre className="dx-error">{technical}</pre>
          </div>
        </details>
      ) : null}
    </section>
  );
}

function Pages({ task, running }: { task: AgentTask; running: boolean }) {
  const t = useT();
  const pages = task.outline ?? [];
  const key = `${task.id}:pages`;
  const [, setVersion] = useState(0);
  const ready = pages.filter((page) => page.state === "ready").length;
  const isOpen = progressChoice.has(key) ? progressChoice.get(key)! : running;
  return (
    <details
      className="dx-agent-process dx-agent-pages"
      data-agent-progress={key}
      open={isOpen}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          const next = !isOpen;
          progressChoice.set(key, next);
          setVersion(value => value + 1);
        }}
      >
        <Icon name="ChevronRight" size={14} />
        <span>{t("dx.run.pages")}</span>
        <small>{t("dx.run.pageCount", { done: ready, total: pages.length })}</small>
      </summary>
      <ol className="dx-agent-steps" aria-busy={running} aria-label={t("shell.task.outlineAria")}>
        {pages.map((page) => (
          <li key={page.slide} className="dx-agent-step" data-step-state={pageStepState(page)}>
            <span className="dx-step-indicator" aria-label={t(pageAria(page))}>
              {page.state === "generating" || page.state === "repairing" ? (
                <span className="dx-spinner" />
              ) : (
                <Icon name={page.state === "ready" ? "Check" : page.state === "failed" || page.state === "canceled" ? "CircleHelp" : "Clock3"} />
              )}
            </span>
            <div className="dx-agent-tool dx-agent-page">
              <span>
                {String(page.slide).padStart(2, "0")} · {page.title}
              </span>
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

const pageStepState = (page: AgentOutlinePage) =>
  page.state === "ready"
    ? "completed"
    : page.state === "generating" || page.state === "repairing"
      ? "running"
      : page.state === "failed"
        ? "failed"
        : page.state === "canceled"
          ? "stopped"
          : "pending";

const pageAria = (page: AgentOutlinePage) =>
  page.state === "ready"
    ? "shell.task.pageReady"
    : page.state === "generating"
      ? "shell.task.pageWriting"
      : page.state === "repairing"
        ? "shell.task.pageRetrying"
        : page.state === "failed"
          ? "shell.task.pageFailed"
          : page.state === "canceled"
            ? "shell.task.pageStopped"
            : "shell.task.pageQueued";

function AnswerLabel({ option }: { option: AgentQuestionOption }) {
  const t = useT();
  return <>
    {option.label}
    {option.recommended && <span className="dx-answer-recommended">{t("dx.run.recommended")}</span>}
    {option.description && <span className="dx-answer-description">{option.description}</span>}
  </>;
}

function QuestionForm({ items, taskId, agent }: { items: readonly AgentQuestionItem[]; taskId: string; agent: Agent }) {
  const t = useT();
  const [rows, setRows] = useState(() => items.map(({ id }) => ({ id, optionIds: [] as string[], text: "" })));
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const complete = rows.every(row => row.optionIds.length || row.text.trim());
  function update(index: number, optionIds: string[], text: string) {
    setRows(current => current.map((row, i) => i === index ? { ...row, optionIds, text } : row));
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!complete || submitting.current) return;
    submitting.current = true;
    setPending(true);
    try {
      await agent.answer({ text: JSON.stringify(rows.map(row => ({ ...row, text: row.text.trim() }))) });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  return <form className="dx-agent-question" data-form="task-input" data-id={taskId} aria-busy={pending}
    onSubmit={event => void submit(event)}>
    {items.map((item, i) => {
      const { optionIds, text } = rows[i];
      return <fieldset className="dx-question-item" key={item.id} disabled={pending}>
        <legend>{items.length > 1 && `${i + 1}. `}{item.text}</legend>
        {item.multiSelect && <span className="dx-answer-description">{t("dx.run.multiSelect")}</span>}
        <div className="dx-agent-answer-options">
          {item.options.map(option => {
            const selected = optionIds.includes(option.id);
            return <button type="button" key={option.id} data-act="agent-answer" data-option-id={option.id}
              aria-pressed={selected} onClick={() => {
                const next = selected ? optionIds.filter(id => id !== option.id)
                  : item.multiSelect ? [...optionIds, option.id] : [option.id];
                update(i, next, item.multiSelect ? text : "");
              }}>
              {selected && <Icon name="Check" size={14} />}
              <AnswerLabel option={option} />
            </button>;
          })}
        </div>
        {item.allowFreeform !== false && <input name={item.id} aria-label={`${item.text} ${t("dx.run.answerPlaceholderOr")}`}
          placeholder={t("dx.run.answerPlaceholderOr")} maxLength={500} value={text} onChange={event => {
            const value = event.target.value;
            update(i, !item.multiSelect && value.trim() ? [] : optionIds, value);
          }} />}
      </fieldset>;
    })}
    <div className="dx-actions">
      <button type="submit" className="dx-btn dx-primary" disabled={pending || !complete}>{t("dx.run.continue")}</button>
    </div>
  </form>;
}

/**
 * Needs input — AGENT-STATE-STANDARD §06.
 *
 * One question, the one that is actually blocking. Fixed-choice cards submit
 * in one click with no redundant Continue button. When freeform text is
 * allowed, suggested options also submit directly while the text field +
 * Continue handles custom answers.
 */
function Question({ task, agent }: { task: AgentTask; agent: Agent }) {
  const t = useT();
  const question = task.question!;
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const inputId = `dx-agent-answer-${task.id}`;

  const submitOption = async (optionId: string) => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await agent.answer({ optionId });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current) return;
    const text = answer.trim();
    if (!text) {
      setError(t("dx.run.answerRequired"));
      return;
    }
    if (!question.allowFreeform) {
      setError(t("shell.service.question.pickOption"));
      return;
    }
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await agent.answer({ text });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  if (question.kind === "document_edit_review" && question.changes?.length) {
    return <section className="dx-agent-question" data-review="document-edit" aria-label={t("dx.review.title")}>
      <p>{task.targetFileName}</p><p>{question.text}</p>
      <div className="dx-review-diff">{question.changes.map((change, index) => <section key={index}>
        <strong>{t("dx.review.before")}</strong><pre>{change.before || "—"}</pre>
        <strong>{t("dx.review.after")}</strong><pre>{change.after || "—"}</pre>
      </section>)}</div>
      <div className="dx-actions">
        <button type="button" className="dx-btn dx-primary" data-act="apply-reviewed-edit" onClick={() => void agent.answer({ optionId: "review-apply" })}>{t("shell.edit.applyChange")}</button>
        <button type="button" className="dx-btn" onClick={() => void agent.answer({ optionId: "review-cancel" })}>{t("ui.text.Cancel")}</button>
      </div>
    </section>;
  }

  const { items } = question;
  if (items && (items.length > 1 || items[0]?.multiSelect)) {
    return <QuestionForm key={question.id} items={items} taskId={task.id} agent={agent} />;
  }
  const hasRecommended = question.options.some((option) => option.recommended);

  return (
    <form className="dx-agent-question" data-form="task-input" data-id={task.id} aria-busy={pending} onSubmit={(event) => void submit(event)}>
      <label htmlFor={question.allowFreeform ? inputId : undefined}>{question.text || t("shell.task.questionFallback")}</label>
      {question.details?.length ? (
        // What is being confirmed, so the confirmation has something to read (UX30-05).
        <dl className="dx-definition dx-agent-question-details" data-question-details>
          {question.details.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {question.options.length > 0 ? (
        <div
          className={question.allowFreeform ? "dx-agent-answer-options" : "dx-approval-actions"}
          role="group"
          aria-label={t("dx.run.suggestedAnswers")}
        >
          {question.options.map((option, index) => {
            const isPrimary = !question.allowFreeform && (
              option.recommended === true ||
              (!hasRecommended && question.options.length === 1 && index === 0)
            );
            return (
              <button
                key={option.id}
                type="button"
                className={question.allowFreeform ? undefined : (isPrimary ? "dx-btn dx-primary" : "dx-btn")}
                data-act="agent-answer"
                data-option-id={option.id}
                disabled={pending}
                title={option.description ?? option.label}
                onClick={() => void submitOption(option.id)}
              >
                {question.allowFreeform ? <AnswerLabel option={option} /> : option.label}
              </button>
            );
          })}
        </div>
      ) : null}
      {question.allowFreeform ? (
        <>
          <input
            id={inputId}
            name="answer"
            data-agent-answer={task.id}
            value={answer}
            placeholder={t(question.options.length > 0 ? "dx.run.answerPlaceholderOr" : "dx.run.answerPlaceholder")}
            maxLength={500}
            aria-invalid={error ? true : undefined}
            disabled={pending}
            onChange={(event) => {
              setAnswer(event.target.value);
              setError("");
            }}
          />
          {error ? (
            <p className="dx-status-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dx-actions">
            <button type="submit" className="dx-btn dx-primary" disabled={pending}>
              {t("dx.run.continue")}
            </button>
          </div>
        </>
      ) : null}
    </form>
  );
}

/**
 * The deck's outline, while it is still free to change.
 *
 * The one blocking stop a presentation run makes. It is the last point where
 * fixing the plan costs nothing, so the pages can be renamed and dropped here
 * and nothing is sent until the approval. Dropping every page is refused: an
 * empty list is not a plan.
 */
function OutlineGate({
  question,
  pages,
  onApprove,
}: {
  question: NonNullable<AgentTask["question"]>;
  pages: readonly AgentOutlinePage[];
  onApprove: (optionId: string, outline: readonly AgentOutlinePage[]) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<AgentOutlinePage[]>(() => pages.map((page) => ({ ...page })));
  const option = question.options[0];
  const emptied = draft.length === 0;

  return (
    <form
      className="dx-agent-question"
      data-gate="outline"
      aria-label={t("shell.task.questionAria")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!emptied && option) onApprove(option.id, draft);
      }}
    >
      <label>{question.text || t("shell.task.questionFallback")}</label>
      <ol className="dx-agent-outline" aria-label={t("shell.task.gateOutlineAria")}>
        {draft.map((page, index) => (
          <li key={page.slide}>
            <span className="dx-metadata">{String(index + 1).padStart(2, "0")}</span>
            <input
              value={page.title}
              aria-label={t("shell.task.gateRenameAria", { slide: String(index + 1) })}
              onChange={(event) =>
                setDraft((current) =>
                  current.map((entry) => (entry.slide === page.slide ? { ...entry, title: event.target.value } : entry)),
                )
              }
            />
            <button
              type="button"
              className="dx-ib"
              aria-label={t("shell.task.gateDropAria", { title: page.title })}
              title={t("shell.task.gateDrop")}
              onClick={() => setDraft((current) => current.filter((entry) => entry.slide !== page.slide))}
            >
              <Icon name="X" />
            </button>
          </li>
        ))}
      </ol>
      {emptied ? <p className="dx-status-error">{t("shell.task.gateEmpty")}</p> : null}
      <div className="dx-actions">
        <button type="submit" className="dx-btn dx-primary" disabled={emptied}>
          {option?.label ?? t("dx.run.continue")}
        </button>
      </div>
    </form>
  );
}

function SuggestionDiff({ id, agent }: { id: string; agent: Agent }) {
  const t = useT();
  const [changes, setChanges] = useState<Array<{ part: string; before: string; after: string }> | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    void agent.suggestionChanges(id).then(value => { if (active) setChanges(value); }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [id, agent.suggestionChanges]);
  if (error) return <p role="alert">{t("dx.review.diffFailed")}</p>;
  if (!changes) return <p role="status">{t("dx.review.diffLoading")}</p>;
  if (!changes.length) return <p>{t("dx.review.noTextChanges")}</p>;
  return <div className="dx-review-diff">{changes.map((change) => <section key={change.part}>
    <p className="dx-helper">{change.part}</p>
    <strong>{t("dx.review.before")}</strong><pre>{change.before || "—"}</pre>
    <strong>{t("dx.review.after")}</strong><pre>{change.after || "—"}</pre>
  </section>)}</div>;
}

function TaskDetailsPopover({
  statusLabel,
  statusKey,
  started,
  modelLabel,
  taskId,
  attempts,
  fileNames,
  files,
  onOpenFile,
  errorSummary,
  errorDetail,
  batchErrors,
  showModelLink,
  onOpenModels,
}: {
  statusLabel: string;
  statusKey: string;
  started: string;
  modelLabel: string;
  taskId: string;
  attempts: number;
  fileNames: string[];
  files: readonly FileMeta[];
  onOpenFile: (fileId: string) => void;
  errorSummary?: string;
  errorDetail?: string;
  batchErrors: Array<{ fileId: string; name: string; errorDetail?: string }>;
  showModelLink: boolean;
  onOpenModels: () => void;
}) {
  const t = useT();
  const [copiedId, setCopiedId] = useState(false);

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const shortId = taskId.length > 14 ? `${taskId.slice(0, 8)}…${taskId.slice(-4)}` : taskId;

  return (
    <div className="dx-task-details-card">
      <div className="dx-task-details-status-row">
        <span className="dx-status-pill" data-status={statusKey}>
          <i className="dx-status-dot" aria-hidden="true" />
          <span>{statusLabel}</span>
        </span>
        {started ? <span className="dx-metadata dx-tabular">{started}</span> : null}
      </div>

      <dl className="dx-definition dx-popover-meta">
        <dt>{t("dx.composer.model")}</dt>
        <dd className="dx-ellipsis" title={modelLabel}>{modelLabel}</dd>

        <dt>{t("dx.run.taskId")}</dt>
        <dd className="dx-meta-copyable">
          <code className="dx-task-id-code" title={taskId}>{shortId}</code>
          <button
            type="button"
            className="dx-ib dx-meta-copy-btn"
            data-act="copy-task-id"
            aria-label={t(copiedId ? "dx.run.copiedId" : "dx.run.copyId")}
            title={t(copiedId ? "dx.run.copiedId" : "dx.run.copyId")}
            onClick={() => {
              void navigator.clipboard?.writeText(taskId).then(
                () => setCopiedId(true),
                () => setCopiedId(false),
              );
            }}
          >
            <Icon name={copiedId ? "Check" : "Copy"} size={13} />
          </button>
        </dd>

        {attempts > 1 ? (
          <>
            <dt>{t("dx.run.attempts")}</dt>
            <dd className="dx-tabular">{attempts}</dd>
          </>
        ) : null}

        {fileNames.length > 0 ? (
          <>
            <dt>{t("dx.run.files")}</dt>
            <dd className="dx-task-details-files">
              {fileNames.map((name) => {
                const match = files.find((entry) => entry.name === name);
                return match ? (
                  <button
                    key={match.id}
                    type="button"
                    className="dx-file-chip"
                    onClick={() => onOpenFile(match.id)}
                  >
                    <FileIcon ext={extensionOf(match)} size={13} />
                    <span className="dx-ellipsis">{match.name}</span>
                  </button>
                ) : (
                  <span key={name} className="dx-file-chip dx-file-chip-static">
                    <span className="dx-ellipsis">{name}</span>
                  </span>
                );
              })}
            </dd>
          </>
        ) : null}
      </dl>

      {errorDetail || errorSummary ? <RunError summary={errorSummary} detail={errorDetail} /> : null}
      {batchErrors.map((item) => (
        <section key={item.fileId} className="dx-batch-error">
          <strong>{item.name}</strong>
          <pre className="dx-error">{item.errorDetail}</pre>
        </section>
      ))}

      {showModelLink ? (
        <div className="dx-task-details-footer">
          <button
            type="button"
            className="dx-link-btn"
            data-act="settings"
            onClick={onOpenModels}
          >
            {t("dx.run.checkModels")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
