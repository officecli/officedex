import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { useAgent } from "../agent/AgentContext";
import { Composer } from "../composer/Composer";
import { usePaneMotion } from "../chrome/usePaneMotion";
import { Icon } from "../kit/Icon";
import { ImageTranscript } from "../image/ImageTranscript";
import { useImageSeries } from "../image/useImageSeries";
import { logShellEvent } from "../port/shellLog";
import { useProjectAssets } from "../pages/AssetsPage";
import { RestartUpdatePill } from "../chrome/RestartUpdatePill";
import { useShell } from "../state/ShellContext";
import { AgentTurn } from "./AgentTurn";
import { ApprovalDock } from "./ApprovalDock";
import { buildTaskTurns } from "./buildTurns";
import { CompactAssets } from "./CompactAssets";
import { ConversationTimeline, type TimelineJumpOptions } from "./ConversationTimeline";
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
 * the Assets switch. There are no Chat / Assets
 * tabs and no count: the folder button is pressed for Assets and released for
 * Chat. The project's name is not repeated here.
 *
 * The composer is fixed to the bottom and the messages scroll above it. New
 * content is followed only while the view is already at the bottom; someone
 * reading further up is left where they are, with "Latest update" to come back.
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

export function ConversationPane({ showUpdatePill = false, dormant = false, reduceMotion = false, resizing = false }: {
  showUpdatePill?: boolean;
  dormant?: boolean;
  reduceMotion?: boolean;
  resizing?: boolean;
} = {}) {
  const t = useT();
  const { state, dispatch, currentChat, chatMeta, setChatWorkspace, toggleChatBookmark, activeFile, scope } = useShell();
  const agent = useAgent();
  const assets = useProjectAssets();
  const { motion, onAnimationEnd } = usePaneMotion(dormant, reduceMotion || resizing);
  const pane = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [behind, setBehind] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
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
  const draftKey = chat ? `${chat.folderId}:${chat.conversationId ?? ""}` : activeFile?.id ?? "";
  const key = `${draftKey}:${state.panel}`;
  const task = agent.task;
  const imageTask = task?.documentType === "img";
  const imageSeries = useImageSeries(imageTask ? task : null);
  const title = currentChat?.name ?? state.pendingChatName ?? task?.title ?? activeFile?.name ?? t("dx.chat.untitled");

  const turns = useMemo(() => imageTask ? [] : buildTaskTurns(task, Boolean(agent.hostQueue)), [task, imageTask, agent.hostQueue]);

  const timelineTurns = useMemo(
    () =>
      state.panel === "chat"
        ? deriveTimelineTurns({ task, turns, imageSeries: imageTask ? imageSeries : null, t })
        : [],
    [state.panel, task, turns, imageTask, imageSeries, t],
  );
  const showTimeline = state.panel === "chat" && timelineTurns.length >= 2;

  const conversationId = scope.kind === "conversation" ? scope.conversationId : null;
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
    const visibleHeight = Math.max(0, element.clientHeight - (composer.current?.offsetHeight ?? 0));
    const index = findActiveTurnIndex(
      element.scrollTop,
      visibleHeight || element.clientHeight,
      element.scrollHeight,
      anchors,
    );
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

  useLayoutEffect(
    () => () => {
      if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
      if (scrollSpyRaf.current !== null) window.cancelAnimationFrame(scrollSpyRaf.current);
      scrollSpyRaf.current = null;
      pulseTimer.current = null;
    },
    [dormant],
  );

  // Keep the scroll bottom inset synchronized with the floating composer's live
  // height (multi-line draft, attachments, queued prompt, ApprovalDock).
  useLayoutEffect(() => {
    if (dormant) return;
    const paneEl = pane.current;
    const composerEl = state.panel === "chat" ? composer.current : null;
    if (!paneEl) return;
    if (!composerEl) {
      paneEl.style.removeProperty("--dx-chat-composer-inset");
      return;
    }
    let lastHeight = 0;
    const syncInset = () => {
      const next = Math.round(composerEl.offsetHeight);
      if (next <= 0 || next === lastHeight) return;
      const grew = lastHeight > 0 && next > lastHeight;
      lastHeight = next;
      paneEl.style.setProperty("--dx-chat-composer-inset", `${next}px`);
      if (grew && following.current && scroller.current) {
        scroller.current.scrollTop = scroller.current.scrollHeight;
      }
    };
    syncInset();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncInset) : null;
    observer?.observe(composerEl);
    window.addEventListener("resize", syncInset);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncInset);
    };
  }, [state.panel, key, dormant]);

  // Measure the scroll viewport inside `#dx-conversation` so the timeline rail
  // stays strictly between the header and the dynamic-height floating composer.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (dormant || !element || !showTimeline) return;
    const measure = () => {
      const top = element.offsetTop || 40;
      const composerHeight = composer.current?.offsetHeight ?? 0;
      const height = Math.max(0, element.clientHeight - composerHeight);
      if (height <= 0) return;
      setViewport((current) => (current.top === top && current.height === height ? current : { top, height }));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    if (composer.current) observer?.observe(composer.current);
    if (pane.current) observer?.observe(pane.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [showTimeline, key, state.chatWidth, dormant]);

  useLayoutEffect(() => {
    if (dormant) return;
    if (!showTimeline) {
      setActiveTurnId(null);
      return;
    }
    syncActiveTurn();
  }, [showTimeline, timelineTurns, key, syncActiveTurn, dormant]);

  const persisted = conversationId ? chatMeta[conversationId]?.workspace : undefined;
  const persistedRef = useRef(persisted);
  persistedRef.current = persisted;

  // Restore where this conversation was left; remember where the last one was.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (dormant || !element) return;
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
  }, [key, dormant]);

  // A task update: follow it, or say there is something new below.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (dormant || !element || state.panel !== "chat") return;
    const target = pendingRestore.current;
    if (target !== null) {
      element.scrollTop = target;
      if (element.scrollTop >= target - 1) pendingRestore.current = null;
      return;
    }
    if (following.current) element.scrollTop = element.scrollHeight;
    else setBehind(true);
  }, [task, state.panel, dormant]);

  const onScroll = () => {
    if (dormant) return;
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

  return (
    <section id="dx-conversation" data-ui-scope="officedex" data-local-chat={chat ? undefined : ""}
      inert={dormant || undefined} aria-hidden={dormant || undefined}
      data-chat-motion={motion} onAnimationEnd={onAnimationEnd}
      ref={pane} aria-label={title}>
      <div className="dx-pane-top">
        <h2 className="dx-conversation-title dx-ellipsis" title={title}>
          {title}
        </h2>
        {chat && <button
          type="button"
          className={assets.length > 0 ? "dx-ib dx-ib-has-badge" : "dx-ib"}
          aria-label={t("dx.assets.title")}
          data-tooltip={state.panel === "assets" ? t("dx.assets.backToChat") : `${t("dx.assets.title")} (${assets.length})`}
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
        </button>}
        {showUpdatePill && <RestartUpdatePill />}
      </div>

      <div
        className={showTimeline ? "dx-chat-scroll dx-has-timeline" : "dx-chat-scroll"}
        data-has-composer={state.panel === "chat" ? "true" : undefined}
        ref={scroller}
        onScroll={onScroll}
        // The reader moved: a position still waiting to be restored is theirs to drop.
        onWheel={() => (pendingRestore.current = null)}
        onPointerDown={() => (pendingRestore.current = null)}
      >
        {state.panel === "assets" ? (
          <CompactAssets />
        ) : imageTask ? (
          <ImageTranscript agent={agent} highlightedTurnId={highlightedTurnId} />
        ) : turns.length ? (
          turns.map(turn => <AgentTurn key={turn.id} turn={turn} agent={agent} highlighted={highlightedTurnId === turn.id}
            onPasteSource={() => composer.current?.querySelector<HTMLElement>("[data-draft]")?.focus()} />)
        ) : (
          <div className="dx-message">{t("dx.chat.greeting")}</div>
        )}
      </div>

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
        {!dormant && <ApprovalDock task={task} agent={agent} panel={pane} />}
        <Composer
          // A conversation's draft is its own; switching conversations switches drafts.
          key={draftKey}
          dormant={dormant}
          draftKey={draftKey}
          placement={chat ? "task" : "floating"}
          busy={agent.busy}
          task={task}
          queueControls={agent.hostQueue}
          canStop={agent.busy || task?.status === "paused" || (task?.status === "awaiting-review" && Boolean(task.question))}
          imageTask={imageTask}
          onSend={agent.send}
          onStop={() => agent.stop(task?.id)}
        />
      </div>
      ) : null}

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
    </section>
  );
}
