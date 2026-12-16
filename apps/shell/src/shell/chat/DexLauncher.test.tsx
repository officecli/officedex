import { cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { prototypeFiles, prototypeFolders, prototypeRun } from "../port/fake/prototypeSeed";
import { chatTurnFixture } from "../dev/chatTurnFixture";
import { renderShell } from "../test/renderShell";
import { focusLauncherStatus, useUnseenOutput } from "./DexLauncher";
import type { AgentTask } from "../../shared/uiPort";

afterEach(cleanup);

it("sleeps without a second approval listener and refreshes the same rich input on wake", async () => {
  const view = await renderShell({ folders: prototypeFolders(), files: prototypeFiles() });
  await view.dispatch({ type: "open-chat", chat: { folderId: "launch", conversationId: "keep-alive" } });
  const find = (selector: string) => view.view.container.querySelector<HTMLElement>(selector);
  const pane = find("#dx-conversation")!;
  const input = find("#dx-conversation [data-draft]")!;
  fireEvent.change(input, { target: { value: "Start" } });
  for (const text of ["Edited in peek", ""]) {
    await view.dispatch({ type: "toggle-focus" });
    expect(pane.hasAttribute("inert")).toBe(true);
    expect(pane.getAttribute("aria-hidden")).toBe("true");
    expect(pane.querySelector(".dx-approval-announcement")).toBeNull();
    await view.dispatch({ type: "toggle-focus-peek" });
    expect(find("#dx-focus-panel .dx-approval-announcement")).not.toBeNull();
    expect(find("[data-act=expand-focus]")?.getAttribute("aria-keyshortcuts")).toBe("Shift+Meta+F Control+Shift+F");
    const peek = find("#dx-focus-panel [data-draft]")!;
    expect(peek.textContent).toBe(input.textContent);
    fireEvent.change(peek, { target: { value: text } });
    await view.dispatch({ type: "toggle-focus" });
    expect(find("#dx-conversation")).toBe(pane);
    expect(pane.hasAttribute("inert")).toBe(false);
    expect(pane.hasAttribute("aria-hidden")).toBe(false);
    expect(find("#dx-conversation [data-draft]")).toBe(input);
    expect(input.textContent).toBe(text);
  }
  await view.dispatch({ type: "toggle-focus" });
  await view.dispatch({ type: "go", page: "home" });
  expect(pane.isConnected).toBe(false);
});

it("announces running, unread and attention on the launcher with the right priority", async () => {
  const now = Date.now();
  for (const [status, task] of [
    ["running", prototypeRun("working", now)!],
    ["unread", chatTurnFixture("success", now)!],
    ["attention", prototypeRun("input", now)!],
  ] as const) {
    const view = await renderShell({ folders: prototypeFolders(), files: prototypeFiles(), tasks: [task] });
    await view.dispatch({ type: "open-chat", chat: { folderId: task.folderId, conversationId: task.conversationId! } });
    await view.dispatch({ type: "toggle-focus" });
    const launcher = view.view.container.querySelector<HTMLButtonElement>(".dx-focus-launcher")!;
    // A reply already seen in the dock is not new. Use the hook case below for
    // a run that completes behind a closed panel.
    await waitFor(() => expect(launcher.dataset.status).toBe(status === "unread" ? "idle" : status));
    if (status === "attention") {
      fireEvent.click(launcher);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(launcher.dataset.status).toBe("attention");
      expect(launcher.getAttribute("aria-expanded")).toBe("false");
    }
    view.view.unmount();
  }
});

it("keeps new output unread until the transcript is opened, including subsequent turns", () => {
  const now = Date.now();
  const complete = chatTurnFixture("success", now)!;
  const running = prototypeRun("working", now)!;
  const { result, rerender } = renderHook(({ task, visible }: { task: AgentTask; visible: boolean }) =>
    useUnseenOutput(task, visible), { initialProps: { task: running, visible: false } });
  const status = (task: AgentTask) => focusLauncherStatus(task, false, result.current);
  expect(status(running)).toBe("running");
  rerender({ task: complete, visible: false });
  expect(status(complete)).toBe("unread");
  rerender({ task: complete, visible: true });
  rerender({ task: complete, visible: false });
  expect(status(complete)).toBe("idle");
  const followUp = { ...complete, finishedAt: now + 1000 };
  rerender({ task: followUp, visible: false });
  expect(status(followUp)).toBe("unread");
});
