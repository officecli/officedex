/**
 * The workspace's temporary layers: menus, popovers and dialogs.
 *
 * OD-UI-1.2 §05 orders them content → sticky tools → Dex and floating panels →
 * menus and tips → modal, and §08 says a dialog is never stacked on another.
 * Opening another layer of the same kind replaces the first. Notifications
 * use the shared toast host.
 *
 * The slots are module state rendered by `<Layers />`, which lives inside the
 * provider stack — so a dialog's body can use the port and the shell state —
 * and inside `#shell`, where the tokens are declared.
 *
 * Nothing here is opened from a wrapper element. The trigger stays the plain
 * button the layout drew, which matters more than it sounds: the prototype's
 * rows are two- and three-column grids of direct children, and a wrapper around
 * the "more" button would be a fourth child.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { toast, type ToastOptions } from "@officedex/ui-shared/ui";
import { Icon } from "./Icon";
import { shortcutKeycap } from "./tooltips";

/* -------------------------------------------------------------------- store */

export interface MenuEntry {
  value?: string;
  label: string;
  description?: string;
  onSelect: () => void;
  /** Bound chords in aria-keyshortcuts notation, e.g. "Meta+S Control+S". */
  shortcut?: string;
  disabled?: boolean;
  /**
   * Why a disabled row cannot be used: shown beside the label and on hover, so
   * the menu says it before the click rather than after.
   */
  unavailable?: { hint: string; reason: string };
  /** Present on a choice; the row becomes a radio item and shows a check when true. */
  checked?: boolean;
  /** A leading element, e.g. a file icon in the @-mention list. */
  leading?: ReactNode;
  /** Secondary text aligned to the trailing edge, e.g. the model provider. */
  trailingLabel?: string;
}

export type MenuItem = MenuEntry | "-";

interface MenuRequest {
  anchor: HTMLElement;
  items: MenuItem[];
  /** `above` anchors the panel over a composer, for the @-mention list. */
  side: "below" | "above";
  role: "menu" | "listbox";
  label?: string;
  /** Optional subtle header shown above the first option (e.g. "Permissions"). */
  heading?: string;
  className?: string;
  /** False for the @-mention list: typing continues in the composer. */
  takeFocus: boolean;
  /** True when the anchor itself was focused via keyboard, so initial focus stays visible. */
  initialKeyboardNav: boolean;
  emptyText?: string;
}

export interface ModalRequest {
  title: string;
  headerAction?: ReactNode;
  /** `wide` is reserved for content comparisons. */
  className?: string;
  /** `close` dismisses the dialog and returns focus to whatever opened it. */
  render: (close: () => void) => ReactNode;
  /** Escape and the close button are refused while this is true (a submit in flight). */
  busy?: boolean;
  onClose?: () => void;
}

export interface PopoverRequest {
  anchor: HTMLElement;
  /** Accessible name for the popover region. */
  label: string;
  /** Optional compact header title shown at the top of the popover. */
  title?: string;
  /** A native chooser temporarily takes focus away from the window. */
  keepOnBlur?: () => boolean;
  /** Preferred vertical placement; flips automatically when space is tighter. */
  side?: "auto" | "above" | "below" | "roomier";
  /** Horizontal alignment relative to the anchor. */
  align?: "start" | "end";
  className?: string;
  render: (close: () => void) => ReactNode;
  onClose?: () => void;
}

interface LayerState {
  menu: MenuRequest | null;
  popover: (PopoverRequest & { id: number }) | null;
  modal: (ModalRequest & { id: number; returnFocus: Element | null; markedTrigger: Element | null }) | null;
}

let state: LayerState = { menu: null, popover: null, modal: null };
const listeners = new Set<() => void>();
let layerSeq = 0;

function set(next: Partial<LayerState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => state;

/** A popup's trigger shows its open state, and only while the popup is open (§17). */
function markTrigger(element: Element | null, open: boolean, popup: "menu" | "dialog") {
  if (!(element instanceof HTMLButtonElement)) return;
  element.dataset.popupOpen = String(open);
  element.setAttribute("aria-expanded", String(open));
  element.setAttribute("aria-haspopup", popup);
}

function anchorKeyboardFocused(anchor: HTMLElement): boolean {
  try {
    return anchor.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function openMenu(
  anchor: HTMLElement,
  items: MenuItem[],
  options: Partial<Pick<MenuRequest, "side" | "role" | "label" | "heading" | "className" | "takeFocus" | "emptyText">> = {},
) {
  if (state.popover) closePopover();
  if (state.menu) markTrigger(state.menu.anchor, false, "menu");
  markTrigger(anchor, true, "menu");
  set({
    menu: {
      anchor,
      items,
      side: options.side ?? "below",
      role: options.role ?? "menu",
      takeFocus: options.takeFocus ?? true,
      initialKeyboardNav: anchorKeyboardFocused(anchor),
      ...(options.label ? { label: options.label } : {}),
      ...(options.heading ? { heading: options.heading } : {}),
      ...(options.className ? { className: options.className } : {}),
      ...(options.emptyText ? { emptyText: options.emptyText } : {}),
    },
  });
}

export function closeMenu(focusAnchor = false) {
  const current = state.menu;
  if (!current) return;
  markTrigger(current.anchor, false, "menu");
  set({ menu: null });
  if (focusAnchor && current.anchor.isConnected) current.anchor.focus();
}

export const menuIsOpen = () => state.menu !== null;

/**
 * Opens a non-blocking anchored popover for lightweight metadata, pickers,
 * and quick contextual controls. Clicking the same anchor toggles it closed.
 */
export function openPopover(request: PopoverRequest) {
  if (state.popover?.anchor === request.anchor) {
    closePopover(true);
    return;
  }
  closeMenu();
  if (state.popover) {
    markTrigger(state.popover.anchor, false, "dialog");
    state.popover.onClose?.();
  }
  markTrigger(request.anchor, true, "dialog");
  layerSeq += 1;
  set({ popover: { ...request, id: layerSeq } });
}

export function closePopover(focusAnchor = false) {
  const current = state.popover;
  if (!current) return;
  markTrigger(current.anchor, false, "dialog");
  set({ popover: null });
  current.onClose?.();
  if (focusAnchor && current.anchor.isConnected) current.anchor.focus();
}

export const popoverIsOpen = () => state.popover !== null;

export function openModal(request: ModalRequest) {
  const fallbackAnchor = state.menu?.anchor ?? state.popover?.anchor ?? null;
  closeMenu();
  closePopover();
  const active = typeof document === "undefined" ? null : document.activeElement;
  const activeOpener = active && active !== document.body ? active : null;
  // Replacing the dialog's content keeps the element that opened the first one.
  const returnFocus = state.modal ? state.modal.returnFocus : (activeOpener ?? fallbackAnchor);
  const markedTrigger = state.modal ? state.modal.markedTrigger : activeOpener;
  if (!state.modal && markedTrigger) markTrigger(markedTrigger, true, "dialog");
  layerSeq += 1;
  set({ modal: { ...request, id: layerSeq, returnFocus, markedTrigger } });
}

export function closeModal() {
  const current = state.modal;
  if (!current) return;
  markTrigger(current.markedTrigger, false, "dialog");
  // Closed before focus is handed back: while a dialog is modal everything
  // outside it is inert, and focusing the opener then does nothing at all.
  const element = typeof document === "undefined" ? null : document.getElementById("dx-modal");
  if (element instanceof HTMLDialogElement && element.open && typeof element.close === "function") element.close();
  set({ modal: null });
  current.onClose?.();
  if (current.returnFocus instanceof HTMLElement && current.returnFocus.isConnected) current.returnFocus.focus();
}

export const modalIsOpen = () => state.modal !== null;

/** Own this dialog's pending request, including a response arriving after replacement. */
export function beginModalSubmission() {
  const current = state.modal;
  if (!current || current.busy) return;
  set({ modal: { ...current, busy: true } });
  return (success: boolean) => {
    if (state.modal?.id !== current.id) return;
    if (success) closeModal();
    else set({ modal: { ...state.modal, busy: false } });
  };
}

/**
 * Renames the open dialog, and says whether it can be dismissed.
 *
 * For a dialog that follows something through its stages — checking, then
 * found, then downloading — and is one dialog throughout rather than three
 * opened in turn.
 */
export function retitleModal(title: string, busy = false) {
  const current = state.modal;
  if (!current || (current.title === title && (current.busy === true) === busy)) return;
  set({ modal: { ...current, title, busy } });
}

type NoticeAction = NonNullable<ToastOptions["action"]> & { key: string };

/** Ordinary confirmations replace each other; each undo has its own countdown. */
export function notice(text: string, action?: NoticeAction) {
  if (!action) {
    toast.info({ key: "shell-notice", content: text, duration: 3200 });
    return;
  }

  let used = false;
  const id = toast.info({
    key: `shell-notice:${action.key}`,
    content: text,
    duration: 8000,
    action: {
      label: action.label,
      onClick: () => {
        if (used) return;
        used = true;
        toast.dismiss(id);
        action.onClick();
      },
    },
  });
}

/** Test seam: a fresh slate between renders. */
export function resetLayers() {
  toast.destroy();
  state = { menu: null, popover: null, modal: null };
  listeners.forEach((listener) => listener());
}

/* --------------------------------------------------------------- components */

export function MenuLayer({ request, dismiss = closeMenu, id }: {
  request: MenuRequest;
  dismiss?: (returnFocus?: boolean) => void;
  id?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [keyboardNav, setKeyboardNav] = useState(request.initialKeyboardNav);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    setKeyboardNav(request.initialKeyboardNav);
    let anchorAtPlacement: DOMRect;
    const place = () => {
      const rect = request.anchor.getBoundingClientRect();
      anchorAtPlacement = rect;
      const pad = 8;
      const gap = request.side === "above" ? 12 : 4;
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - pad - gap);
      const spaceAbove = Math.max(0, rect.top - pad - gap);
      const naturalHeight = element.scrollHeight || element.offsetHeight;
      const openAbove =
        request.side === "above"
          ? spaceAbove >= naturalHeight || spaceAbove >= spaceBelow
          : naturalHeight > spaceBelow && spaceAbove > spaceBelow;
      const availableHeight = Math.max(120, openAbove ? spaceAbove : spaceBelow);
      element.style.maxHeight = `${Math.min(availableHeight, window.innerHeight - pad * 2)}px`;
      const renderedHeight = Math.min(element.offsetHeight || naturalHeight, availableHeight);
      const left = Math.max(pad, Math.min(rect.left, window.innerWidth - element.offsetWidth - pad));
      const top = openAbove
        ? Math.max(pad, rect.top - renderedHeight - gap)
        : Math.max(pad, Math.min(rect.bottom + gap, window.innerHeight - renderedHeight - pad));
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    };
    place();
    if (request.takeFocus) {
      const current = element.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled)');
      (current ?? element.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
    }
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(request.anchor)) return;
      const rect = request.anchor.getBoundingClientRect();
      // Focus can queue a scroll event before the menu is positioned.
      if (!request.anchor.isConnected || rect.left !== anchorAtPlacement.left || rect.top !== anchorAtPlacement.top) dismiss();
    };
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
    };
  }, [request, dismiss]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target) || request.anchor.contains(target)) return;
      dismiss();
    };
    const onBlur = () => dismiss();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [request, dismiss]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setKeyboardNav(true);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setKeyboardNav(true);
      buttons[event.key === "Home" ? 0 : buttons.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    } else if (event.key === "Tab") {
      dismiss(request.role === "listbox");
    }
  };

  const itemRole = request.role === "listbox" ? "option" : "menuitem";

  return (
    <div
      ref={panel}
      id={id}
      data-ui-scope="officedex"
      className={request.className ? `dx-menu ${request.className}` : "dx-menu"}
      role={request.role}
      aria-label={request.label ?? request.heading}
      data-keyboard-nav={keyboardNav ? "true" : undefined}
      onKeyDown={onKeyDown}
      onPointerMove={() => {
        if (keyboardNav) setKeyboardNav(false);
      }}
    >
      {request.heading ? <div className="dx-menu-heading">{request.heading}</div> : null}
      {request.items.length === 0 && request.emptyText ? <p>{request.emptyText}</p> : null}
      {request.items.map((item, index) =>
        item === "-" ? (
          <hr key={`separator-${index}`} />
        ) : (
          <button
            key={`${item.label}-${index}`}
            type="button"
            role={request.role === "listbox" || item.checked === undefined ? itemRole : "menuitemradio"}
            aria-selected={request.role === "listbox" ? item.checked : undefined}
            data-value={item.value}
            aria-checked={request.role === "menu" ? item.checked : undefined}
            disabled={item.disabled}
            aria-keyshortcuts={item.disabled ? undefined : item.shortcut}
            data-tooltip={item.trailingLabel ? `${item.label} · ${item.trailingLabel}` : item.shortcut ? item.label : undefined}
            title={item.unavailable?.reason}
            onClick={() => {
              dismiss(request.takeFocus);
              item.onSelect();
            }}
          >
            {item.leading ? (
              <span className="dx-menu-leading" aria-hidden="true">
                {item.leading}
              </span>
            ) : null}
            {item.trailingLabel ? (
              <>
                <span className="dx-grow dx-ellipsis">{item.label}</span>
                <small className="dx-ellipsis">{item.trailingLabel}</small>
              </>
            ) : item.description ? (
              <span className="dx-menu-item-body">
                <span className="dx-menu-item-label dx-ellipsis">{item.label}</span>
                <small className="dx-menu-description" title={item.description}>{item.description}</small>
              </span>
            ) : item.leading ? (
              <span className="dx-ellipsis">{item.label}</span>
            ) : (
              item.label
            )}
            {item.shortcut && !item.disabled ? <kbd className="dx-key" aria-hidden="true">{shortcutKeycap(item.shortcut)}</kbd> : null}
            {item.unavailable ? <span className="dx-key">{item.unavailable.hint}</span> : null}
            {item.checked ? (
              <span className="dx-selection-mark" aria-hidden="true">
                <Icon name="Check" />
              </span>
            ) : null}
          </button>
        ),
      )}
    </div>
  );
}

function PopoverLayer({ request }: { request: NonNullable<LayerState["popover"]> }) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    // Keep the chosen vertical side stable while content resizes (e.g. search
    // filtering shrinking a list) so the popover never jumps across its anchor;
    // only re-evaluate the side on initial open or viewport resize.
    let placedAbove: boolean | null = null;
    const place = (recomputeSide: boolean) => {
      const rect = request.anchor.getBoundingClientRect();
      const pad = 10;
      const gap = 8;
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - pad - gap);
      const spaceAbove = Math.max(0, rect.top - pad - gap);
      const naturalHeight = element.scrollHeight || element.offsetHeight;
      const preferred = request.side ?? "auto";
      if (placedAbove === null || recomputeSide) {
        placedAbove = preferred === "roomier"
          ? spaceAbove >= spaceBelow
          : preferred === "above"
            ? spaceAbove >= naturalHeight || spaceAbove >= spaceBelow
            : preferred === "below"
              ? naturalHeight > spaceBelow && spaceAbove > spaceBelow
              : spaceAbove > spaceBelow && naturalHeight > spaceBelow;
      }
      const openAbove = placedAbove;
      const maxHeight = Math.max(160, Math.min(openAbove ? spaceAbove : spaceBelow, window.innerHeight - pad * 2));
      element.style.maxHeight = `${maxHeight}px`;
      const renderedHeight = Math.min(element.offsetHeight || naturalHeight, maxHeight);
      const width = element.offsetWidth;
      const preferredLeft = request.align === "end" ? rect.right - width : rect.left;
      const left = Math.max(pad, Math.min(preferredLeft, window.innerWidth - width - pad));
      const top = openAbove
        ? Math.max(pad, rect.top - renderedHeight - gap)
        : Math.max(pad, Math.min(rect.bottom + gap, window.innerHeight - renderedHeight - pad));
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    };
    place(true);
    const frame = requestAnimationFrame(() => {
      const target =
        element.querySelector<HTMLElement>("[autofocus]") ??
        element.querySelector<HTMLElement>("input:not([type=checkbox]):not([type=hidden]),textarea");
      if (target) target.focus();
      else element.focus({ preventScroll: true });
    });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => place(false));
    observer?.observe(element);
    observer?.observe(request.anchor);
    // A reference row can move the trigger without resizing the trigger itself.
    const container = request.anchor.closest(".dx-composer") ?? request.anchor.parentElement;
    if (container) observer?.observe(container);
    const onResize = () => place(true);
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [request]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target) || request.anchor.contains(target)) return;
      closePopover();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
    };
    const onBlur = () => {
      if (!request.keepOnBlur?.()) closePopover();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [request]);

  return (
    <div
      ref={panel}
      id="dx-popover"
      tabIndex={-1}
      data-ui-scope="officedex"
      className={request.className ? `dx-popover ${prefixClasses(request.className)}` : "dx-popover"}
      role="dialog"
      aria-label={request.label}
    >
      {request.title ? (
        <header className="dx-popover-head">
          <h3>{request.title}</h3>
          <button
            type="button"
            className="dx-ib"
            aria-label={t("dx.dialog.close")}
            title={t("dx.dialog.close")}
            data-act="popover-close"
            onClick={() => closePopover(true)}
          >
            <Icon name="X" size={14} />
          </button>
        </header>
      ) : null}
      <div className="dx-popover-body">{request.render(() => closePopover(true))}</div>
    </div>
  );
}

function ModalLayer({ request }: { request: NonNullable<LayerState["modal"]> }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const editedDialog = useRef<number | null>(null);
  const busy = request.busy === true;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // jsdom has no `showModal`; the attribute keeps the dialog in the tree.
    if (!element.open) {
      if (typeof element.showModal === "function") element.showModal();
      else element.setAttribute("open", "");
    }
  }, []);

  // Focus goes to the first input when one exists; otherwise to the dialog container
  // itself so read-only dialogs never flash an unintended focus ring on the X button.
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const frame = requestAnimationFrame(() => {
      const target =
        element.querySelector<HTMLElement>("[data-initial-focus],[autofocus]") ??
        element.querySelector<HTMLElement>("input:not([type=checkbox]):not([type=hidden]),textarea");
      if (target) target.focus();
      else element.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [request.id]);

  const onCancel = useCallback(
    (event: { preventDefault: () => void }) => {
      // The native cancel would close the element behind React's back.
      event.preventDefault();
      if (!busy) closeModal();
    },
    [busy],
  );

  const onBackdropClick = useCallback(
    (event: ReactMouseEvent<HTMLDialogElement>) => {
      if (busy) return;
      const element = dialog.current;
      if (!element || event.target !== element) return;
      const rect = element.getBoundingClientRect();
      const outside =
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom;
      if (outside && editedDialog.current !== request.id) closeModal();
    },
    [busy, request.id],
  );

  /*
   * Escape, handled here rather than left to the element.
   *
   * A modal <dialog> is meant to turn Escape into a `cancel` event, and the
   * handler above answers that. The desktop app's WKWebView was seen not to
   * deliver it — Escape did nothing in the avatar picker while every menu and
   * popover, which read the key themselves, closed as usual — so the key is
   * read here too. Preventing the default on the keydown is what keeps the two
   * paths from both firing: a browser that would have raised `cancel` now does
   * not, and one that never did is covered. A child that already took the key
   * (a mention menu, an inner popover) marks it prevented and is left alone.
   */
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDialogElement>) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (!busy) closeModal();
    },
    [busy],
  );

  return (
    <dialog
      ref={dialog}
      id="dx-modal"
      tabIndex={-1}
      data-ui-scope="officedex"
      className={request.className ? prefixClasses(request.className) : undefined}
      aria-labelledby="dx-modal-title"
      data-busy={String(busy)}
      aria-busy={busy}
      onChangeCapture={(event) => {
        if ((event.target as HTMLElement).closest("form")) editedDialog.current = request.id;
      }}
      onCancel={onCancel}
      onClick={onBackdropClick}
      onKeyDown={onKeyDown}
    >
      <header className="dx-modal-head">
        <h2 id="dx-modal-title">{request.title}</h2>
        <div className="dx-modal-head-actions">
          {request.headerAction}
          <button
            type="button"
            className="dx-ib"
            aria-label={t("dx.dialog.close")}
            title={t("dx.dialog.close")}
            data-act="modal-close"
            disabled={busy}
            onClick={closeModal}
          >
            <Icon name="X" />
          </button>
        </div>
      </header>
      <div className="dx-modal-body">{request.render(closeModal)}</div>
    </dialog>
  );
}

const prefixClasses = (names: string) =>
  names
    .split(/\s+/)
    .filter(Boolean)
    .map((name) => (name.startsWith("dx-") ? name : `dx-${name}`))
    .join(" ");

/**
 * The layer hosts. Rendered once, by `App`, as the last children of `#shell`.
 */
export function Layers() {
  const { menu, popover, modal } = useSyncExternalStore(subscribe, snapshot, snapshot);

  // A menu or popover left open by a view that went away would point at nothing.
  useEffect(() => {
    if (menu && !menu.anchor.isConnected) closeMenu();
    if (popover && !popover.anchor.isConnected) closePopover();
  });

  return (
    <>
      <div id="dx-layers" data-ui-scope="officedex">
        {menu ? <MenuLayer request={menu} /> : null}
        {popover ? <PopoverLayer key={popover.id} request={popover} /> : null}
      </div>
      {modal ? <ModalLayer key="modal" request={modal} /> : null}
    </>
  );
}
