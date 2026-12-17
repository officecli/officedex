import { useEffect, type RefObject } from "react";

export const SCROLLBAR_IDLE_MS = 1000;
export const SCROLLBAR_FADE_MS = 300;
const SCROLLBAR_HOTZONE_PX = 16;

const HIDDEN_SCROLLBAR_SELECTOR =
  ".dx-document-tabs, .dx-draft-tabs, .shell-sheet-stage-tabs, .dx-live-stage-slide-bar";

interface OverflowAxes {
  x: boolean;
  y: boolean;
}

interface ScrollerRecord {
  idleTimer: number | null;
  fadeTimer: number | null;
}

function isScrollableKeyword(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function isExcluded(el: HTMLElement): boolean {
  return Boolean(el.closest("[data-canvas-host]")) || el.matches(HIDDEN_SCROLLBAR_SELECTOR);
}

function hasRawOverflow(el: HTMLElement): OverflowAxes {
  return {
    x: el.scrollWidth > el.clientWidth + 1,
    y: el.scrollHeight > el.clientHeight + 1,
  };
}

function overflowingAxes(el: HTMLElement): OverflowAxes {
  const raw = hasRawOverflow(el);
  if (!raw.x && !raw.y) return raw;
  const style = window.getComputedStyle(el);
  if (style.scrollbarWidth === "none") return { x: false, y: false };
  return {
    x: raw.x && isScrollableKeyword(style.overflowX),
    y: raw.y && isScrollableKeyword(style.overflowY),
  };
}

function findNearestScroller(start: EventTarget | null, root: HTMLElement): { el: HTMLElement; axes: OverflowAxes } | null {
  let node = start instanceof HTMLElement ? start : start instanceof Node ? start.parentElement : null;
  if (!node || node.closest("[data-canvas-host]")) return null;
  while (node && root.contains(node)) {
    if (!node.matches(HIDDEN_SCROLLBAR_SELECTOR)) {
      const axes = overflowingAxes(node);
      if (axes.x || axes.y) return { el: node, axes };
    }
    if (node === root) break;
    node = node.parentElement;
  }
  return null;
}

function isInsideRect(rect: DOMRect, clientX: number, clientY: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  );
}

function isInScrollbarHotzone(
  el: HTMLElement,
  clientX: number,
  clientY: number,
  axes: OverflowAxes,
): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const rtl = window.getComputedStyle(el).direction === "rtl";
  const inVertical =
    axes.y &&
    clientY >= rect.top &&
    clientY <= rect.bottom &&
    (rtl
      ? clientX >= rect.left - 2 && clientX <= rect.left + SCROLLBAR_HOTZONE_PX
      : clientX >= rect.right - SCROLLBAR_HOTZONE_PX && clientX <= rect.right + 2);
  const inHorizontal =
    axes.x &&
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.bottom - SCROLLBAR_HOTZONE_PX &&
    clientY <= rect.bottom + 2;
  return inVertical || inHorizontal;
}

function isOnNativeScrollbarTrack(
  el: HTMLElement,
  clientX: number,
  clientY: number,
  axes: OverflowAxes,
): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const rtl = window.getComputedStyle(el).direction === "rtl";
  const onVertical =
    axes.y &&
    clientY >= rect.top &&
    clientY <= rect.bottom &&
    (rtl
      ? clientX >= rect.left && clientX <= rect.left + (rect.width - el.clientWidth)
      : clientX >= rect.left + el.clientWidth && clientX <= rect.right);
  const onHorizontal =
    axes.x &&
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top + el.clientHeight &&
    clientY <= rect.bottom;
  return onVertical || onHorizontal;
}

export function useShellScrollbars(shell: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = shell.current;
    if (!root) return;

    const records = new Map<HTMLElement, ScrollerRecord>();
    let hovered: HTMLElement | null = null;
    let inHotzone = false;
    let dragging: HTMLElement | null = null;
    let lastPointerX = Number.NaN;
    let lastPointerY = Number.NaN;

    const getRecord = (el: HTMLElement): ScrollerRecord => {
      let record = records.get(el);
      if (!record) {
        record = { idleTimer: null, fadeTimer: null };
        records.set(el, record);
      }
      return record;
    };

    const clearTimers = (record: ScrollerRecord) => {
      if (record.idleTimer !== null) {
        window.clearTimeout(record.idleTimer);
        record.idleTimer = null;
      }
      if (record.fadeTimer !== null) {
        window.clearTimeout(record.fadeTimer);
        record.fadeTimer = null;
      }
    };

    const removeRecord = (el: HTMLElement) => {
      const record = records.get(el);
      if (record) {
        clearTimers(record);
        records.delete(el);
      }
      delete el.dataset.scrollbar;
    };

    const show = (el: HTMLElement, hold: boolean) => {
      const record = getRecord(el);
      clearTimers(record);
      el.dataset.scrollbar = "visible";
      if (!hold) {
        record.idleTimer = window.setTimeout(() => {
          record.idleTimer = null;
          startFade(el);
        }, SCROLLBAR_IDLE_MS);
      }
    };

    const startFade = (el: HTMLElement) => {
      if (el === dragging || (el === hovered && inHotzone)) {
        show(el, true);
        return;
      }
      const record = records.get(el);
      if (!record) {
        delete el.dataset.scrollbar;
        return;
      }
      if (el.dataset.scrollbar === "fading" && record.fadeTimer !== null) return;
      clearTimers(record);
      if (el.dataset.scrollbar !== "visible") {
        removeRecord(el);
        return;
      }
      el.dataset.scrollbar = "fading";
      record.fadeTimer = window.setTimeout(() => {
        removeRecord(el);
      }, SCROLLBAR_FADE_MS);
    };

    const onScroll = ({ target }: Event) => {
      if (!(target instanceof HTMLElement) || isExcluded(target)) return;
      if (target === root) {
        const raw = hasRawOverflow(root);
        if (!raw.x && !raw.y) return;
      }
      if (window.getComputedStyle(target).scrollbarWidth === "none") return;
      const hold = target === dragging || (target === hovered && inHotzone);
      show(target, hold);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (
        event.clientX === lastPointerX &&
        event.clientY === lastPointerY &&
        hovered?.isConnected
      ) {
        return;
      }
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;

      const found = findNearestScroller(event.target, root);
      const next = found?.el ?? null;

      if (hovered && hovered !== next) {
        const previous = hovered;
        hovered = null;
        inHotzone = false;
        if (previous !== dragging) startFade(previous);
      }

      if (next && found) {
        hovered = next;
        inHotzone = isInScrollbarHotzone(next, event.clientX, event.clientY, found.axes);
        show(next, inHotzone || dragging === next);
      }
    };

    const onPointerOut = (event: PointerEvent) => {
      if (!hovered || hovered === dragging) return;
      if (!(event.target instanceof Node) || !hovered.contains(event.target)) return;
      const related = event.relatedTarget;
      if (related instanceof Node && hovered.contains(related)) return;
      if (
        related === null &&
        isInScrollbarHotzone(hovered, event.clientX, event.clientY, overflowingAxes(hovered))
      ) {
        return;
      }
      const previous = hovered;
      hovered = null;
      inHotzone = false;
      lastPointerX = Number.NaN;
      lastPointerY = Number.NaN;
      startFade(previous);
    };

    const onPointerLeave = () => {
      if (!hovered) return;
      const previous = hovered;
      hovered = null;
      inHotzone = false;
      lastPointerX = Number.NaN;
      lastPointerY = Number.NaN;
      if (previous !== dragging) startFade(previous);
    };

    const onTrackDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const found = findNearestScroller(event.target, root);
      if (!found) return;
      const onScrollbar =
        isOnNativeScrollbarTrack(found.el, event.clientX, event.clientY, found.axes) ||
        isInScrollbarHotzone(found.el, event.clientX, event.clientY, found.axes);
      if (!onScrollbar) return;
      dragging = found.el;
      hovered = found.el;
      inHotzone = true;
      show(found.el, true);
    };

    const onDragEnd = (event: Event) => {
      if (!dragging) return;
      const el = dragging;
      dragging = null;
      const axes = overflowingAxes(el);

      if (event instanceof MouseEvent && (axes.x || axes.y)) {
        const x = event.clientX;
        const y = event.clientY;
        if (isInScrollbarHotzone(el, x, y, axes)) {
          hovered = el;
          inHotzone = true;
          show(el, true);
          return;
        }
        if (isInsideRect(el.getBoundingClientRect(), x, y)) {
          hovered = el;
          inHotzone = false;
          show(el, false);
          return;
        }
      }

      if (hovered === el) {
        hovered = null;
        inHotzone = false;
      }
      startFade(el);
    };

    const onWindowBlur = () => {
      dragging = null;
      hovered = null;
      inHotzone = false;
      lastPointerX = Number.NaN;
      lastPointerY = Number.NaN;
      for (const el of [...records.keys()]) startFade(el);
    };

    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
    root.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    root.addEventListener("pointerout", onPointerOut, { capture: true, passive: true });
    root.addEventListener("pointerleave", onPointerLeave, { passive: true });
    root.addEventListener("mousedown", onTrackDown, { capture: true, passive: true });
    root.addEventListener("pointerdown", onTrackDown, { capture: true, passive: true });
    window.addEventListener("mouseup", onDragEnd, { capture: true, passive: true });
    window.addEventListener("pointerup", onDragEnd, { capture: true, passive: true });
    window.addEventListener("pointercancel", onDragEnd, { capture: true, passive: true });
    window.addEventListener("blur", onWindowBlur);

    return () => {
      root.removeEventListener("scroll", onScroll, true);
      root.removeEventListener("pointermove", onPointerMove, true);
      root.removeEventListener("pointerout", onPointerOut, true);
      root.removeEventListener("pointerleave", onPointerLeave);
      root.removeEventListener("mousedown", onTrackDown, true);
      root.removeEventListener("pointerdown", onTrackDown, true);
      window.removeEventListener("mouseup", onDragEnd, true);
      window.removeEventListener("pointerup", onDragEnd, true);
      window.removeEventListener("pointercancel", onDragEnd, true);
      window.removeEventListener("blur", onWindowBlur);
      for (const el of [...records.keys()]) removeRecord(el);
    };
  }, [shell]);
}
