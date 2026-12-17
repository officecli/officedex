import { useEffect, type RefObject } from "react";

const OVERFLOW_EPSILON = 1;

export function syncHorizontalOverflow(el: HTMLElement) {
  const maxScroll = el.scrollWidth - el.clientWidth;
  const overflows = maxScroll > OVERFLOW_EPSILON;
  if (overflows && el.scrollLeft > OVERFLOW_EPSILON) {
    el.dataset.overflowLeft = "true";
  } else {
    delete el.dataset.overflowLeft;
  }
  if (overflows && el.scrollLeft < maxScroll - OVERFLOW_EPSILON) {
    el.dataset.overflowRight = "true";
  } else {
    delete el.dataset.overflowRight;
  }
}

/**
 * Keeps a hidden-scrollbar horizontal strip readable and easy to navigate:
 * - sets `data-overflow-left` / `data-overflow-right` for edge fade masks
 * - translates vertical mouse-wheel deltas into horizontal scrollLeft movement
 *   while leaving native horizontal trackpad swipes untouched.
 */
export function useHorizontalStripScroll(
  ref: RefObject<HTMLElement | null>,
  syncKey: string | number,
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const sync = () => syncHorizontalOverflow(el);
    sync();
    const frame = requestAnimationFrame(sync);

    const onWheel = (event: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= OVERFLOW_EPSILON) return;
      if (event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const delta =
        event.deltaMode === 1
          ? event.deltaY * 16
          : event.deltaMode === 2
            ? event.deltaY * el.clientWidth
            : event.deltaY;
      const next = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta));
      if (next === el.scrollLeft) return;
      event.preventDefault();
      el.scrollLeft = next;
      sync();
    };

    el.addEventListener("scroll", sync, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(sync);
      observer.observe(el);
    }

    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("scroll", sync);
      el.removeEventListener("wheel", onWheel);
      observer?.disconnect();
    };
  }, [ref, syncKey]);
}
