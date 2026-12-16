import { useLayoutEffect, useRef, useState, type AnimationEvent } from "react";

/** The grid snaps to its final size; only the pane animates, never on mount. */
export function usePaneMotion(collapsed: boolean, disabled: boolean) {
  const previous = useRef(collapsed);
  const [motion, setMotion] = useState<"opening" | "closing">();
  useLayoutEffect(() => {
    const changed = previous.current !== collapsed;
    previous.current = collapsed;
    if (!changed || disabled || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setMotion(undefined);
      return;
    }
    setMotion(collapsed ? "closing" : "opening");
    // A hidden window or a cancelled animation may not deliver animationend.
    const timer = window.setTimeout(() => setMotion(undefined), collapsed ? 170 : 185);
    return () => window.clearTimeout(timer);
  }, [collapsed, disabled]);

  function onAnimationEnd(event: AnimationEvent) {
    if (event.target === event.currentTarget) setMotion(undefined);
  }
  return { motion, onAnimationEnd };
}
