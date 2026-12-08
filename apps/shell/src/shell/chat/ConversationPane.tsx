import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { useAgent } from "../agent/AgentContext";
import { Composer } from "../composer/Composer";
import { useReduceMotion } from "../composer/useComposerSettings";
import { DexFace } from "../dex/DexFace";
import { holdTextSelection } from "../kit/dragSelection";
import { Icon } from "../kit/Icon";
import { ImageTranscript } from "../image/ImageTranscript";
import { useImageSeries } from "../image/useImageSeries";
import { logShellEvent } from "../port/shellLog";
import type { AgentMessage } from "../../shared/uiPort";
import { useProjectAssets } from "../pages/AssetsPage";
import { useShell } from "../state/ShellContext";
import { AgentRun } from "./AgentRun";
import { CompactAssets } from "./CompactAssets";
import { ConversationTimeline, type TimelineJumpOptions } from "./ConversationTimeline";
import { MarkdownText } from "./MarkdownText";
import { deriveTimelineTurns, findActiveTurnIndex, type TimelineAnchor } from "./timelineTurns";

/** How close to the bottom still counts as "following" (AGENT-STATE-STANDARD §07). */
const FOLLOW_THRESHOLD = 64;

/**
 * Where each conversation's view was left, so switching back returns to it.
 * This session's copy; the conversation's own record (`ChatMeta.workspace`)
 * carries it across a relaunch (1.0.12 §四).
 */
const scrollMemory = new Map<string, number>();

/**
 * The second column: one conversation, or its project's Assets in compact form
 * — OD-CHAT-2026.09 §3.
 *
 * The 40px header holds the conversation's name on the left and, on the right,
 * the Assets switch and the float / dock switch. There are no Chat / Assets
 * tabs and no count: the folder button is pressed for Assets and released for
 * Chat. The project's name is not repeated here.
 *
 * The composer is fixed to the bottom and the messages scroll above it. New
 * content is followed only while the view is already at the bottom; someone
 * reading further up is left where they are, with "Latest update" to come back.
 *
 * Floating, the whole column becomes a panel of the same width, at most 600px
 * tall, dragged by its header and kept inside the window.
 */
/** Duration of the focus highlight pulse on a jumped-to user message. */
const TIMELINE_PULSE_MS = 1100;
/** Top breathing room when scrolling a target turn into view. */
const TIMELINE_SCROLL_INSET = 16;

function findTurnElement(container: HTMLElement, turnId: string): HTMLElement | null {
  for (const node of container.querySelectorAll<HTMLElement>("[data-turn-id]")) {
    if (node.dataset.turnId === turnId) return node;
  }
  return null;
}

function anchorTopOf(container: HTMLElement, node: HTMLElement): number {
  const containerRect = container.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  if (containerRect.height === 0 && nodeRect.top === 0 && node.offsetTop > 0) {
    return node.offsetTop;
  }
  return container.scrollTop + (nodeRect.top - containerRect.top);
}

export function ConversationPane() {
  const t = useT();
  const { state, dispatch, currentChat, chatMeta, setChatWorkspace, toggleChatBookmark } = useShell();
  const agent = useAgent();
  const assets = useProjectAssets();
  const reduceMotion = useReduceMotion();
  const pane = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [behind, setBehind] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number; release: () => void } | null>(null);
  const [viewport, setViewport] = useState<{ top: number; height: number }>({ top: 40, height: 320 });
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const [localBookmarks, setLocalBookmarks] = useState<string[]>([]);
  const pulseTimer = useRef<number | null>(null);
  const scrollSpyRaf = useRef<number | null>(null);
  const scrollSpyLockUntil = useRef(0);
  /*
   * A reading position from before a relaunch, waiting for the transcript to
   * be long enough to hold it: the messages arrive after the pane does.
   */
  const pendingRestore = useRef<number | null>(null);

  const chat = state.chat;
  const key = `${chat?.folderId ?? ""}:${chat?.conversationId ?? ""}:${state.panel}`;
  const task = agent.task;
  const imageTask = task?.documentType === "img";
  const imageSeries = useImageSeries(imageTask ? task : null);
  const title = currentChat?.name ?? state.pendingChatName ?? task?.title ?? t("dx.chat.untitled");

  // Keep the same card mounted when the current run moves into history.
  const runsList = useMemo(() => {
    const map = new Map(task?.history?.map((run) => [run.id, run]));
    if (task && !imageTask && task.status !== "idle") map.set(task.id, task);
    return Array.from(map.values());
  }, [task, imageTask]);

  const timelineTurns = useMemo(
    () =>
      state.panel === "chat"
        ? deriveTimelineTurns({ task, runs: runsList, imageSeries: imageTask ? imageSeries : null, t })
        : [],
    [state.panel, task, runsList, imageTask, imageSeries, t],
  );
  const showTimeline = state.panel === "chat" && timelineTurns.length >= 2;

  const conversationId = chat?.conversationId ?? null;
  const bookmarkKey = conversationId ?? task?.conversationId ?? task?.id ?? null;
  const persistedBookmarks = bookmarkKey ? chatMeta[bookmarkKey]?.bookmarkedTurnIds : undefined;
  const bookmarkedIds = useMemo(
    () => new Set(bookmarkKey ? (persistedBookmarks ?? []) : localBookmarks),
    [bookmarkKey, persistedBookmarks, localBookmarks],
  );

  const handleToggleBookmark = useCallback(
    (turnId: string) => {
      if (bookmarkKey) {
        toggleChatBookmark(bookmarkKey, turnId);
        return;
      }
      setLocalBookmarks((current) =>
        current.includes(turnId) ? current.filter((entry) => entry !== turnId) : [...current, turnId],
      );
    },
    [bookmarkKey, toggleChatBookmark],
  );

  const syncActiveTurn = useCallback(() => {
    if (Date.now() < scrollSpyLockUntil.current) return;
    const element = scroller.current;
    if (!element || !showTimeline) return;
    const anchors: TimelineAnchor[] = [];
    for (const node of element.querySelectorAll<HTMLElement>("[data-turn-id]")) {
      const id = node.dataset.turnId;
      if (!id) continue;
      anchors.push({ id, top: anchorTopOf(element, node) });
    }
    const index = findActiveTurnIndex(element.scrollTop, element.clientHeight, element.scrollHeight, anchors);
    if (index >= 0) setActiveTurnId(anchors[index].id);
  }, [showTimeline]);

  const handleTimelineJump = useCallback(
    (turnId: string, options?: TimelineJumpOptions) => {
      const element = scroller.current;
      if (!element) return;
      const target = findTurnElement(element, turnId);
      if (!target) return;
      const instant = options?.instant ?? reduceMotion;
      const targetTop = Math.max(0, Math.round(anchorTopOf(element, target) - TIMELINE_SCROLL_INSET));
      pendingRestore.current = null;
      following.current = element.scrollHeight - targetTop - element.clientHeight < FOLLOW_THRESHOLD;
      if (following.current) setBehind(false);
      setActiveTurnId(turnId);
      scrollSpyLockUntil.current = Date.now() + (instant ? 80 : 420);

      if (instant || typeof element.scrollTo !== "function") {
        element.scrollTop = targetTop;
      } else {
        element.scrollTo({ top: targetTop, behavior: "smooth" });
      }

      if (options?.pulse && !reduceMotion) {
        if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
        setHighlightedTurnId(null);
        window.requestAnimationFrame(() => {
          setHighlightedTurnId(turnId);
          pulseTimer.current = window.setTimeout(() => {
            pulseTimer.current = null;
            setHighlightedTurnId(null);
          }, TIMELINE_PULSE_MS);
        });
      }
    },
    [reduceMotion],
  );

  useEffect(
    () => () => {
      if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
      if (scrollSpyRaf.current !== null) window.cancelAnimationFrame(scrollSpyRaf.current);
    },
    [],
  );

  // Measure the scroll viewport inside `#dx-conversation` so the timeline rail
  // stays strictly between the header and the dynamic-height composer.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !showTimeline) return;
    const measure = () => {
      const top = element.offsetTop || 40;
      const height = element.clientHeight;
      if (height <= 0) return;
      setViewport((current) => (current.top === top && current.height === height ? current : { top, height }));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    if (pane.current) observer?.observe(pane.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [showTimeline, key, state.chatFloating, state.chatWidth]);

  useLayoutEffect(() => {
    if (!showTimeline) {
      setActiveTurnId(null);
      return;
    }
    syncActiveTurn();
  }, [showTimeline, timelineTurns, key, syncActiveTurn]);

  const persisted = conversationId ? chatMeta[conversationId]?.workspace : undefined;
  const persistedRef = useRef(persisted);
  persistedRef.current = persisted;

  // Restore where this conversation was left; remember where the last one was.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const remembered = persistedRef.current;
    const saved =
      scrollMemory.get(key) ??
      (state.panel === "chat" && remembered?.followLatest === false ? remembered.scrollTop : undefined);
    element.scrollTop = saved ?? element.scrollHeight;
    pendingRestore.current = saved !== undefined && element.scrollTop < saved ? saved : null;
    following.current = saved === undefined || element.scrollHeight - saved - element.clientHeight < FOLLOW_THRESHOLD;
    setBehind(false);
    setScrolledUp(!following.current && element.scrollHeight > element.clientHeight + FOLLOW_THRESHOLD);
    const panel = state.panel;
    return () => {
      scrollMemory.set(key, element.scrollTop);
      if (!conversationId || panel !== "chat") return;
      const followLatest = element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_THRESHOLD;
      setChatWorkspace(conversationId, { scrollTop: Math.round(element.scrollTop), followLatest });
    };
    // `state.panel` and the conversation are both part of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // A task update: follow it, or say there is something new below.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || state.panel !== "chat") return;
    const target = pendingRestore.current;
    if (target !== null) {
      element.scrollTop = target;
      if (element.scrollTop >= target - 1) pendingRestore.current = null;
      return;
    }
    if (following.current) element.scrollTop = element.scrollHeight;
    else setBehind(true);
  }, [task, state.panel]);

  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    following.current = element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_THRESHOLD;
    setScrolledUp(!following.current && element.scrollHeight > element.clientHeight + FOLLOW_THRESHOLD);
    if (following.current) setBehind(false);
    if (!showTimeline) return;
    if (scrollSpyRaf.current !== null) return;
    scrollSpyRaf.current = window.requestAnimationFrame(() => {
      scrollSpyRaf.current = null;
      syncActiveTurn();
    });
  };

  // A floating panel stays inside the window as the window changes.
  useEffect(() => {
    if (!state.chatFloating) {
      setPoint(null);
      return;
    }
    const clamp = () => setPoint((current) => (current ? { ...current } : current));
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [state.chatFloating]);

  const floatingStyle = (() => {
    if (!state.chatFloating) return undefined;
    const width = pane.current?.offsetWidth ?? state.chatWidth;
    const height = pane.current?.offsetHeight ?? 600;
    const start =
      state.chatPosition === "right" ? window.innerWidth - width - 16 : (state.navCollapsed ? 0 : state.navWidth) + 16;
    const x = Math.max(8, Math.min(point?.x ?? start, window.innerWidth - width - 8));
    const y = Math.max(48, Math.min(point?.y ?? window.innerHeight - height - 16, window.innerHeight - height - 8));
    return { left: x, top: y, right: "auto", bottom: "auto" } as const;
  })();

  const onHeaderPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!state.chatFloating || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const rect = pane.current!.getBoundingClientRect();
    event.preventDefault();
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, release: holdTextSelection() };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onHeaderPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    setPoint({ x: current.left + event.clientX - current.x, y: current.top + event.clientY - current.y });
  };
  // A pane that goes away mid-drag must not leave the whole app unselectable.
  useEffect(() => () => drag.current?.release(), []);
  const endDrag = () => {
    drag.current?.release();
    drag.current = null;
  };

  if (!chat) return <section id="dx-conversation" data-ui-scope="officedex" ref={pane} />;

  return (
    <section id="dx-conversation" data-ui-scope="officedex" ref={pane} style={floatingStyle} aria-label={title}>
      <div
        className="dx-pane-top"
        title={state.chatFloating ? t("dx.chat.dragToMove") : undefined}
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <h2 className="dx-conversation-title dx-ellipsis" title={title}>
          {title}
        </h2>
        <button
          type="button"
          className={assets.length > 0 ? "dx-ib dx-ib-has-badge" : "dx-ib"}
          aria-label={t("dx.assets.title")}
          title={t("dx.assets.title")}
          aria-pressed={state.panel === "assets"}
          data-act="toggle-assets"
          onClick={() => {
            const next = state.panel === "assets" ? "chat" : "assets";
            dispatch({ type: "set-panel", panel: next });
            logShellEvent("conversation_view_changed", { type: next });
          }}
        >
          <Icon name="Folder" />
          {assets.length > 0 ? (
            <span className="dx-ib-badge" aria-hidden="true">
              {assets.length > 99 ? "99+" : assets.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="dx-ib"
          aria-label={t(state.chatFloating ? "dx.chat.dock" : "dx.chat.float")}
          title={t(state.chatFloating ? "dx.chat.dock" : "dx.chat.float")}
          aria-pressed={state.chatFloating}
          data-act="toggle-chat-display"
          onClick={() => dispatch({ type: "toggle-chat-display" })}
        >
          {/* 1.0.12 UI-12: four corners to float, two stacked windows to dock again. */}
          <Icon name={state.chatFloating ? "WindowRestore" : "WindowMaximize"} />
        </button>
      </div>

      <div
        className={showTimeline ? "dx-chat-scroll dx-has-timeline" : "dx-chat-scroll"}
        ref={scroller}
        onScroll={onScroll}
        // The reader moved: a position still waiting to be restored is theirs to drop.
        onWheel={() => (pendingRestore.current = null)}
        onPointerDown={() => (pendingRestore.current = null)}
      >
        {state.panel === "assets" ? (
          <CompactAssets />
        ) : task && (imageTask || runsList.length > 0 || task.messages.length > 0) ? (
          <>
            {!imageTask && (() => {
              const pendingIds = new Set(agent.hostQueue ? task.queued?.map(message => message.id) : []);
              const turnItems = interleaveTranscript(task.messages.filter(message => !pendingIds.has(message.id)), runsList);
              return turnItems.map((entry) => {
                if (entry.kind === "run") {
                  return <AgentRun key={entry.run.id} task={agent.hostQueue ? { ...entry.run, queued: undefined } : entry.run} agent={agent}
                    onPasteSource={() => composer.current?.querySelector<HTMLTextAreaElement>("textarea[data-draft]")?.focus()} />;
                }
                const { message, previousUser, pairedRun, precededByRun } = entry;
                return (
                  <Message
                    key={message.id}
                    message={message}
                    highlighted={highlightedTurnId === message.id}
                    hideAuthor={precededByRun}
                    onRegenerate={
                      message.role !== "user" && !agent.busy && (pairedRun || previousUser?.text)
                        ? () => {
                            if (pairedRun && !pairedRun.batch && !pairedRun.recovery) {
                              void agent.retry(pairedRun.id);
                              return;
                            }
                            if (previousUser?.text) {
                              void agent.send({
                                text: previousUser.text,
                                folderId: chat.folderId,
                                attachments: [],
                                activeFileId: state.activeFileId,
                                mentions: [],
                                ...(previousUser.reference ? { reference: previousUser.reference } : {}),
                              });
                            }
                          }
                        : undefined
                    }
                  />
                );
              });
            })()}
            {imageTask ? <ImageTranscript agent={agent} highlightedTurnId={highlightedTurnId} /> : null}
          </>
        ) : (
          <div className="dx-message">
            <div className="dx-author">
              <DexFace variant="tiny" />
              {t("settings.about.productName")}
            </div>
            {t("dx.chat.greeting")}
          </div>
        )}
      </div>

      {showTimeline ? (
        <ConversationTimeline
          turns={timelineTurns}
          activeTurnId={activeTurnId}
          bookmarkedIds={bookmarkedIds}
          viewportTop={viewport.top}
          viewportHeight={viewport.height}
          reduceMotion={reduceMotion}
          onJump={handleTimelineJump}
          onToggleBookmark={handleToggleBookmark}
        />
      ) : null}

      {state.panel === "chat" ? (
      <div className="dx-chat-composer-wrap" ref={composer}>
        {behind || scrolledUp ? (
          <button
            type="button"
            className={behind ? "dx-agent-jump" : "dx-agent-jump dx-agent-jump-compact"}
            data-act="agent-latest"
            aria-label={behind ? t("dx.chat.latest") : t("dx.chat.scrollToBottom")}
            title={behind ? t("dx.chat.latest") : t("dx.chat.scrollToBottom")}
            onClick={() => {
              const element = scroller.current;
              if (element) {
                if (typeof element.scrollTo === "function") {
                  element.scrollTo({ top: element.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
                } else {
                  element.scrollTop = element.scrollHeight;
                }
              }
              following.current = true;
              setBehind(false);
              setScrolledUp(false);
            }}
          >
            <Icon name="ArrowDown" size={14} />
            {behind ? <span>{t("dx.chat.latest")}</span> : null}
          </button>
        ) : null}
        <Composer
          // A conversation's draft is its own; switching conversations switches drafts.
          key={`${chat.folderId}:${chat.conversationId ?? ""}`}
          draftKey={`${chat.folderId}:${chat.conversationId ?? ""}`}
          placement="task"
          busy={agent.busy}
          task={task}
          queueControls={agent.hostQueue}
          canStop={agent.busy || task?.status === "paused" || (task?.status === "awaiting-review" && Boolean(task.question))}
          imageTask={imageTask}
          onSend={(submission) => agent.send({ ...submission, folderId: chat.folderId })}
          onStop={() => agent.stop(task?.id)}
        />
      </div>
      ) : null}
    </section>
  );
}

/**
 * A message — OD-CHAT §2, "用户消息紧凑气泡".
 *
 * The user's is a bubble that hugs its words: right-aligned, at most 90% wide,
 * 8 × 12 padding, 16px radius. What it quoted sits above the text and what it
 * referred to below, as metadata. The agent's is plain reading text under its
 * name — paragraphs are not boxed.
 */
function Message({
  message,
  highlighted,
  hideAuthor = false,
  onRegenerate,
}: {
  message: AgentMessage;
  highlighted?: boolean;
  hideAuthor?: boolean;
  onRegenerate?: () => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (message.role === "user") {
    return (
      <div
        className={highlighted ? "dx-message dx-user dx-timeline-target" : "dx-message dx-user"}
        data-turn-id={message.id}
      >
        {message.reference?.text ? <blockquote>{message.reference.text}</blockquote> : null}
        {message.text}
        {message.reference ? <p className="dx-metadata">{message.reference.label}</p> : null}
      </div>
    );
  }

  const copyMessage = () => {
    if (!message.text || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(message.text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <div className={hideAuthor ? "dx-message dx-message-continued" : "dx-message"}>
      {!hideAuthor ? (
        <div className="dx-author">
          <DexFace variant="tiny" />
          {t("settings.about.productName")}
        </div>
      ) : null}
      <MarkdownText text={message.text} />
      {message.text ? (
        <div className="dx-message-actions" role="group" aria-label={t("dx.message.actionsAria")}>
          <button
            type="button"
            className="dx-message-action"
            data-act="copy-message"
            aria-label={t(copied ? "dx.message.copied" : "dx.message.copy")}
            title={t(copied ? "dx.message.copied" : "dx.message.copy")}
            onClick={copyMessage}
          >
            <Icon name={copied ? "Check" : "Copy"} size={13} />
            <span>{t(copied ? "dx.message.copied" : "dx.message.copy")}</span>
          </button>
          {onRegenerate ? (
            <button
              type="button"
              className="dx-message-action"
              data-act="regenerate-message"
              aria-label={t("dx.message.regenerate")}
              title={t("dx.message.regenerate")}
              onClick={onRegenerate}
            >
              <Icon name="RotateCcw" size={13} />
              <span>{t("dx.message.regenerate")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type TranscriptItem =
  | { kind: "run"; run: import("../../shared/uiPort").AgentTask }
  | {
      kind: "message";
      message: AgentMessage;
      previousUser?: AgentMessage;
      pairedRun?: import("../../shared/uiPort").AgentTask;
      precededByRun: boolean;
    };

/**
 * Interleaves conversation messages and AgentRun cards chronologically so each
 * turn reads naturally: user prompt → agent activity/artifacts → assistant reply.
 */
function interleaveTranscript(
  messages: readonly AgentMessage[],
  runs: readonly import("../../shared/uiPort").AgentTask[],
): TranscriptItem[] {
  if (runs.length === 0) {
    let lastUser: AgentMessage | undefined;
    return messages.map((message) => {
      if (message.role === "user") {
        lastUser = message;
        return { kind: "message", message, precededByRun: false };
      }
      return { kind: "message", message, previousUser: lastUser, precededByRun: false };
    });
  }

  const userMessages = messages.filter((message) => message.role === "user");
  const runsByUserId = new Map<string, import("../../shared/uiPort").AgentTask[]>();
  const unassigned: import("../../shared/uiPort").AgentTask[] = [];

  for (const run of runs) {
    let targetUserId = run.sourceMessageId;
    if (!targetUserId) {
      const replyIndex = messages.findIndex(
        (message) => message.role !== "user" && message.id.startsWith(`${run.id}:`),
      );
      if (replyIndex > 0) {
        const priorUser = [...messages.slice(0, replyIndex)].reverse().find((m) => m.role === "user");
        targetUserId = priorUser?.id;
      }
    }
    if (!targetUserId && run.startedAt !== undefined && userMessages.length > 0) {
      const priorUser = [...userMessages].reverse().find((m) => m.createdAt <= run.startedAt!);
      targetUserId = priorUser?.id;
    }
    if (targetUserId && userMessages.some((m) => m.id === targetUserId)) {
      const list = runsByUserId.get(targetUserId) ?? [];
      list.push(run);
      runsByUserId.set(targetUserId, list);
    } else {
      unassigned.push(run);
    }
  }

  // If a conversation has user messages and unassigned runs (e.g., synthetic fixtures),
  // pair 1:1 when counts match, otherwise attach to the latest user turn.
  if (unassigned.length > 0 && userMessages.length > 0) {
    if (unassigned.length === userMessages.length && runsByUserId.size === 0) {
      userMessages.forEach((user, index) => {
        runsByUserId.set(user.id, [unassigned[index]]);
      });
      unassigned.length = 0;
    } else {
      const lastUserId = userMessages[userMessages.length - 1].id;
      const list = runsByUserId.get(lastUserId) ?? [];
      list.push(...unassigned);
      runsByUserId.set(lastUserId, list);
      unassigned.length = 0;
    }
  }

  const items: TranscriptItem[] = [];
  let currentUser: AgentMessage | undefined;
  let currentRun: import("../../shared/uiPort").AgentTask | undefined;
  let justRenderedRun = false;

  for (const message of messages) {
    if (message.role === "user") {
      currentUser = message;
      currentRun = undefined;
      justRenderedRun = false;
      items.push({ kind: "message", message, precededByRun: false });
      const pairedRuns = runsByUserId.get(message.id);
      if (pairedRuns?.length) {
        for (const run of pairedRuns) {
          items.push({ kind: "run", run });
          currentRun = run;
          justRenderedRun = true;
        }
      }
    } else {
      items.push({
        kind: "message",
        message,
        previousUser: currentUser,
        pairedRun: currentRun,
        precededByRun: justRenderedRun,
      });
      justRenderedRun = false;
    }
  }

  for (const run of unassigned) {
    items.push({ kind: "run", run });
  }

  return items;
}
