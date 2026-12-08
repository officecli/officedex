import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import type { Agent } from "../agent/AgentContext";
import { wasConfirmedByUser } from "../agent/confirmedSuggestions";
import { DexFace } from "../dex/DexFace";
import { formatDateTime, formatElapsed } from "../kit/format";
import { FileIcon, Icon, extensionOf, type IconName } from "../kit/Icon";
import { closeModal, openModal, openPopover } from "../kit/layers";
import { useLibraryActions } from "../nav/useLibraryActions";
import { usePort } from "../port/PortContext";
import { openReplaceFile } from "./ReplaceFileDialog";
import { DocumentReviewCard } from "./DocumentReviewCard";
import { OUTLINE_GATE_KIND, type AgentOutlinePage, type AgentStep, type AgentTask, type AgentSuggestion, type FileMeta } from "../../shared/uiPort";
import { useComposerSettings } from "../composer/useComposerSettings";
import { useShell } from "../state/ShellContext";
import { RUN_DATA_STATUS, RUN_TITLE_KEY, isRunning, runStateOf, type RunState } from "./runState";
import { useReconnect } from "../pages/OfflineBanner";
import { useOnline } from "../state/useOnline";
import { approvalNodeKind, sourceIssueOf, ToolApproval, ToolAttempts, WebLookupAttempts } from "./ToolConversationNodes";

type Translate = ReturnType<typeof useT>;

/**
 * Which disclosure the user opened or closed, by task. Module state, so a task
 * update — which re-renders the whole conversation — keeps the user's choice
 * instead of snapping Progress open again (AGENT-STATE-STANDARD §05).
 */
const progressChoice = new Map<string, boolean>();
const stepChoice = new Map<string, boolean>();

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
      return t("dx.run.summary.input");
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
        task.error ||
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
 * One run, as the conversation shows it — AGENT-STATE-STANDARD §02.
 *
 * Author and elapsed time; the state in words with its symbol; one sentence of
 * what is being done; Progress (n of m steps, expandable); a question when the
 * run is blocked on one; the files it produced; then the actions that are
 * valid right now, and Details.
 *
 * Nothing here is a bare spinner, and nothing claims more than the task
 * reports: there is no percentage and no time remaining, because the runtime
 * gives neither (§05).
 */
export function AgentRun({ task, agent, hideHeader = false, onPasteSource }: {
  task: AgentTask;
  agent: Agent;
  hideHeader?: boolean;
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
  const running = isRunning(reportedState);
  const [, tick] = useState(0);
  const [retryingSource, setRetryingSource] = useState(false);

  // The clock moves once a second while the run does, and not otherwise.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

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
  if (!state) return null;

  const icon = STATUS_ICON[state];
  const activeGoal = running ? currentGoal(task, t) : "";
  const statusLabel = t(source && state === "partial" ? "dx.run.sourcesNeeded" :
    task.noChanges ? "shell.edit.noChangesMade" : RUN_TITLE_KEY[state]);
  const elapsed =
    task.startedAt !== undefined ? formatElapsed((task.finishedAt ?? Date.now()) - task.startedAt) : "";

  const retry = () => {
    if (task.batch) { void agent.retryBatch(task.id); return; }
    if (task.recovery) {
      void agent.resumeFailed(task.id);
      return;
    }
    void agent.retry(task.id);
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

  const review = () => { if (task.suggestion) reviewSuggestion(task.suggestion); };

  const details = (event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget;
    const taskId = task.logicalTaskId ?? task.id;
    const modelLabel =
      task.modelName ??
      (task.modelId ? settings.models.find((model) => model.id === task.modelId)?.name ?? task.modelId : null) ??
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
    const showModelLink = task.failureKind === "model" || state === "failed" || state === "offline";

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
          errorSummary={task.error}
          errorDetail={task.errorDetail}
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

  const recoveryBlocked = agent.busy || Boolean(agent.task?.question);
  // A batch with unfinished items retries from the one action row below; the
  // results list used to draw a second, identically named button (UX28-14).
  const batchUnfinished = Boolean(task.batch?.some((item) => item.status !== "completed")) && !running;
  // A rejected proposal has nothing to continue. Asking again is offered, as
  // the new request it is (UX30-02).
  const canRetry = state === "failed" || state === "partial" || state === "offline" || state === "stopped" || state === "rejected" || batchUnfinished;
  // The row is drawn only when it has something in it: an empty one still takes its gap.
  const hasActions =
    canRetry || task.failureKind === "model" || Boolean(task.suggestion && !task.suggestion.granularReview);

  return (
    <article
      className="dx-task-card dx-agent-run"
      data-task={task.id}
      data-status={RUN_DATA_STATUS[state]}
      aria-label={`${statusLabel}: ${task.title}`}
    >
      {!hideHeader ? (
        <div className="dx-agent-run-heading">
          <DexFace variant="tiny" />
          <strong>{t("settings.about.productName")}</strong>
          <span className="dx-agent-elapsed" data-elapsed={task.id} aria-hidden="true">
            {elapsed}
          </span>
        </div>
      ) : null}
      <div className="dx-agent-run-status" role="status">
        {icon === "spinner" ? <span className="dx-spinner" /> : <Icon name={icon} />}
        <span>{activeGoal || statusLabel}</span>
        {(task.attempt ?? 1) > 1 ? <small>{t("dx.run.attempt", { count: task.attempt ?? 1 })}</small> : null}
        {hideHeader && elapsed ? (
          <span className="dx-agent-elapsed" data-elapsed={task.id} aria-hidden="true">
            {elapsed}
          </span>
        ) : null}
      </div>
      {task.targetFileName ? <p className="dx-metadata dx-agent-target">{task.targetFileName}</p> : null}
      {draftGate && decisions.length ? <button type="button" className="dx-btn dx-agent-summary"
        onClick={() => {
          dispatch({ type: "enter-stage" });
          requestAnimationFrame(() => {
            const anchor = document.querySelector<HTMLElement>(`[data-word-draft="${CSS.escape(task.id)}"] [data-draft-paragraph="${CSS.escape(decisions[0].id)}"]`);
            anchor?.focus();
            anchor?.scrollIntoView({ block: "center" });
          });
        }}>{t("dx.run.summary.draftDecisions", { count: decisions.length })}</button>
      : (() => {
        const summary = source?.kind === "declined" ? t("dx.run.summary.networkDeclined")
          : source?.kind === "empty" ? t("dx.run.summary.sourceEmpty")
          : source?.kind === "unavailable"
            ? [source.host, t("dx.run.summary.sourceUnavailable")].filter(Boolean).join(" · ")
            : summaryOf(state, task, artifact, t);
        return summary ? <p className="dx-agent-summary">{summary}</p> : null;
      })()}

      <RunNodes {...{ task, agent, running, state, artifact, reviewTarget, files, library, reviewSuggestion }} />

      {hasActions ? (
      <div className="dx-actions dx-agent-run-actions">
        {source && onPasteSource && agent.task?.id === task.id ? (
          <button type="button" className="dx-btn dx-primary" data-act="task-paste-source" onClick={onPasteSource}>
            {t("dx.run.pasteSource")}
          </button>
        ) : null}
        {canRetry && task.failureKind === "input" ? (
          // The same unreadable file would fail again; the way on is a different one.
          <button
            type="button"
            className="dx-btn dx-primary"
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
        ) : canRetry ? (
          <button
            type="button"
            className={source || state === "rejected" ? "dx-btn" : "dx-btn dx-primary"}
            disabled={recoveryBlocked || Boolean(source && (retryingSource || agent.task?.id !== task.id))}
            data-act="task-retry"
            data-id={task.id}
            onClick={async () => {
              if (source) {
                setRetryingSource(true);
                try {
                  await agent.retrySource(task.id);
                } finally {
                  setRetryingSource(false);
                }
              } else if (task.status === "paused") {
                void agent.resume();
              } else {
                retry();
              }
            }}
          >
            {t(source ? "dx.run.retryLookup" : retryLabelKey(state, task, batchUnfinished))}
          </button>
        ) : null}
        {state === "offline" && !online ? (
          <button type="button" className="dx-btn" data-act="reconnect" onClick={onReconnect}>
            {t("dx.offline.reconnect")}
          </button>
        ) : null}
        {task.failureKind === "model" ? (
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
        {task.suggestion && !task.suggestion.applied ? (
          <button
            type="button"
            className={state === "review" ? "dx-btn dx-primary" : "dx-btn"}
            data-act="review-task"
            data-id={task.id}
            onClick={review}
          >
            {t("dx.run.reviewAction")}
          </button>
        ) : null}
        {task.suggestion?.applied && !task.suggestion.granularReview ? (
          <button
            type="button"
            className="dx-btn"
            data-act="undo-task"
            data-id={task.id}
            disabled={!task.suggestion.undoable}
            onClick={() => void agent.undoSuggestion(task.suggestion!.id)}
          >
            {t("dx.run.undo")}
          </button>
        ) : null}
      </div>
      ) : null}
      <div className="dx-agent-footer">
        <button
          type="button"
          className="dx-agent-details"
          data-act="task-details"
          data-id={task.id}
          aria-haspopup="dialog"
          onClick={details}
        >
          <Icon name="Info" size={13} />
          <span>{t("dx.run.details")}</span>
        </button>
      </div>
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

function CurrentToolApproval({ task, agent }: RunNodeContext) {
  const question = task.question;
  const kind = question && approvalNodeKind(question);
  return question && kind ? <ToolApproval kind={kind} task={task} question={question} agent={agent} /> : null;
}

const ConversationNodeRegistry = {
  progress: Progress,
  question: Question,
  outline: ({ task, agent }: RunNodeContext) => <OutlineGate question={task.question!} pages={task.outline ?? []}
    onApprove={(optionId, outline) => void agent.answer({ optionId, outline })} />,
  scriptApproval: CurrentToolApproval,
  sandboxApproval: CurrentToolApproval,
  mcpApproval: CurrentToolApproval,
  recovery: Recovery,
  queued: Queued,
  batch: Batch,
  artifacts: Artifacts,
};

function RunNodes(props: RunNodeContext) {
  const { task, artifact } = props;
  const { question, toolResults } = task;
  const approval = question && approvalNodeKind(question);
  const outlineGate = question && !approval && isOutlineGate(task);
  const nodes: Array<{ kind: keyof typeof ConversationNodeRegistry; id?: string }> = [];
  if (task.steps.length || toolResults?.length || (task.outline?.length && !outlineGate)) nodes.push({ kind: "progress" });
  if (question && !question.options.some(option => option.id === "draft-reviewed")) nodes.push({ kind: approval || (outlineGate ? "outline" : "question"), id: question.id });
  if (task.recovery) nodes.push({ kind: "recovery" });
  if (task.queued?.length) nodes.push({ kind: "queued" });
  if (task.batch) nodes.push({ kind: "batch" });
  if (artifact || task.artifact || task.suggestion) nodes.push({ kind: "artifacts" });
  return (
    <>
      {nodes.map(({ kind, id }) => {
        const Node = ConversationNodeRegistry[kind];
        return <Node key={id ? `${kind}:${id}` : kind} {...props} />;
      })}
    </>
  );
}

function resolveToolLabel(t: ReturnType<typeof useT>, name: string): string {
  if (name.startsWith("mcp_")) return t("dx.run.tool.mcp", { name: name.slice(4) });
  const key = `dx.run.tool.${name}`;
  const translated = t(key);
  return translated === key ? name.replaceAll("_", " ") : translated;
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function resolveStepLabel(t: ReturnType<typeof useT>, step: AgentStep): string {
  const translated = t(`shell.task.step.${step.id}`);
  if (translated !== `shell.task.step.${step.id}`) return translated;
  if (step.calls?.length) {
    if (step.calls.length === 1) {
      const [call] = step.calls;
      const action = resolveToolLabel(t, call.name);
      return call.target ? t("dx.run.stepActionWithTarget", { action, target: call.target }) : action;
    }
    const names = Array.from(new Set(step.calls.map(call => resolveToolLabel(t, call.name)))).join(", ");
    return t("dx.run.stepMultiAction", { count: step.calls.length, names });
  }
  if (step.label === "Model request") return t("dx.run.stepThinking");
  return step.label;
}

function currentGoal(task: AgentTask, t: Translate): string {
  const step = [...task.steps].reverse().find(step => step.state === "active");
  const lookup = step?.calls?.find(call => call.status === "running" &&
    ["web_search", "web_fetch", "script_run_with_network"].includes(call.name));
  if (lookup) return t("dx.run.goal.findSources");
  const plan = task.plan?.find(step => step.status === "in_progress")?.title.trim();
  if (plan) return plan;
  if (task.updatedRequirement || task.wordDraft?.paragraphs.length) return "";
  const page = task.outline?.find(page => page.state === "generating" || page.state === "repairing");
  if (page) return t(page.state === "repairing" ? "dx.run.goal.repairPage" : "dx.run.goal.writePage", { page: page.slide, title: page.title });
  if (step && step.label !== "Model request") return resolveStepLabel(t, step);
  return "";
}

function Progress({ task, running, state, artifact }: RunNodeContext) {
  const t = useT();
  const steps = task.steps;
  const done = steps.filter(step => step.state === "done").length;
  return (
    <details className="dx-agent-process" data-agent-progress={task.id}
      open={progressChoice.get(task.id) ?? false}
      onToggle={(event) => progressChoice.set(task.id, event.currentTarget.open)}>
      <summary>
        <Icon name="ChevronRight" size={14} />
        <span>{t("dx.run.progress")}</span>
        {steps.length > 0 && <small>{t("dx.run.stepCount", { done, total: steps.length })}</small>}
      </summary>
      <WebLookupAttempts calls={steps.flatMap(step => step.calls ?? [])} />
      {steps.length > 0 && <ol className="dx-agent-steps" aria-busy={running}>
        {steps.map((step) => (
          <StepRow key={step.id} task={task} step={step} running={running} state={state} artifact={artifact} />
        ))}
      </ol>}
      {task.outline?.length && !isOutlineGate(task) ? <Pages task={task} running={running} /> : null}
      {task.toolResults?.length ? <ToolAttempts results={task.toolResults} /> : null}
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
          <span><strong>{item.name}</strong><small>{suggestion && !suggestion.applied ? t("dx.status.review") : t(`dx.run.batch.${item.status}`)}</small>{item.error ? <small>{item.error}</small> : null}</span>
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
            <small>{t(suggestion.applied ? "dx.run.changesApplied" : "dx.run.changesReady")}</small>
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
          <pre className="dx-error">{technical}</pre>
          <button
            type="button"
            className="dx-btn"
            data-act="copy-error"
            onClick={() =>
              void navigator.clipboard?.writeText(technical).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {t(copied ? "dx.run.copiedDetails" : "dx.run.copyDetails")}
          </button>
        </details>
      ) : null}
    </section>
  );
}

/**
 * What the one way forward is called.
 *
 * "Retry remaining" only where there is something kept to continue from; a
 * deck that failed with no checkpoint is generated again, and says that rather
 * than promising to pick up (UX30-06).
 */
export function retryLabelKey(state: RunState, task: AgentTask, batchUnfinished: boolean): string {
  if (state === "rejected") return "dx.run.proposeAgain";
  if (state === "stopped" && !task.batch) return "dx.run.resume";
  if (state === "partial" || task.recovery || batchUnfinished) return "dx.run.retryRemaining";
  if (state === "failed" && task.documentType === "pptx" && (task.outline?.length ?? 0) > 0) return "dx.run.regenerate";
  return "dx.run.retry";
}

function StepRow({
  task,
  step,
  running,
  state,
  artifact,
}: {
  task: AgentTask;
  step: AgentStep;
  running: boolean;
  state: RunState;
  artifact: FileMeta | null;
}) {
  const t = useT();
  const library = useLibraryActions();
  const key = `${task.id}-${step.id}`;
  const active = step.state === "active";
  const isDone = step.state === "done";
  // An active step of a run that is no longer running did not finish.
  const halted = active && !running;
  const stepState = isDone ? "completed" : active ? (running ? "running" : state === "stopped" ? "stopped" : "failed") : "pending";
  const label = resolveStepLabel(t, step);
  const calls = step.calls?.filter(call => call.name !== "web_search" && call.name !== "web_fetch");
  const note = isDone
    ? t("dx.run.stepDone")
    : active
      ? running
        ? task.phase && task.phase !== label
          ? task.phase
          : t("dx.run.stepRunning")
        : task.error || t("dx.run.stepHalted")
      : t("dx.run.stepPending");

  const duration = formatStepDuration(step.durationMs);
  return (
    <li className="dx-agent-step" data-step-state={stepState}>
      <span
        className="dx-step-indicator"
        aria-label={t(
          active && running ? "dx.run.aria.inProgress" : isDone ? "dx.run.aria.complete" : halted ? "dx.run.aria.attention" : "dx.run.aria.pending",
        )}
      >
        {active && running ? <span className="dx-spinner" /> : <Icon name={isDone ? "Check" : halted ? "CircleHelp" : "Clock3"} />}
      </span>
      <details
        className="dx-agent-tool"
        data-agent-step={key}
        open={stepChoice.get(key) ?? false}
        onToggle={(event) => stepChoice.set(key, event.currentTarget.open)}
      >
        <summary>
          <span>{label}</span>
          {duration ? <small className="dx-step-duration">{duration}</small> : null}
          <Icon name="ChevronRight" size={12} />
        </summary>
        <div className="dx-agent-tool-detail">
          {calls?.length ? (
            <ul className="dx-step-calls">
              {calls.map((call) => {
                const callDuration = formatStepDuration(call.durationMs);
                return (
                  <li key={call.callId} className="dx-step-call" data-call-status={call.status}>
                    <div className="dx-step-call-head">
                      <span>{resolveToolLabel(t, call.name)}{call.target ? ` · ${call.target}` : ""}</span>
                      {callDuration ? <small className="dx-step-duration">{callDuration}</small> : null}
                    </div>
                    {call.summary ? <p className="dx-step-call-summary">{call.summary}</p> : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>{note}</p>
          )}
          {isDone && artifact && step === task.steps.at(-1) ? (
            <button type="button" className="dx-agent-scope-file" data-act="open-file" data-id={artifact.id} onClick={() => void library.openFile(artifact.id)}>
              <FileIcon ext={extensionOf(artifact)} size={16} />
              <span>{artifact.name}</span>
              <Icon name="ArrowUpRight" size={12} />
            </button>
          ) : null}
        </div>
      </details>
    </li>
  );
}

/**
 * The pages a deck run is writing, as a second Progress list. The runtime
 * reports a state per page; the list says which page and how it is doing, and
 * the deck itself is in the content region to read.
 */
function Pages({ task, running }: { task: AgentTask; running: boolean }) {
  const t = useT();
  const pages = task.outline ?? [];
  const key = `${task.id}:pages`;
  const ready = pages.filter((page) => page.state === "ready").length;
  return (
    <details
      className="dx-agent-process"
      data-agent-progress={key}
      open={progressChoice.get(key) ?? false}
      onToggle={(event) => progressChoice.set(key, event.currentTarget.open)}
    >
      <summary>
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

/**
 * Needs input — AGENT-STATE-STANDARD §06.
 *
 * One question, the one that is actually blocking. The suggested answers fill
 * the field and can still be edited; Continue is what submits, and an empty
 * answer does not. The answer goes to the run that asked, not to a new one.
 */
function Question({ task, agent }: { task: AgentTask; agent: Agent }) {
  const t = useT();
  const question = task.question!;
  // The answer the runtime recommends starts picked, which is how it is shown:
  // on a plan that would overwrite something that answer is "cancel", and the
  // user should have to move off it on purpose.
  const recommended = question.options.find((option) => option.recommended) ?? null;
  const [answer, setAnswer] = useState(recommended?.label ?? "");
  const [picked, setPicked] = useState<string | null>(recommended?.id ?? null);
  const [error, setError] = useState("");
  const inputId = `dx-agent-answer-${task.id}`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = answer.trim();
    const option = picked ? question.options.find((entry) => entry.id === picked) : undefined;
    if (option && (!question.allowFreeform || text === option.label)) {
      void agent.answer({ optionId: option.id });
      return;
    }
    if (!text) {
      setError(t("dx.run.answerRequired"));
      return;
    }
    if (!question.allowFreeform) {
      setError(t("shell.service.question.pickOption"));
      return;
    }
    void agent.answer({ text });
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

  return (
    <form className="dx-agent-question" data-form="task-input" data-id={task.id} onSubmit={submit}>
      <label htmlFor={inputId}>{question.text || t("shell.task.questionFallback")}</label>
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
        <div className="dx-agent-answer-options" role="group" aria-label={t("dx.run.suggestedAnswers")}>
          {question.options.map((option) => (
            <button
              key={option.id}
              type="button"
              data-act="agent-answer"
              aria-pressed={picked === option.id}
              title={option.description ?? option.label}
              onClick={() => {
                setPicked(option.id);
                setAnswer(option.label);
                setError("");
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
      {question.allowFreeform ? (
        <input
          id={inputId}
          name="answer"
          data-agent-answer={task.id}
          value={answer}
          placeholder={t(question.options.length > 0 ? "dx.run.answerPlaceholderOr" : "dx.run.answerPlaceholder")}
          maxLength={500}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            setAnswer(event.target.value);
            setPicked(null);
            setError("");
          }}
        />
      ) : (
        <input id={inputId} type="hidden" name="answer" value={answer} readOnly />
      )}
      {error ? (
        <p className="dx-status-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="dx-actions">
        <button type="submit" className="dx-btn dx-primary">
          {t("dx.run.continue")}
        </button>
      </div>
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
