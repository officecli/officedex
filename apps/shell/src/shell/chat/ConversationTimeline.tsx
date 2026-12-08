import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { holdTextSelection } from "../kit/dragSelection";
import { Icon } from "../kit/Icon";
import {
  RAIL_EDGE_PADDING,
  computeRailMetrics,
  computeTrackPanOffset,
  tickWidthFor,
  type TimelineTurn,
} from "./timelineTurns";

/** Pointer movement past this threshold switches a rail press into live scrub. */
const SCRUB_THRESHOLD = 4;
/** Grace period so moving from a tick into the preview card does not close it. */
const CLOSE_DELAY_MS = 140;
/** Padding between the floating preview card and the scroll viewport edges. */
const CARD_EDGE_INSET = 8;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface TimelineJumpOptions {
  instant?: boolean;
  pulse?: boolean;
}

/**
 * Left-edge conversation timeline rail with fisheye magnification, live
 * hover/scrub preview card, and per-turn bookmarks.
 */
export function ConversationTimeline({
  turns,
  activeTurnId,
  bookmarkedIds,
  viewportTop,
  viewportHeight,
  reduceMotion,
  onJump,
  onToggleBookmark,
}: {
  turns: readonly TimelineTurn[];
  activeTurnId: string | null;
  bookmarkedIds: ReadonlySet<string>;
  viewportTop: number;
  viewportHeight: number;
  reduceMotion: boolean;
  onJump: (turnId: string, options?: TimelineJumpOptions) => void;
  onToggleBookmark: (turnId: string) => void;
}) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const scrub = useRef<{
    id: number;
    startY: number;
    moved: boolean;
    lastIndex: number;
    release: () => void;
  } | null>(null);

  const [pointerIndex, setPointerIndex] = useState<number | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [cardHeight, setCardHeight] = useState(104);

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearCloseTimer();
    setPointerIndex(null);
    setHoveredIndex(null);
  }, [clearCloseTimer]);

  const scheduleDismiss = useCallback(() => {
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setPointerIndex(null);
      setHoveredIndex(null);
    }, CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  // Clean up timers and selection locks if the conversation unmounts mid-gesture.
  useEffect(
    () => () => {
      clearCloseTimer();
      scrub.current?.release();
      scrub.current = null;
    },
    [clearCloseTimer],
  );

  // Keep hover index valid if turns shrink or conversation switches.
  useEffect(() => {
    if (hoveredIndex !== null && hoveredIndex >= turns.length) {
      dismiss();
    }
  }, [hoveredIndex, turns.length, dismiss]);

  // Measure the rendered card so vertical clamping stays tight against edges.
  useLayoutEffect(() => {
    const height = cardRef.current?.offsetHeight;
    if (height && height > 0) setCardHeight(height);
  }, [hoveredIndex, turns]);

  if (turns.length < 2) return null;

  const activeIndex = Math.max(
    0,
    activeTurnId ? turns.findIndex((turn) => turn.id === activeTurnId) : turns.length - 1,
  );
  const safeViewportHeight = viewportHeight > 0 ? viewportHeight : 320;
  const metrics = computeRailMetrics(turns.length, safeViewportHeight);
  const railTop = Math.max(RAIL_EDGE_PADDING, Math.round((safeViewportHeight - metrics.visibleHeight) / 2));

  const panOffset = (() => {
    if (!metrics.overflows) return 0;
    if (pointerIndex !== null && turns.length > 1) {
      const progress = clamp(pointerIndex / (turns.length - 1), 0, 1);
      return -Math.round(progress * (metrics.trackHeight - metrics.visibleHeight));
    }
    return computeTrackPanOffset(activeIndex, metrics);
  })();

  const indexFromClientY = (clientY: number): { continuous: number; discrete: number } => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return { continuous: activeIndex, discrete: activeIndex };
    const localY = clamp(clientY - rect.top, 0, rect.height);
    if (metrics.overflows && turns.length > 1) {
      const continuous = (localY / rect.height) * (turns.length - 1);
      return { continuous, discrete: clamp(Math.round(continuous), 0, turns.length - 1) };
    }
    const continuous = clamp(localY / metrics.step - 0.5, 0, turns.length - 1);
    return { continuous, discrete: clamp(Math.round(continuous), 0, turns.length - 1) };
  };

  const onRailPointerEnter = (event: PointerEvent<HTMLElement>) => {
    clearCloseTimer();
    const { continuous, discrete } = indexFromClientY(event.clientY);
    setPointerIndex(continuous);
    setHoveredIndex(discrete);
  };

  const onRailPointerMove = (event: PointerEvent<HTMLElement>) => {
    clearCloseTimer();
    const { continuous, discrete } = indexFromClientY(event.clientY);
    setPointerIndex(continuous);
    setHoveredIndex(discrete);

    const activeScrub = scrub.current;
    if (!activeScrub || activeScrub.id !== event.pointerId) return;
    if (!activeScrub.moved && Math.abs(event.clientY - activeScrub.startY) >= SCRUB_THRESHOLD) {
      activeScrub.moved = true;
      setScrubbing(true);
    }
    if (activeScrub.moved && discrete !== activeScrub.lastIndex) {
      activeScrub.lastIndex = discrete;
      onJump(turns[discrete].id, { instant: true, pulse: false });
    }
  };

  const onRailPointerLeave = () => {
    if (scrub.current) return;
    scheduleDismiss();
  };

  const onRailPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    clearCloseTimer();
    const { continuous, discrete } = indexFromClientY(event.clientY);
    setPointerIndex(continuous);
    setHoveredIndex(discrete);
    suppressClick.current = false;
    scrub.current = {
      id: event.pointerId,
      startY: event.clientY,
      moved: false,
      lastIndex: discrete,
      release: holdTextSelection(),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const finishScrub = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const activeScrub = scrub.current;
    if (!activeScrub || activeScrub.id !== event.pointerId) return;
    activeScrub.release();
    scrub.current = null;
    setScrubbing(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    if (activeScrub.moved) {
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
      if (cancelled) dismiss();
      return;
    }
    if (!cancelled && !(event.target instanceof HTMLElement && event.target.closest("button"))) {
      const { discrete } = indexFromClientY(event.clientY);
      onJump(turns[discrete].id, { instant: reduceMotion, pulse: true });
    }
  };

  const onRootBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && rootRef.current?.contains(event.relatedTarget)) return;
    if (!scrub.current) dismiss();
  };

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      dismiss();
    }
  };

  const hoveredTurn = hoveredIndex !== null ? turns[hoveredIndex] : null;
  const hoveredBookmarked = hoveredTurn ? bookmarkedIds.has(hoveredTurn.id) : false;

  const cardTop = (() => {
    if (hoveredIndex === null) return CARD_EDGE_INSET;
    const anchorY = railTop + panOffset + (hoveredIndex + 0.5) * metrics.step;
    const desired = Math.round(anchorY - cardHeight / 2);
    const maxTop = Math.max(CARD_EDGE_INSET, safeViewportHeight - cardHeight - CARD_EDGE_INSET);
    return clamp(desired, CARD_EDGE_INSET, maxTop);
  })();

  return (
    <div
      ref={rootRef}
      className={scrubbing ? "dx-chat-timeline dx-timeline-scrubbing" : "dx-chat-timeline"}
      style={{ top: viewportTop, height: safeViewportHeight }}
      onBlur={onRootBlur}
      onKeyDown={onRootKeyDown}
    >
      <nav
        ref={railRef}
        className="dx-chat-timeline-rail"
        style={{ top: railTop, height: metrics.visibleHeight }}
        aria-label={t("dx.timeline.aria")}
        onPointerEnter={onRailPointerEnter}
        onPointerMove={onRailPointerMove}
        onPointerLeave={onRailPointerLeave}
        onPointerDown={onRailPointerDown}
        onPointerUp={(event) => finishScrub(event, false)}
        onPointerCancel={(event) => finishScrub(event, true)}
      >
        <div
          className="dx-chat-timeline-track"
          style={{ top: panOffset, height: metrics.trackHeight }}
        >
          {turns.map((turn, index) => {
            const isActive = index === activeIndex;
            const isHovered = index === hoveredIndex;
            const isBookmarked = bookmarkedIds.has(turn.id);
            const width = tickWidthFor(index, {
              pointerIndex,
              hoveredIndex,
              activeIndex,
              reduceMotion,
            });
            const tickClass = [
              "dx-chat-timeline-tick",
              isActive ? "dx-active" : "",
              isHovered ? "dx-hovered" : "",
              isBookmarked ? "dx-bookmarked" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <button
                key={turn.id}
                type="button"
                className={tickClass}
                style={{ height: metrics.step }}
                data-act="timeline-tick"
                data-turn-id={turn.id}
                aria-label={t("dx.timeline.jumpTo", { index: index + 1, title: turn.title })}
                aria-current={isActive ? "location" : undefined}
                onFocus={() => {
                  clearCloseTimer();
                  setHoveredIndex(index);
                  setPointerIndex(index);
                }}
                onClick={() => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onJump(turn.id, { instant: reduceMotion, pulse: true });
                }}
              >
                <span className="dx-chat-timeline-bar" style={{ width }} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </nav>

      {hoveredTurn ? (
        <div
          ref={cardRef}
          className="dx-chat-timeline-card"
          style={{ top: cardTop }}
          role="region"
          aria-label={t("dx.timeline.previewAria")}
          onPointerEnter={clearCloseTimer}
          onPointerLeave={scheduleDismiss}
        >
          <button
            type="button"
            className="dx-chat-timeline-card-body"
            data-act="timeline-jump"
            onClick={() => onJump(hoveredTurn.id, { instant: reduceMotion, pulse: true })}
          >
            <span className="dx-chat-timeline-card-title">{hoveredTurn.title}</span>
            {hoveredTurn.preview ? (
              <span className="dx-chat-timeline-card-preview">{hoveredTurn.preview}</span>
            ) : null}
          </button>
          <button
            type="button"
            className={
              hoveredBookmarked
                ? "dx-ib dx-chat-timeline-bookmark dx-bookmarked"
                : "dx-ib dx-chat-timeline-bookmark"
            }
            data-act="timeline-bookmark"
            aria-pressed={hoveredBookmarked}
            aria-label={t(hoveredBookmarked ? "dx.timeline.removeBookmark" : "dx.timeline.addBookmark")}
            title={t(hoveredBookmarked ? "dx.timeline.removeBookmark" : "dx.timeline.addBookmark")}
            onClick={() => onToggleBookmark(hoveredTurn.id)}
          >
            <Icon name="Bookmark" size={14} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
