import { AlertCircle, ArrowLeftToLine, ArrowRightToLine, LoaderCircle, PanelRightOpen } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { AgentTask } from "../../shared/uiPort";
import { useAgent } from "../agent/AgentContext";
import { FULL_VIEW_SHORTCUT } from "../chrome/FocusControls";
import { Composer } from "../composer/Composer";
import { useReduceMotion } from "../composer/useComposerSettings";
import { DexFace } from "../dex/DexFace";
import { ImageTranscript } from "../image/ImageTranscript";
import { useImageSeries } from "../image/useImageSeries";
import { useShell } from "../state/ShellContext";
import { AgentTurn } from "./AgentTurn";
import { ApprovalDock } from "./ApprovalDock";
import { buildTaskTurns } from "./buildTurns";
import { isRunning, runStateOf } from "./runState";

export function focusLauncherStatus(task: AgentTask | null, busy: boolean, unread: boolean) {
  const run = runStateOf(task);
  if (task?.question || run === "review" || run === "input") return "attention";
  if (busy || isRunning(run)) return "running";
  return unread ? "unread" : "idle";
}

export function useUnseenOutput(task: AgentTask | null, transcriptVisible: boolean) {
  const seen = useRef(new Map<string, string>());
  const output = task?.status === "done" &&
    (task.messages.some(message => message.role === "agent") || task.artifact || task.error)
    ? `${task.attempt ?? ""}:${task.finishedAt ?? ""}:${task.messages.length}` : null;
  const id = task?.id;
  const [, setRevision] = useState(0);
  const unread = Boolean(id && output && seen.current.get(id) !== output);
  useEffect(() => {
    if (!transcriptVisible || !id || !output || seen.current.get(id) === output) return;
    seen.current.set(id, output);
    setRevision(value => value + 1);
  }, [transcriptVisible, id, output]);
  return unread && !transcriptVisible;
}

export function DexLauncher({ unread }: { unread: boolean }) {
  const t = useT();
  const { state, dispatch, activeFile, currentChat } = useShell();
  const agent = useAgent();
  const reduceMotion = useReduceMotion();
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const status = focusLauncherStatus(agent.task, agent.busy, unread);
  const statusLabel = status === "idle" ? "" : t(`dx.focus.${status}`);
  const label = t("dx.focus.chat");
  const chat = state.chat;
  const draftKey = chat ? `${chat.folderId}:${chat.conversationId ?? ""}` : activeFile?.id ?? "";

  useLayoutEffect(() => {
    if (!state.focusPeek && wasOpen.current && document.activeElement === document.body) {
      button.current?.focus({ preventScroll: true });
    }
    wasOpen.current = state.focusPeek;
  }, [state.focusPeek]);

  return (
    <div className="dx-focus-layer" data-ui-scope="officedex" data-anchor={state.focusAnchor}>
      {state.focusPeek && <FocusPeek key={draftKey} draftKey={draftKey} reduceMotion={reduceMotion}
        context={activeFile?.name ?? currentChat?.name} />}
      <button ref={button} className="dx-focus-launcher" type="button" data-act="toggle-focus-peek"
        aria-keyshortcuts="Meta+J Control+J"
        data-status={status} data-motion={reduceMotion ? "off" : "on"}
        aria-expanded={state.focusPeek} aria-controls={state.focusPeek ? "dx-focus-panel" : undefined}
        aria-label={statusLabel ? `${label}: ${statusLabel}` : label}
        title={statusLabel ? `${label}: ${statusLabel}` : label}
        onClick={() => dispatch({ type: "toggle-focus-peek" })}>
        <DexFace />
        {status === "running" && <LoaderCircle className="dx-focus-indicator" size={15} strokeWidth={1.5} aria-hidden="true" />}
        {status === "unread" && <span className="dx-focus-indicator" aria-hidden="true" />}
        {status === "attention" && <AlertCircle className="dx-focus-indicator" size={15} strokeWidth={1.5} aria-hidden="true" />}
      </button>
      <span className="dx-approval-announcement" role="status">{statusLabel}</span>
    </div>
  );
}

function FocusPeek({ draftKey, reduceMotion, context }: { draftKey: string; reduceMotion: boolean; context?: string }) {
  const t = useT();
  const { state, dispatch } = useShell();
  const agent = useAgent();
  const { task } = agent;
  const imageTask = task?.documentType === "img";
  const imageSeries = useImageSeries(imageTask ? task : null);
  const turns = useMemo(() => imageTask ? [] : buildTaskTurns(task, Boolean(agent.hostQueue)), [task, imageTask, agent.hostQueue]);
  const [history, setHistory] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const focusComposer = () => composer.current?.querySelector<HTMLElement>("[data-draft]")?.focus({ preventScroll: true });
  useLayoutEffect(focusComposer, []);
  useLayoutEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [task]);

  const AnchorIcon = state.focusAnchor === "right" ? ArrowLeftToLine : ArrowRightToLine;
  const anchorLabel = t(state.focusAnchor === "right" ? "dx.focus.moveLeft" : "dx.focus.moveRight");
  const turnCount = imageTask ? imageSeries.batches.length : turns.length;
  return (
    <section id="dx-focus-panel" ref={panel} className="dx-focus-panel" data-motion={reduceMotion ? "off" : "on"}
      aria-label={t("dx.focus.chat")} role="region">
      <header className="dx-focus-header">
        <div className="dx-focus-heading">
          <strong>{t("dx.focus.chat")}</strong>
          {context && <span className="dx-metadata dx-ellipsis" title={context}>{context}</span>}
        </div>
        <button type="button" className="dx-ib" title={anchorLabel} aria-label={anchorLabel}
          data-act="swap-focus-anchor" onClick={() => dispatch({ type: "swap-focus-anchor" })}>
          <AnchorIcon className="dx-icon" size={16} aria-hidden="true" />
        </button>
        <button type="button" className="dx-btn" data-act="expand-focus"
          aria-keyshortcuts={FULL_VIEW_SHORTCUT}
          onClick={() => dispatch({ type: "toggle-focus", narrow: window.innerWidth <= 960 })}>
          <PanelRightOpen className="dx-icon" size={16} aria-hidden="true" />{t("dx.focus.expand")}
        </button>
      </header>
      {turnCount > 1 && <button type="button" className="dx-focus-history dx-btn" data-act="show-focus-history"
        aria-expanded={history} aria-controls="dx-focus-log" onClick={() => setHistory(!history)}>
        {t(history ? "dx.focus.hideHistory" : "dx.focus.showHistory")}
      </button>}
      {task && <div id="dx-focus-log" className="dx-focus-log" ref={log} role="log" onScroll={event => {
        const element = event.currentTarget;
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
      }}>
        {imageTask ? <ImageTranscript agent={agent} latestOnly={!history} /> :
          (history ? turns : turns.slice(-1)).map(turn => <AgentTurn key={turn.id} turn={turn} agent={agent} onPasteSource={focusComposer} />)}
      </div>}
      <div className="dx-focus-composer" ref={composer}>
        <ApprovalDock task={task} agent={agent} panel={panel} escapeRejects={false} />
        <Composer draftKey={draftKey} placement={state.chat ? "task" : "floating"} busy={agent.busy}
          task={task} queueControls={agent.hostQueue} imageTask={imageTask}
          canStop={agent.busy || task?.status === "paused" || (task?.status === "awaiting-review" && Boolean(task.question))}
          onSend={agent.send} onStop={() => agent.stop(task?.id)} />
      </div>
    </section>
  );
}
