import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShellScrollbars } from "./useShellScrollbars";

function setup() {
  const root = document.createElement("div");
  const first = root.appendChild(document.createElement("div"));
  const second = first.appendChild(document.createElement("textarea"));
  const ref = { current: root };
  const { unmount } = renderHook(() => useShellScrollbars(ref));
  return { root, first, second, unmount };
}

describe("useShellScrollbars", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("captures non-bubbling scrolls and debounces each target independently", () => {
    const { root, first, second } = setup();
    fireEvent.scroll(second);
    expect(second.dataset.scrolling).toBe("true");
    expect(first.dataset.scrolling).toBeUndefined();
    fireEvent.scroll(first);
    vi.advanceTimersByTime(600);
    fireEvent.scroll(second);
    vi.advanceTimersByTime(200);
    expect(first.dataset.scrolling).toBeUndefined();
    expect(second.dataset.scrolling).toBe("true");
    vi.advanceTimersByTime(600);
    expect(second.dataset.scrolling).toBeUndefined();
    expect(root.dataset.scrolling).toBeUndefined();
  });

  it("ignores non-elements and the embedded editor; tracks the root only if it overflows", () => {
    const { root, first, second } = setup();
    first.dataset.canvasHost = "true";
    fireEvent.scroll(second);
    fireEvent.scroll(first);
    fireEvent.scroll(root.appendChild(document.createTextNode("text")));
    fireEvent.scroll(root);
    expect(vi.getTimerCount()).toBe(0);
    Object.defineProperty(root, "scrollWidth", { value: 250 });
    fireEvent.scroll(root);
    expect(root.dataset.scrolling).toBe("true");
  });

  it("removes the capture listener, timers and marks, including on detached targets", () => {
    const { first, second, unmount } = setup();
    fireEvent.scroll(first);
    fireEvent.scroll(second);
    second.remove();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(second.dataset.scrolling).toBeUndefined();
    fireEvent.scroll(first);
    expect(first.dataset.scrolling).toBeUndefined();
  });
});
