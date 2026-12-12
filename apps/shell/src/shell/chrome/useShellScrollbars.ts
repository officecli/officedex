import { useEffect, type RefObject } from "react";

export function useShellScrollbars(shell: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = shell.current;
    if (!root) return;
    const timers = new Map<HTMLElement, number>();

    const onScroll = ({ target }: Event) => {
      if (!(target instanceof HTMLElement) || target.closest("[data-canvas-host]")) return;
      if (target === root && root.scrollHeight <= root.clientHeight && root.scrollWidth <= root.clientWidth) return;

      const previous = timers.get(target);
      if (previous === undefined) target.dataset.scrolling = "true";
      else window.clearTimeout(previous);
      timers.set(target, window.setTimeout(() => {
        delete target.dataset.scrolling;
        timers.delete(target);
      }, 800));
    };

    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll, true);
      for (const [target, timer] of timers) {
        window.clearTimeout(timer);
        delete target.dataset.scrolling;
      }
    };
  }, [shell]);
}
