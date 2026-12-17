import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCROLLBAR_FADE_MS, SCROLLBAR_IDLE_MS, useShellScrollbars } from "./useShellScrollbars";

function makeOverflowing(
  el: HTMLElement,
  opts: {
    overflowY?: string;
    overflowX?: string;
    clientWidth?: number;
    scrollWidth?: number;
    clientHeight?: number;
    scrollHeight?: number;
    rect?: Partial<DOMRect>;
  } = {},
) {
  el.style.overflowY = opts.overflowY ?? "auto";
  el.style.overflowX = opts.overflowX ?? "hidden";
  const clientWidth = opts.clientWidth ?? 200;
  const scrollWidth = opts.scrollWidth ?? clientWidth;
  const clientHeight = opts.clientHeight ?? 200;
  const scrollHeight = opts.scrollHeight ?? 600;
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
  const left = opts.rect?.left ?? 0;
  const top = opts.rect?.top ?? 0;
  const width = opts.rect?.width ?? clientWidth + 8;
  const height = opts.rect?.height ?? clientHeight;
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  });
  return el;
}

function setup() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const first = makeOverflowing(root.appendChild(document.createElement("div")), {
    rect: { left: 0, top: 0, width: 208, height: 200 },
  });
  const second = makeOverflowing(first.appendChild(document.createElement("textarea")), {
    rect: { left: 10, top: 10, width: 120, height: 80 },
    clientWidth: 112,
    clientHeight: 80,
    scrollHeight: 240,
  });
  const ref = { current: root };
  const { unmount } = renderHook(() => useShellScrollbars(ref));
  return {
    root,
    first,
    second,
    unmount: () => {
      unmount();
      root.remove();
    },
  };
}

function dispatchPointer(
  target: EventTarget,
  type: "pointermove" | "pointerout" | "pointerdown" | "pointerup" | "pointerleave",
  init: MouseEventInit & { pointerType?: string } = {},
) {
  const event = new MouseEvent(type, { bubbles: type !== "pointerleave", cancelable: true, ...init });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" });
  target.dispatchEvent(event);
}

describe("useShellScrollbars", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("captures non-bubbling scrolls, debounces independently, and fades before clearing", () => {
    const { root, first, second, unmount } = setup();
    fireEvent.scroll(second);
    expect(second.dataset.scrollbar).toBe("visible");
    expect(first.dataset.scrollbar).toBeUndefined();

    fireEvent.scroll(first);
    vi.advanceTimersByTime(600);
    fireEvent.scroll(second);
    vi.advanceTimersByTime(SCROLLBAR_IDLE_MS - 600);

    expect(first.dataset.scrollbar).toBe("fading");
    expect(second.dataset.scrollbar).toBe("visible");

    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(first.dataset.scrollbar).toBeUndefined();
    expect(second.dataset.scrollbar).toBe("visible");

    // `second` was last scrolled at t=600 and is currently at t=1300; 300ms left until fade.
    vi.advanceTimersByTime(600 - SCROLLBAR_FADE_MS);
    expect(second.dataset.scrollbar).toBe("fading");

    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(second.dataset.scrollbar).toBeUndefined();
    expect(root.dataset.scrollbar).toBeUndefined();
    unmount();
  });

  it("reveals on pointer hover/move, fades after 1s stillness, and fades immediately on leave", () => {
    const { first, root, unmount } = setup();
    const contentChild = first.appendChild(document.createElement("span"));

    dispatchPointer(contentChild, "pointermove", { clientX: 50, clientY: 50 });
    expect(first.dataset.scrollbar).toBe("visible");

    vi.advanceTimersByTime(SCROLLBAR_IDLE_MS);
    expect(first.dataset.scrollbar).toBe("fading");

    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(first.dataset.scrollbar).toBeUndefined();

    // Moving again wakes it back up; leaving root starts fade immediately.
    dispatchPointer(contentChild, "pointermove", { clientX: 60, clientY: 50 });
    expect(first.dataset.scrollbar).toBe("visible");

    dispatchPointer(root, "pointerleave");
    expect(first.dataset.scrollbar).toBe("fading");
    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(first.dataset.scrollbar).toBeUndefined();
    unmount();
  });

  it("holds visible indefinitely while hovering the scrollbar edge hotzone or dragging the thumb", () => {
    const { first, unmount } = setup();
    // Right edge of `first` is x = 208; hotzone is [192, 210].
    dispatchPointer(first, "pointermove", { clientX: 202, clientY: 60 });
    expect(first.dataset.scrollbar).toBe("visible");

    vi.advanceTimersByTime(SCROLLBAR_IDLE_MS * 3);
    expect(first.dataset.scrollbar).toBe("visible");

    // Dragging the scrollbar keeps it visible even if the pointer moves outside.
    fireEvent.mouseDown(first, { button: 0, clientX: 204, clientY: 60 });
    dispatchPointer(first, "pointerout", { clientX: 300, clientY: 60, relatedTarget: null });
    vi.advanceTimersByTime(SCROLLBAR_IDLE_MS * 2);
    expect(first.dataset.scrollbar).toBe("visible");

    // Releasing outside fades immediately.
    fireEvent.mouseUp(window, { button: 0, clientX: 300, clientY: 60 });
    expect(first.dataset.scrollbar).toBe("fading");
    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(first.dataset.scrollbar).toBeUndefined();
    unmount();
  });

  it("fades all active scrollbars immediately on window blur", () => {
    const { first, second, unmount } = setup();
    fireEvent.scroll(first);
    fireEvent.scroll(second);
    expect(first.dataset.scrollbar).toBe("visible");
    expect(second.dataset.scrollbar).toBe("visible");

    window.dispatchEvent(new Event("blur"));
    expect(first.dataset.scrollbar).toBe("fading");
    expect(second.dataset.scrollbar).toBe("fading");

    vi.advanceTimersByTime(SCROLLBAR_FADE_MS);
    expect(first.dataset.scrollbar).toBeUndefined();
    expect(second.dataset.scrollbar).toBeUndefined();
    unmount();
  });

  it("ignores embedded editor, hidden-scrollbar tab strips, clipped overflow:hidden text, and non-overflowing root", () => {
    const { root, first, second, unmount } = setup();
    first.dataset.canvasHost = "true";
    fireEvent.scroll(second);
    fireEvent.scroll(first);
    dispatchPointer(second, "pointermove", { clientX: 50, clientY: 50 });

    const tabs = makeOverflowing(root.appendChild(document.createElement("div")), {
      overflowX: "auto",
      overflowY: "hidden",
      scrollWidth: 600,
    });
    tabs.className = "dx-document-tabs";
    fireEvent.scroll(tabs);
    dispatchPointer(tabs, "pointermove", { clientX: 50, clientY: 10 });

    const clipped = makeOverflowing(root.appendChild(document.createElement("span")), {
      overflowX: "hidden",
      overflowY: "hidden",
      scrollWidth: 400,
    });
    dispatchPointer(clipped, "pointermove", { clientX: 20, clientY: 20 });

    fireEvent.scroll(root.appendChild(document.createTextNode("text")));
    fireEvent.scroll(root);
    expect(vi.getTimerCount()).toBe(0);
    expect(tabs.dataset.scrollbar).toBeUndefined();
    expect(clipped.dataset.scrollbar).toBeUndefined();

    Object.defineProperty(root, "scrollWidth", { configurable: true, value: 250 });
    fireEvent.scroll(root);
    expect(root.dataset.scrollbar).toBe("visible");
    unmount();
  });

  it("removes listeners, timers and marks on unmount, including detached targets", () => {
    const { first, second, unmount } = setup();
    fireEvent.scroll(first);
    fireEvent.scroll(second);
    second.remove();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(second.dataset.scrollbar).toBeUndefined();
    fireEvent.scroll(first);
    expect(first.dataset.scrollbar).toBeUndefined();
  });
});
