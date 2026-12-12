import { cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { prototypeFiles, prototypeFolders, prototypeRun } from "../port/fake/prototypeSeed";
import { chatTurnFixture } from "../dev/chatTurnFixture";
import { renderShell } from "../test/renderShell";
import { focusLauncherStatus, useUnseenOutput } from "./DexLauncher";
import type { AgentTask } from "../../shared/uiPort";

afterEach(cleanup);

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
