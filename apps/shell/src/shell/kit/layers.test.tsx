/**
 * The workspace's temporary layers — OD-UI-1.2 §05, §08, §17.
 *
 * A menu, popover or dialog has one slot. The trigger says whether its popup
 * is open, and stops saying it the moment it closes.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastHost, toast } from "@officedex/ui-shared/ui";
import {
  Layers,
  closeMenu,
  closeModal,
  closePopover,
  menuIsOpen,
  modalIsOpen,
  notice,
  openMenu,
  openModal,
  openPopover,
  popoverIsOpen,
  resetLayers,
  retitleModal,
  type MenuItem,
} from "./layers";

afterEach(() => {
  resetLayers();
  cleanup();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

/** The host, plus a couple of triggers that are real buttons in the document. */
function mount(): { trigger: HTMLButtonElement; other: HTMLButtonElement } {
  render(<><Layers /><ToastHost /></>);
  const trigger = document.createElement("button");
  trigger.textContent = "more";
  const other = document.createElement("button");
  other.textContent = "options";
  document.body.append(trigger, other);
  return { trigger, other };
}

const panel = () => document.querySelector<HTMLElement>("#dx-layers .dx-menu");
const items = () => [...document.querySelectorAll<HTMLButtonElement>("#dx-layers .dx-menu button")];
const dialog = () => document.querySelector<HTMLDialogElement>("dialog#dx-modal");
const noticeText = () => screen.queryByRole("status")?.textContent ?? "";

const open = (trigger: HTMLElement, entries: MenuItem[], options?: Parameters<typeof openMenu>[2]) =>
  act(() => openMenu(trigger, entries, options));

describe("openMenu", () => {
  it("draws the items it was given and marks its trigger open", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }, "-", { label: "Delete", onSelect: () => {} }]);

    expect(items().map((item) => item.textContent)).toEqual(["Rename", "Delete"]);
    expect(document.querySelectorAll("#dx-layers .dx-menu hr")).toHaveLength(1);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.dataset.popupOpen).toBe("true");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  });

  it("keeps one menu on screen, and hands the open state to the new trigger", () => {
    const { trigger, other } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);
    open(other, [{ label: "Archive", onSelect: () => {} }]);

    expect(document.querySelectorAll("#dx-layers .dx-menu")).toHaveLength(1);
    expect(items().map((item) => item.textContent)).toEqual(["Archive"]);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.dataset.popupOpen).toBe("false");
    expect(other.getAttribute("aria-expanded")).toBe("true");
  });

  it("gives the first enabled row focus when it takes focus at all", () => {
    const { trigger } = mount();
    open(trigger, [
      { label: "Preview", onSelect: () => {}, disabled: true },
      { label: "Rename", onSelect: () => {} },
    ]);
    expect(document.activeElement?.textContent).toBe("Rename");
  });

  // The @-mention list is anchored over a composer and typing continues there,
  // so that one does not take focus.
  it("leaves focus alone for a list that is not taking it", () => {
    const { trigger } = mount();
    trigger.focus();
    open(trigger, [{ label: "Project brief.docx", onSelect: () => {} }], { takeFocus: false, role: "listbox" });

    expect(document.activeElement).toBe(trigger);
    expect(panel()?.getAttribute("role")).toBe("listbox");
    expect(items()[0].getAttribute("role")).toBe("option");
  });

  it("runs the row that was chosen and closes on the way", () => {
    const { trigger } = mount();
    const chosen: string[] = [];
    open(trigger, [{ label: "Rename", onSelect: () => chosen.push("Rename") }]);

    act(() => {
      items()[0].click();
    });
    expect(chosen).toEqual(["Rename"]);
    expect(panel()).toBeNull();
    expect(menuIsOpen()).toBe(false);
  });

  it("shows the empty text when a list has nothing in it", () => {
    const { trigger } = mount();
    open(trigger, [], { emptyText: "No files match" });
    expect(panel()?.textContent).toBe("No files match");
  });

  /*
   * A row that carries `checked` is a choice, not a command: it reports as a
   * radio item so a screen reader says "selected" rather than leaving the state
   * to the check glyph.
   */
  it("makes a choice a radio item and a command a plain one", () => {
    const { trigger } = mount();
    open(trigger, [
      { label: "Light", onSelect: () => {}, checked: true },
      { label: "Dark", onSelect: () => {}, checked: false },
      { label: "Rename", onSelect: () => {} },
    ]);

    const [light, dark, rename] = items();
    expect(light.getAttribute("role")).toBe("menuitemradio");
    expect(light.getAttribute("aria-checked")).toBe("true");
    expect(dark.getAttribute("role")).toBe("menuitemradio");
    expect(dark.getAttribute("aria-checked")).toBe("false");
    expect(rename.getAttribute("role")).toBe("menuitem");
    expect(rename.hasAttribute("aria-checked")).toBe(false);
  });

  it("structures described items with leading icon, title and description elements", () => {
    const { trigger } = mount();
    open(trigger, [
      {
        label: "Approve for me",
        description: "Ask only for potentially unsafe actions",
        leading: <svg data-testid="lead-icon" />,
        checked: true,
        onSelect: () => {},
      },
      {
        label: "Plain with leading",
        leading: <svg data-testid="plain-icon" />,
        onSelect: () => {},
      },
    ]);

    const [described, plain] = items();
    expect(described.querySelector(".dx-menu-leading")?.getAttribute("aria-hidden")).toBe("true");
    expect(described.querySelector(".dx-menu-leading [data-testid=lead-icon]")).not.toBeNull();
    const label = described.querySelector(".dx-menu-item-body .dx-menu-item-label");
    expect(label?.textContent).toBe("Approve for me");
    expect(label?.classList.contains("dx-ellipsis")).toBe(true);
    expect(described.querySelector(".dx-menu-item-body .dx-menu-description")?.textContent).toBe(
      "Ask only for potentially unsafe actions",
    );
    expect(plain.querySelector(".dx-menu-leading [data-testid=plain-icon]")).not.toBeNull();
    expect(plain.querySelector(".dx-ellipsis")?.textContent).toBe("Plain with leading");
  });

  it("renders an optional heading and uses it as the accessible label fallback", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Ask for approval", onSelect: () => {} }], {
      heading: "Permissions",
      className: "dx-approval-menu",
    });

    expect(panel()?.classList.contains("dx-approval-menu")).toBe(true);
    expect(panel()?.getAttribute("aria-label")).toBe("Permissions");
    expect(panel()?.querySelector(".dx-menu-heading")?.textContent).toBe("Permissions");

    open(trigger, [{ label: "No project", onSelect: () => {} }], {
      heading: "Project",
      label: "Choose project",
    });
    expect(panel()?.getAttribute("aria-label")).toBe("Choose project");
    expect(panel()?.querySelector(".dx-menu-heading")?.textContent).toBe("Project");
  });

  it("tracks keyboard navigation separately from pointer opening", () => {
    const { trigger } = mount();
    open(trigger, [
      { label: "One", onSelect: () => {} },
      { label: "Two", onSelect: () => {} },
    ]);

    expect(panel()?.hasAttribute("data-keyboard-nav")).toBe(false);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(panel()?.getAttribute("data-keyboard-nav")).toBe("true");
    fireEvent.pointerMove(panel()!);
    expect(panel()?.hasAttribute("data-keyboard-nav")).toBe(false);
  });
});

describe("a menu from the keyboard", () => {
  const openThree = () => {
    const { trigger } = mount();
    open(trigger, [
      { label: "One", onSelect: () => {} },
      { label: "Two", onSelect: () => {} },
      { label: "Three", onSelect: () => {} },
    ]);
    return trigger;
  };

  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

  it("moves down and up, wrapping at both ends", () => {
    openThree();
    expect(document.activeElement?.textContent).toBe("One");
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Two");
    press("ArrowUp");
    expect(document.activeElement?.textContent).toBe("One");
    press("ArrowUp");
    expect(document.activeElement?.textContent).toBe("Three");
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("One");
  });

  it("jumps to the ends with Home and End", () => {
    openThree();
    press("End");
    expect(document.activeElement?.textContent).toBe("Three");
    press("Home");
    expect(document.activeElement?.textContent).toBe("One");
  });

  it("closes on Escape and gives the trigger its focus back", () => {
    const trigger = openThree();
    act(() => {
      press("Escape");
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  // Tab is a request to leave, so the menu goes; where focus lands is the
  // browser's business, not the menu's.
  it("closes on Tab", () => {
    openThree();
    act(() => {
      press("Tab");
    });
    expect(panel()).toBeNull();
  });
});

describe("closeMenu", () => {
  it("clears the trigger's open state", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);
    act(() => closeMenu());

    expect(panel()).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("is harmless with no menu open", () => {
    mount();
    expect(() => act(() => closeMenu(true))).not.toThrow();
  });

  it("closes on a press outside itself", () => {
    const { trigger, other } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);

    act(() => {
      fireEvent.pointerDown(other);
    });
    expect(panel()).toBeNull();
  });

  it("stays open for a press on itself or on its trigger", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);

    act(() => {
      fireEvent.pointerDown(items()[0]);
    });
    expect(panel()).not.toBeNull();

    act(() => {
      fireEvent.pointerDown(trigger);
    });
    expect(panel()).not.toBeNull();
  });
});

describe("openModal", () => {
  it("shows one dialog with its title and body", () => {
    mount();
    act(() => openModal({ title: "New project", render: () => <p>name it</p> }));

    expect(dialog()).not.toBeNull();
    expect(dialog()?.open).toBe(true);
    expect(document.querySelector("#dx-modal-title")?.textContent).toBe("New project");
    expect(dialog()?.textContent).toContain("name it");
    expect(modalIsOpen()).toBe(true);
  });

  it("groups a supplied header action with the close button after the title", () => {
    mount();
    act(() => openModal({
      title: "Preview",
      headerAction: <button type="button">Open</button>,
      render: () => null,
    }));

    const actions = dialog()!.querySelector("#dx-modal-title + .dx-modal-head-actions")!;
    expect(Array.from(actions.children)).toEqual([
      screen.getByRole("button", { name: "Open" }),
      dialog()!.querySelector("[data-act=modal-close]"),
    ]);
  });

  it("closes any open menu on the way up", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);
    act(() => openModal({ title: "Rename", render: () => null }));

    expect(panel()).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("never stacks: a second dialog replaces the first", () => {
    mount();
    act(() => openModal({ title: "New project", render: () => null }));
    act(() => openModal({ title: "Choose your avatar", render: () => null }));

    expect(document.querySelectorAll("dialog#dx-modal")).toHaveLength(1);
    expect(document.querySelector("#dx-modal-title")?.textContent).toBe("Choose your avatar");
  });

  it("returns focus to whatever opened it", () => {
    const { trigger } = mount();
    trigger.focus();
    act(() => openModal({ title: "New project", render: () => null }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");

    act(() => closeModal());
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  /*
   * Replacing the body is one dialog going through its stages — checking, then
   * found, then downloading — so focus still comes back to the button that
   * started it, not to whatever happened to be focused inside the first stage.
   */
  it("keeps the first opener when the dialog is replaced", () => {
    const { trigger, other } = mount();
    trigger.focus();
    act(() => openModal({ title: "Check for updates", render: () => null }));
    other.focus();
    act(() => openModal({ title: "Update available", render: () => null }));

    act(() => closeModal());
    expect(document.activeElement).toBe(trigger);
  });

  it("runs onClose once, when it closes", () => {
    mount();
    let closed = 0;
    act(() => openModal({ title: "Redeem a code", render: () => null, onClose: () => (closed += 1) }));
    act(() => closeModal());
    act(() => closeModal());
    expect(closed).toBe(1);
  });

  it("is harmless to close when nothing is open", () => {
    mount();
    expect(() => act(() => closeModal())).not.toThrow();
  });
});

describe("a dialog with a submit in flight", () => {
  const openBusy = () => {
    mount();
    act(() => openModal({ title: "Connecting…", busy: true, render: () => null }));
  };

  it("refuses the cancel gesture", () => {
    openBusy();
    act(() => {
      fireEvent(dialog()!, new Event("cancel", { cancelable: true }));
    });
    expect(dialog()).not.toBeNull();
    expect(dialog()?.dataset.busy).toBe("true");
  });

  it("disables its own close button", () => {
    openBusy();
    const close = dialog()!.querySelector<HTMLButtonElement>("[data-act=modal-close]")!;
    expect(close.disabled).toBe(true);
  });

  it("accepts the cancel gesture once it is no longer busy", () => {
    mount();
    act(() => openModal({ title: "New project", render: () => null }));
    act(() => {
      fireEvent(dialog()!, new Event("cancel", { cancelable: true }));
    });
    expect(dialog()).toBeNull();
  });
});

/*
 * Escape as a key, not only as the element's `cancel`: the desktop webview
 * was seen to swallow the latter, so the dialog reads the key itself.
 */
describe("a dialog and the Escape key", () => {
  it("closes on Escape and hands focus back to its opener", () => {
    const { trigger } = mount();
    trigger.focus();
    act(() => openModal({ title: "Choose an avatar", render: () => <button type="button">ready</button> }));
    const inner = dialog()!.querySelector<HTMLButtonElement>("button:not([data-act])")!;
    inner.focus();

    act(() => {
      fireEvent.keyDown(inner, { key: "Escape" });
    });
    expect(dialog()).toBeNull();
    expect(modalIsOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("claims the keydown, so a browser that would also raise cancel does not close twice", () => {
    mount();
    let closed = 0;
    act(() => openModal({ title: "New project", render: () => null, onClose: () => (closed += 1) }));
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      dialog()!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    // The late cancel a browser might still deliver finds nothing to close.
    act(() => {
      fireEvent(document.body, new Event("cancel", { cancelable: true }));
    });
    expect(closed).toBe(1);
  });

  it("refuses Escape while a submit is in flight", () => {
    mount();
    act(() => openModal({ title: "Connecting…", busy: true, render: () => null }));
    act(() => {
      fireEvent.keyDown(dialog()!, { key: "Escape" });
    });
    expect(dialog()).not.toBeNull();
  });

  it("leaves an Escape alone that a child already answered", () => {
    mount();
    act(() =>
      openModal({
        title: "New project",
        render: () => <input onKeyDown={(event) => event.key === "Escape" && event.preventDefault()} />,
      }),
    );
    const input = dialog()!.querySelector("input")!;
    act(() => {
      fireEvent.keyDown(input, { key: "Escape" });
    });
    expect(dialog()).not.toBeNull();
  });

  it("ignores every other key", () => {
    mount();
    act(() => openModal({ title: "New project", render: () => null }));
    act(() => {
      fireEvent.keyDown(dialog()!, { key: "Enter" });
    });
    expect(dialog()).not.toBeNull();
  });
});

describe("retitleModal", () => {
  it("renames the open dialog without reopening it", () => {
    mount();
    act(() => openModal({ title: "Checking for updates", render: () => <p>body</p> }));
    act(() => retitleModal("Update available"));

    expect(document.querySelector("#dx-modal-title")?.textContent).toBe("Update available");
    expect(document.querySelectorAll("dialog#dx-modal")).toHaveLength(1);
    expect(dialog()?.textContent).toContain("body");
  });

  it("can put the dialog in and out of its busy state", () => {
    mount();
    act(() => openModal({ title: "Update available", render: () => null }));
    act(() => retitleModal("Downloading", true));
    expect(dialog()?.dataset.busy).toBe("true");

    act(() => retitleModal("Ready to install", false));
    expect(dialog()?.dataset.busy).toBe("false");
  });

  it("has nothing to rename when no dialog is open", () => {
    mount();
    act(() => retitleModal("Downloading", true));
    expect(dialog()).toBeNull();
  });
});

describe("notice", () => {
  it("says its line, politely, then takes it back", () => {
    vi.useFakeTimers();
    mount();
    act(() => notice("Avatar updated"));
    expect(noticeText()).toBe("Avatar updated");
    expect(screen.getByRole("status").closest(".od-toast-host")).toHaveAttribute("aria-live", "polite");

    act(() => vi.advanceTimersByTime(3199));
    expect(noticeText()).toBe("Avatar updated");

    act(() => vi.advanceTimersByTime(1));
    expect(noticeText()).toBe("");
  });

  it("replaces the line it was showing, and restarts its clock", () => {
    vi.useFakeTimers();
    mount();

    act(() => notice("Saved"));
    act(() => vi.advanceTimersByTime(3000));
    act(() => notice("Connected"));

    act(() => vi.advanceTimersByTime(3000));
    // The first line's clock must not take the second line away early.
    expect(noticeText()).toBe("Connected");

    act(() => vi.advanceTimersByTime(200));
    expect(noticeText()).toBe("");
  });

  it("keeps Undo available alongside ordinary and shared toasts, then dismisses it when used", () => {
    vi.useFakeTimers();
    mount();
    const undo = vi.fn();
    act(() => {
      notice("Chat archived", { key: "archive-chat:one", label: "Undo", onClick: undo });
      notice("Saved");
      toast.error("Network unavailable");
    });
    expect(document.querySelectorAll(".od-toast-host")).toHaveLength(1);
    expect(screen.getAllByRole("status")).toHaveLength(3);

    act(() => vi.advanceTimersByTime(4000));
    const button = screen.getByRole("button", { name: "Undo" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

describe("openPopover", () => {
  const popover = () => document.querySelector<HTMLElement>("#dx-popover");

  it("opens anchored non-blocking popover, toggles on same anchor, and closes on Escape", () => {
    const { trigger } = mount();
    trigger.focus();
    act(() =>
      openPopover({
        anchor: trigger,
        label: "Task details",
        title: "Task details",
        render: () => <p>compact metadata</p>,
      }),
    );

    expect(popover()).not.toBeNull();
    expect(popoverIsOpen()).toBe(true);
    expect(popover()?.textContent).toContain("compact metadata");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(popover()).toBeNull();
    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    act(() =>
      openPopover({
        anchor: trigger,
        label: "Task details",
        render: () => <p>second open</p>,
      }),
    );
    expect(popover()).not.toBeNull();
    act(() =>
      openPopover({
        anchor: trigger,
        label: "Task details",
        render: () => <p>second open</p>,
      }),
    );
    expect(popover()).toBeNull();
  });

  it("dismisses on outside pointerDown and stays open on inside pointerDown", () => {
    const { trigger, other } = mount();
    act(() =>
      openPopover({
        anchor: trigger,
        label: "File details",
        render: () => <button type="button">Copy path</button>,
      }),
    );

    act(() => {
      fireEvent.pointerDown(popover()!.querySelector("button")!);
    });
    expect(popover()).not.toBeNull();

    act(() => {
      fireEvent.pointerDown(other);
    });
    expect(popover()).toBeNull();
  });

  it("closes open menus when opened and closes when a modal opens", () => {
    const { trigger } = mount();
    open(trigger, [{ label: "Details", onSelect: () => {} }]);
    expect(panel()).not.toBeNull();

    act(() => openPopover({ anchor: trigger, label: "Details", render: () => <p>info</p> }));
    expect(panel()).toBeNull();
    expect(popover()).not.toBeNull();

    act(() => openModal({ title: "Confirm", render: () => <p>sure?</p> }));
    expect(popover()).toBeNull();
    expect(dialog()).not.toBeNull();
    act(() => closePopover());
  });

  it("keeps its initial vertical side when popover content shrinks during search filtering", () => {
    const originalHeight = window.innerHeight;
    const originalWidth = window.innerWidth;
    const originalRO = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    let panelHeight = 360;
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.id === "dx-popover" ? panelHeight : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return this.id === "dx-popover" ? panelHeight : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return this.id === "dx-popover" ? 330 : 0;
      },
    });

    try {
      const { trigger } = mount();
      // Home composer sits near top: spaceAbove = 232 (< 360), spaceBelow = 612.
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 250, 120, 30));

      act(() =>
        openPopover({
          anchor: trigger,
          label: "Model",
          side: "above",
          align: "end",
          render: () => <p>models</p>,
        }),
      );

      // Initially opens below because spaceAbove (232) < naturalHeight (360) and spaceBelow is larger.
      expect(popover()?.style.top).toBe("288px");

      // Typing in the search box shrinks the popover to 120px (< spaceAbove).
      panelHeight = 120;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });

      // Must stay anchored below instead of jumping above the trigger.
      expect(popover()?.style.top).toBe("288px");

      // A viewport resize still allows re-evaluating placement.
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(popover()?.style.top).toBe("122px");
    } finally {
      Object.defineProperty(window, "innerHeight", { value: originalHeight, configurable: true });
      Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true });
      vi.stubGlobal("ResizeObserver", originalRO);
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollHeight);
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight);
      else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetWidth);
      else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    }
  });
});

describe("resetLayers", () => {
  it("clears the layers and shared toasts", () => {
    vi.useFakeTimers();
    const { trigger } = mount();
    open(trigger, [{ label: "Rename", onSelect: () => {} }]);
    act(() => openModal({ title: "New project", render: () => null }));
    act(() => notice("Saved"));

    act(() => resetLayers());

    expect(panel()).toBeNull();
    expect(dialog()).toBeNull();
    expect(noticeText()).toBe("");
    expect(menuIsOpen()).toBe(false);
    expect(modalIsOpen()).toBe(false);

    // And the notice's timer is gone with it, so nothing fires into a fresh test.
    act(() => vi.advanceTimersByTime(4000));
    expect(noticeText()).toBe("");
  });
});
