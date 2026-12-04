import { act, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { KitSlideStage } from "./KitSlideStage";

afterEach(() => vi.unstubAllGlobals());

it("subscribes to the active session, displays only its task, and releases the stream on exit", async () => {
  let socket!: Socket;
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    send = vi.fn();
    close = vi.fn();
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: URL) { socket = this; }
  }
  vi.stubGlobal("WebSocket", Socket);
  const token = "a".repeat(64);
  const view = render(<KitSlideStage sessionId="conversation" taskId="deck"
    connection={async () => ({ origin: "http://127.0.0.1:50123", token })} />);
  await waitFor(() => expect(socket?.onopen).toBeTypeOf("function"));
  socket.onopen!();
  expect(socket.url.href).toBe("ws://127.0.0.1:50123/v1/stream");
  expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
    { type: "auth", token }, { type: "session.subscribe", sessionId: "conversation" },
  ]);
  const frame = (sessionId: string, taskId: string, text: string) => act(() => socket.onmessage!({ data: JSON.stringify({
    type: "pptx.vibe_ops", sessionId, taskId, slideIndex: 2, phase: "ready",
    svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${text}</text></svg>`,
  }) }));
  frame("other", "deck", "wrong");
  frame("conversation", "other", "wrong");
  expect(view.container.querySelector(".shell-streamed-slide")).toBeNull();
  frame("conversation", "deck", "third slide");
  await waitFor(() => expect(decodeURIComponent(view.container.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? ""))
    .toContain("third slide"));
  view.unmount();
  expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toEqual({ type: "session.unsubscribe", sessionId: "conversation" });
  expect(socket.close).toHaveBeenCalledOnce();
});
