import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { useT } from "@officedex/ui-shared/i18n";
import { FileIcon } from "../kit/Icon";
import { NEW_GROUPS, type NewType } from "../pages/fileRows";

/**
 * Local's anchored picker for blank Office files and the image creator.
 *
 * 360px wide with 24px padding, three columns, 32px icons over 14/20 labels.
 * It opens to the right of the New button and keeps 8px from every window
 * edge, scrolling inside itself when the window is short. No backdrop: a press
 * outside, Escape, moving focus away or choosing something closes it, and
 * Escape hands focus back to New. Blank space between the groups is part of
 * the picker, not "outside".
 *
 */
function anchorKeyboardFocused(anchor: HTMLElement): boolean {
  try {
    return anchor.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function NewPopover({
  anchor,
  onClose,
  onCreate,
}: {
  anchor: HTMLElement;
  onClose: (focusAnchor: boolean) => void;
  onCreate: (type: NewType) => void;
}) {
  const t = useT();
  const panel = useRef<HTMLElement>(null);
  const [keyboardNav, setKeyboardNav] = useState(() => anchorKeyboardFocused(anchor));

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const place = () => {
      const rect = anchor.isConnected ? anchor.getBoundingClientRect() : null;
      const left = rect?.left ?? 8;
      const top = (rect?.bottom ?? 40) + 6;
      element.style.left = `${Math.max(8, Math.min(left, window.innerWidth - element.offsetWidth - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(top, window.innerHeight - element.offsetHeight - 8))}px`;
    };
    place();
    element.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);

  useEffect(() => {
    const outside = (target: EventTarget | null) =>
      !(target instanceof Node && (panel.current?.contains(target) || anchor.contains(target)));
    const onPointerDown = (event: PointerEvent) => {
      if (outside(event.target)) onClose(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (outside(event.target)) onClose(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose(true);
    };
    const onBlur = () => onClose(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [anchor, onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Tab") {
      setKeyboardNav(true);
      return;
    }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 3, ArrowUp: -3 }[event.key];
    if (step === undefined && event.key !== "Home" && event.key !== "End") return;
    const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    setKeyboardNav(true);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : index + (step ?? 0);
    buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
  };

  const host = typeof document === "undefined" ? null : document.getElementById("dx-layers");
  if (!host) return null;

  return createPortal(
    <section
      ref={panel}
      id="dx-new-popover"
      className="dx-new-popover"
      role="dialog"
      aria-modal="false"
      aria-label={t("dx.sidebar.createFile")}
      data-keyboard-nav={keyboardNav ? "true" : undefined}
      onKeyDown={onKeyDown}
      onPointerMove={() => {
        if (keyboardNav) setKeyboardNav(false);
      }}
    >
      <div>
        {NEW_GROUPS.map((group, index) => (
          <section key={group.id} aria-labelledby={`dx-new-group-${index}`}>
            <h3 id={`dx-new-group-${index}`}>{t(group.labelKey)}</h3>
            <div className="dx-new-type-grid">
              {group.types.map((type) => (
                <button key={type} type="button" data-act="create-local" data-id={type} title={t(`dx.type.${type}`)} onClick={() => onCreate(type)}>
                  <FileIcon ext={type} size={32} />
                  <span>{t(`dx.type.${type}`)}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </section>,
    host,
  );
}
