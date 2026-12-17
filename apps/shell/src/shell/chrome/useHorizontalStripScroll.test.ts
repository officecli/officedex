import { fireEvent, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useHorizontalStripScroll } from "./useHorizontalStripScroll";

function setupStrip({ clientWidth = 200, scrollWidth = 500 }: { clientWidth?: number; scrollWidth?: number } = {}) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  let left = 0;
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "scrollLeft", {
    configurable: true,
    get: () => left,
    set: (value: number) => {
      left = Math.max(0, Math.min(Math.max(0, scrollWidth - clientWidth), value));
    },
  });
  const ref = { current: el };
  const hook = renderHook(({ syncKey }) => useHorizontalStripScroll(ref, syncKey), {
    initialProps: { syncKey: "a,b,c" },
  });
  return {
    el,
    rerender: (syncKey: string) => hook.rerender({ syncKey }),
    unmount: () => {
      hook.unmount();
      el.remove();
    },
  };
}

describe("useHorizontalStripScroll", () => {
  it("tracks left and right overflow fade markers across scroll positions", () => {
    const { el, unmount } = setupStrip({ clientWidth: 200, scrollWidth: 500 });
    expect(el.dataset.overflowLeft).toBeUndefined();
    expect(el.dataset.overflowRight).toBe("true");

    el.scrollLeft = 120;
    fireEvent.scroll(el);
    expect(el.dataset.overflowLeft).toBe("true");
    expect(el.dataset.overflowRight).toBe("true");

    el.scrollLeft = 300;
    fireEvent.scroll(el);
    expect(el.dataset.overflowLeft).toBe("true");
    expect(el.dataset.overflowRight).toBeUndefined();
    unmount();
  });

  it("clears both markers when tabs fit without overflowing", () => {
    const { el, unmount } = setupStrip({ clientWidth: 400, scrollWidth: 320 });
    expect(el.dataset.overflowLeft).toBeUndefined();
    expect(el.dataset.overflowRight).toBeUndefined();
    unmount();
  });

  it("translates vertical mouse wheel into horizontal scrollLeft without hijacking horizontal trackpad swipes", () => {
    const { el, unmount } = setupStrip({ clientWidth: 200, scrollWidth: 500 });

    const vertical = new WheelEvent("wheel", { deltaY: 120, deltaX: 0, cancelable: true });
    el.dispatchEvent(vertical);
    expect(vertical.defaultPrevented).toBe(true);
    expect(el.scrollLeft).toBe(120);
    expect(el.dataset.overflowLeft).toBe("true");

    // Native horizontal swipe passes through untouched.
    const horizontal = new WheelEvent("wheel", { deltaY: 5, deltaX: 80, cancelable: true });
    el.dispatchEvent(horizontal);
    expect(horizontal.defaultPrevented).toBe(false);
    expect(el.scrollLeft).toBe(120);

    // At the left boundary, upward wheel does not prevent default.
    el.scrollLeft = 0;
    const atStart = new WheelEvent("wheel", { deltaY: -60, deltaX: 0, cancelable: true });
    el.dispatchEvent(atStart);
    expect(atStart.defaultPrevented).toBe(false);
    unmount();
  });
});
