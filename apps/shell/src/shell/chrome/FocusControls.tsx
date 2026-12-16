import { Maximize, Minimize } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import { useShell } from "../state/ShellContext";

export const FULL_VIEW_SHORTCUT = "Shift+Meta+F Control+Shift+F";

export function FocusControls() {
  const t = useT();
  const { state, dispatch } = useShell();
  const full = state.chatMode === "focus";
  const label = t(full ? "dx.focus.exitFullView" : "dx.focus.enterFullView");
  const band = useRef<HTMLDivElement>(null);

  // Measure the untransformed band, not the button's animated press scale.
  useLayoutEffect(() => {
    const element = band.current;
    const workspace = element?.parentElement;
    if (!full || !element || !workspace) return;
    const sync = () => workspace.style.setProperty("--dx-full-view-width", `${element.offsetWidth}px`);
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      workspace.style.removeProperty("--dx-full-view-width");
    };
  }, [full, label]);

  return (
    <div id="dx-focus-controls" ref={band} data-ui-scope="officedex">
      <button type="button" data-act="toggle-focus" data-tooltip={label} aria-label={label}
        aria-keyshortcuts={FULL_VIEW_SHORTCUT}
        onClick={() => dispatch({ type: "toggle-focus", narrow: window.innerWidth <= 960 })}>
        {full ? <><Minimize size={15} strokeWidth={1.5} aria-hidden="true" />{label}</>
          : <Maximize size={17} strokeWidth={1.5} aria-hidden="true" />}
      </button>
    </div>
  );
}
