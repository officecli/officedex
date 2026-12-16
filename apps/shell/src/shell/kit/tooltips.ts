/**
 * Name tips for controls that carry `data-tooltip` — OD-UI-1.2 §08, §17.
 *
 * Pointer: shown after about 500ms over the control, withdrawn when the
 * pointer leaves, on press, on scroll and on Escape. Keyboard: shown at once on
 * focus, withdrawn on blur. A tip is never the control's accessible name — the
 * control keeps its own `aria-label` — and never holds anything that has to be
 * clicked.
 *
 * One delegated listener set for the whole shell rather than a component per
 * control: the tip is a property of the element under the pointer, and the
 * elements that carry it (the nine Quick start types, the Logo tab) are plain
 * buttons in layouts that must not gain a wrapper.
 */

import { isMacHost } from "../chrome/closeTabShortcut";

const DELAY_MS = 250;
const tipId = "dx-control-tooltip";
const selector = "[data-tooltip],[aria-keyshortcuts],button,[role=button],[role=img][aria-label],i[title]";
const overlayHost = "dialog[open], [popover], .shell-image-viewer, .shell-account, .setup-overlay, .shell-menu, .shell-ig-popover";

export function shortcutKeycap(shortcuts: string, mac = isMacHost()) {
  const chord = shortcuts.split(/\s+/).find(key => key && !key.includes(mac ? "Control+" : "Meta+"));
  if (!chord) return "";
  if (mac) {
    return chord
      .replace("Alt+", "⌥")
      .replace("Shift+", "⇧")
      .replace("Meta+", "⌘")
      .replace("Control+", "⌃")
      .replace("Escape", "Esc");
  }
  return chord.replace("Control+", "Ctrl+").replace("Escape", "Esc");
}

function labelFor(control: HTMLElement, fallbackTitle = "") {
  if (control.dataset.tooltip) return control.dataset.tooltip;
  const title = control.title || fallbackTitle;
  if (control.matches(".dx-ib, .dx-traffic, .dx-source-title-button")) return control.getAttribute("aria-label") || title;
  const text = (control.innerText ?? control.textContent ?? "").trim();
  if (text && !control.hasAttribute("aria-keyshortcuts") && !control.matches("i[title]")) return "";
  return control.getAttribute("aria-label") || title || text;
}

export function mountTooltips(host: HTMLElement): () => void {
  let tip: HTMLDivElement | null = null;
  let target: HTMLElement | null = null;
  let described: HTMLElement | null = null;
  let source: "pointer" | "focus" | null = null;
  let pending: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nativeTitle: string | undefined;
  let pressedTarget: EventTarget | null = null;
  let observer: MutationObserver | null = null;

  const position = (el: HTMLDivElement, control: HTMLElement) => {
    const rect = control.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(rect.left + (rect.width - el.offsetWidth) / 2, window.innerWidth - el.offsetWidth - 8),
    );
    const below = rect.bottom + 8 + el.offsetHeight < window.innerHeight;
    el.style.left = `${left}px`;
    el.style.top = `${below ? rect.bottom + 8 : rect.top - el.offsetHeight - 8}px`;
  };

  const renderContent = (el: HTMLDivElement, control: HTMLElement, fallbackTitle = "") => {
    const text = labelFor(control, fallbackTitle);
    if (!text) return false;
    el.textContent = text;
    const shortcut = control.matches(":disabled,[aria-disabled=true]") ? "" : shortcutKeycap(control.getAttribute("aria-keyshortcuts") ?? "");
    if (shortcut) {
      const kbd = document.createElement("kbd");
      kbd.textContent = shortcut;
      el.append(" ", kbd);
    }
    return true;
  };

  const hide = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = null;
    observer?.disconnect();
    observer = null;
    tip?.remove();
    tip = null;
    if (described) {
      const ids = (described.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(id => id && id !== tipId);
      if (ids.length) described.setAttribute("aria-describedby", ids.join(" "));
      else described.removeAttribute("aria-describedby");
    }
    if (target && nativeTitle && target.title === "") target.title = nativeTitle;
    described = null;
    nativeTitle = undefined;
    target = null;
    source = null;
  };

  const show = (next: HTMLElement, mode: "pointer" | "focus", owner = next) => {
    if (next === target && owner === described) {
      source = mode;
      if (tip) {
        if (!renderContent(tip, next, nativeTitle)) hide();
        else position(tip, next);
      }
      return;
    }
    hide();
    const text = labelFor(next);
    if (!text) return;
    target = next;
    source = mode;
    tip = document.createElement("div");
    tip.id = tipId;
    tip.setAttribute("role", "tooltip");
    tip.className = "dx-control-tooltip";
    renderContent(tip, next);
    nativeTitle = next.title;
    if (nativeTitle) next.title = "";
    (next.closest(overlayHost) ?? host).append(tip);
    described = owner;
    owner.setAttribute("aria-describedby", [owner.getAttribute("aria-describedby"), tip.id].filter(Boolean).join(" "));
    position(tip, next);
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => {
        if (!target || !tip || !target.isConnected) {
          hide();
          return;
        }
        if (target.title) {
          nativeTitle = target.title;
          target.title = "";
        }
        if (!renderContent(tip, target, nativeTitle)) hide();
        else position(tip, target);
      });
      observer.observe(next, {
        attributes: true,
        attributeFilter: ["data-tooltip", "aria-label", "aria-keyshortcuts", "disabled", "aria-disabled", "title"],
      });
    }
  };

  const closestTip = (node: EventTarget | null) => {
    if (!(node instanceof Element) || !host.contains(node) || node.closest(".od-tooltip-anchor")) return null;
    let current: Element | null = node;
    while (current && host.contains(current)) {
      const control: HTMLElement | null = current.closest<HTMLElement>(selector);
      if (!control || !host.contains(control)) return null;
      if (control === target || labelFor(control)) return control;
      current = control.parentElement;
    }
    return null;
  };

  const onPointerOver = (event: PointerEvent) => {
    if (event.buttons) return;
    const next = closestTip(event.target);
    if (!next) {
      if (pending || source === "pointer") hide();
      return;
    }
    if (next === target || next === pending) return;
    hide();
    pending = next;
    timer = setTimeout(() => {
      pending = null;
      if (next.isConnected) show(next, "pointer");
    }, DELAY_MS);
  };
  const onPointerOut = (event: PointerEvent) => {
    const current = target || pending;
    if (
      current
      && event.target instanceof Node
      && current.contains(event.target)
      && !(event.relatedTarget instanceof Node && current.contains(event.relatedTarget))
    ) {
      hide();
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    pressedTarget = event.target;
    hide();
  };
  const clearPressed = () => {
    pressedTarget = null;
  };
  const onFocusIn = (event: FocusEvent) => {
    const next = closestTip(event.target) ?? (event.target instanceof HTMLElement && host.contains(event.target)
      ? event.target.querySelector<HTMLElement>(".dx-sidebar-status-icon[data-tooltip]") : null);
    if (next) {
      if (
        pressedTarget instanceof Node
        && (next.contains(pressedTarget) || (event.target instanceof Node && event.target.contains(pressedTarget)))
      ) {
        return;
      }
      show(next, "focus", event.target instanceof HTMLElement ? event.target : next);
    } else if (source === "focus") {
      hide();
    }
  };
  const onFocusOut = () => {
    if (source === "focus") hide();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    pressedTarget = null;
    if (event.key === "Escape") hide();
  };
  const onScroll = (event: Event) => {
    const current = target || pending;
    if (!current) return;
    const scroller = event.target;
    if (
      scroller === document
      || scroller === document.documentElement
      || scroller === window
      || (scroller instanceof Node && scroller.contains(current))
    ) {
      hide();
    }
  };
  const onWindowBlur = () => {
    pressedTarget = null;
    const current = target || pending;
    if (!current) return;
    const active = document.activeElement;
    if (active?.tagName === "IFRAME" && host.contains(active) && source !== "focus" && current.matches(":hover")) {
      return;
    }
    hide();
  };

  document.addEventListener("pointerover", onPointerOver);
  document.addEventListener("pointermove", onPointerOver);
  document.addEventListener("pointerout", onPointerOut);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointerup", clearPressed);
  document.addEventListener("pointercancel", clearPressed);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("scroll", onScroll, true);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("resize", hide);

  return () => {
    hide();
    document.removeEventListener("pointerover", onPointerOver);
    document.removeEventListener("pointermove", onPointerOver);
    document.removeEventListener("pointerout", onPointerOut);
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("focusout", onFocusOut);
    document.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("pointerup", clearPressed);
    document.removeEventListener("pointercancel", clearPressed);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("resize", hide);
  };
}
