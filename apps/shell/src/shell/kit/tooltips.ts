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

const DELAY_MS = 500;
const tipId = "dx-control-tooltip";
const selector = "[data-tooltip],[aria-keyshortcuts],button,[role=button],[role=img][aria-label],i[title]";

export function shortcutKeycap(shortcuts: string, mac = isMacHost()) {
  const chord = shortcuts.split(/\s+/).find(key => key && !key.includes(mac ? "Control+" : "Meta+"));
  if (!chord) return "";
  return chord.replace("Meta+", "⌘").replace("Control+", "Ctrl+").replace("Escape", "Esc");
}

function labelFor(control: HTMLElement) {
  if (control.dataset.tooltip) return control.dataset.tooltip;
  if (control.matches(".dx-ib, .dx-traffic, .dx-source-title-button")) return control.getAttribute("aria-label") || control.title;
  const text = (control.innerText ?? control.textContent ?? "").trim();
  if (text && !control.hasAttribute("aria-keyshortcuts") && !control.matches("i[title]")) return "";
  return control.getAttribute("aria-label") || control.title || text;
}

export function mountTooltips(host: HTMLElement): () => void {
  let tip: HTMLDivElement | null = null;
  let target: HTMLElement | null = null;
  let described: HTMLElement | null = null;
  let pending: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nativeTitle: string | undefined;

  const hide = () => {
    clearTimeout(timer);
    pending = null;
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
  };

  const show = (next: HTMLElement, owner = next) => {
    if (next === target && owner === described) return;
    hide();
    const text = labelFor(next);
    if (!text) return;
    target = next;
    tip = document.createElement("div");
    tip.id = tipId;
    tip.setAttribute("role", "tooltip");
    tip.className = "dx-control-tooltip";
    tip.textContent = text;
    const shortcut = next.matches(":disabled,[aria-disabled=true]") ? "" : shortcutKeycap(next.getAttribute("aria-keyshortcuts") ?? "");
    if (shortcut) {
      const kbd = document.createElement("kbd");
      kbd.textContent = shortcut;
      tip.append(" ", kbd);
    }
    nativeTitle = next.title;
    if (nativeTitle) next.title = "";
    (next.closest("dialog[open], [popover]") ?? host).append(tip);
    described = owner;
    owner.setAttribute("aria-describedby", [owner.getAttribute("aria-describedby"), tip.id].filter(Boolean).join(" "));
    const rect = next.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(rect.left + (rect.width - tip.offsetWidth) / 2, window.innerWidth - tip.offsetWidth - 8),
    );
    const below = rect.bottom + 8 + tip.offsetHeight < window.innerHeight;
    tip.style.left = `${left}px`;
    tip.style.top = `${below ? rect.bottom + 8 : rect.top - tip.offsetHeight - 8}px`;
  };

  const closestTip = (node: EventTarget | null) => {
    if (!(node instanceof Element) || !host.contains(node) || node.closest(".od-tooltip-anchor")) return null;
    const control = node.closest<HTMLElement>(selector);
    return control && (control === target || labelFor(control)) ? control : null;
  };

  const onPointerOver = (event: PointerEvent) => {
    const next = closestTip(event.target);
    if (!next) {
      hide();
      return;
    }
    if (next === target || next === pending) return;
    hide();
    pending = next;
    timer = setTimeout(() => {
      pending = null;
      if (next.isConnected) show(next);
    }, DELAY_MS);
  };
  const onPointerOut = (event: PointerEvent) => {
    const current = target || pending;
    if (current && !(event.relatedTarget instanceof Node && current.contains(event.relatedTarget))) hide();
  };
  const onFocusIn = (event: FocusEvent) => {
    const next = closestTip(event.target) ?? (event.target instanceof HTMLElement && host.contains(event.target)
      ? event.target.querySelector<HTMLElement>(".dx-sidebar-status-icon[data-tooltip]") : null);
    if (next) show(next, event.target instanceof HTMLElement ? event.target : next);
    else if (!pending) hide();
  };
  const onFocusOut = () => { if (!pending) hide(); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") hide();
  };

  document.addEventListener("pointerover", onPointerOver);
  document.addEventListener("pointermove", onPointerOver);
  document.addEventListener("pointerout", onPointerOut);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  document.addEventListener("pointerdown", hide);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
  window.addEventListener("resize", hide);

  return () => {
    hide();
    document.removeEventListener("pointerover", onPointerOver);
    document.removeEventListener("pointermove", onPointerOver);
    document.removeEventListener("pointerout", onPointerOut);
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("focusout", onFocusOut);
    document.removeEventListener("pointerdown", hide);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("scroll", hide, true);
    window.removeEventListener("blur", hide);
    window.removeEventListener("resize", hide);
  };
}
