import { expect, it, vi } from "vitest";
import { KIT_ORIGIN, KitFrames } from "./KitFrames";

it("hands the native port to its requesting frame even after switching tabs", () => {
  const container = document.body.appendChild(document.createElement("main"));
  const connect = vi.fn();
  const frames = new KitFrames(container, connect);
  const shell = "https://workspace.officedex.local";
  const dispatch = (origin: string, source: Window, type: string, id: string, ports: MessagePort[] = []) =>
    window.dispatchEvent(new MessageEvent("message", { origin, source, data: { type, id }, ports }));
  try {
    frames.add({ sessionId: "one", suite: "document" }, "One.docx", "en");
    frames.add({ sessionId: "two", suite: "sheet" }, "Two.xlsx", "zh-CN");
    const [first, second] = Array.from(container.querySelectorAll("iframe"));
    const sendFirst = vi.spyOn(first.contentWindow!, "postMessage").mockImplementation(() => {});
    const sendSecond = vi.spyOn(second.contentWindow!, "postMessage").mockImplementation(() => {});
    frames.show("one");
    dispatch(KIT_ORIGIN, first.contentWindow!, "kit:connect", "one");
    frames.show("two");
    expect(first.hidden).toBe(true);
    expect(second.hidden).toBe(false);
    expect(connect.mock.calls).toEqual([["one"]]);
    const port = { close: vi.fn() } as unknown as MessagePort;
    dispatch(shell, window, "host:port", "one", [port]);
    expect(sendFirst).toHaveBeenCalledExactlyOnceWith({ type: "kit:port", sessionId: "one" }, KIT_ORIGIN, [port]);
    expect(sendSecond).not.toHaveBeenCalled();

    dispatch(KIT_ORIGIN, second.contentWindow!, "kit:connect", "two");
    frames.remove("two");
    dispatch(shell, window, "host:port", "two", [port]);
    expect(port.close).toHaveBeenCalledOnce();
  } finally {
    frames.dispose();
    container.remove();
  }
});

it("keeps scratch editors inert and busy, and unlocks the final frame once ready", () => {
  const container = document.body.appendChild(document.createElement("main"));
  const scratch = container.appendChild(document.createElement("div"));
  const frames = new KitFrames(container, vi.fn());
  try {
    frames.add({ sessionId: "scratch", suite: "sheet" }, "Live workbook", "en", scratch);
    expect(scratch).toHaveAttribute("inert");
    expect(scratch).toHaveAttribute("aria-busy", "true");
    const final = frames.add({ sessionId: "final", suite: "sheet" }, "Final.xlsx", "en");
    frames.setPending("final", true);
    expect(final).toHaveAttribute("inert");
    expect(final).toHaveAttribute("aria-busy", "true");
    frames.setPending("final", false);
    expect(final).not.toHaveAttribute("inert");
    expect(final).not.toHaveAttribute("aria-busy");
  } finally {
    frames.dispose();
    container.remove();
  }
});
