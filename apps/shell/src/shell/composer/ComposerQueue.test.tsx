import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentTask } from "../../shared/uiPort";
import { ComposerQueue } from "./ComposerQueue";

afterEach(cleanup);

it("does not send a queued message while the restored turn is waiting for approval", () => {
  const task = { id: "turn", status: "awaiting-review", queued: [{ id: "one", text: "Next" }] } as AgentTask;
  const change = vi.fn();
  const controls = { change, remove: vi.fn() };
  const view = render(<ComposerQueue task={task} running={false} controls={controls} />);
  const send = screen.getByRole("button", { name: "Send now" });
  expect(send).toBeDisabled();
  fireEvent.click(send);
  expect(change).not.toHaveBeenCalled();
  view.rerender(<ComposerQueue task={{ ...task, status: "done" }} running={false} controls={controls} />);
  expect(send).toBeEnabled();
});

it("keeps the edit through IME and a rejected Host save, then offers move, send now and remove", async () => {
  const task = {
    id: "turn", conversationId: "chat", acceptsSteering: true,
    queued: [{ id: "one", text: "First", canSteer: true }, { id: "two", text: "Second" }],
  } as AgentTask;
  const change = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const remove = vi.fn().mockResolvedValue(true);
  render(<ComposerQueue task={task} running controls={{ change, remove }} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Edit queued message" })[0]);
  const field = screen.getByRole("textbox", { name: "Edit queued message" });
  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: "编辑标题" } });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 229 });
  expect(change).not.toHaveBeenCalled();
  fireEvent.compositionEnd(field);
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(field).toBeEnabled());
  expect(field).toHaveValue("编辑标题");
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(change.mock.calls[0]).toEqual(change.mock.calls[1]);

  fireEvent.click(screen.getAllByRole("button", { name: "Move message up" })[1]);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Send now" })[0]).toBeEnabled());
  expect(change).toHaveBeenCalledWith("two", { operationId: expect.any(String), beforeId: "one" });
  expect(screen.getAllByRole("button", { name: "Send now" })[1]).toBeDisabled();
  fireEvent.click(screen.getAllByRole("button", { name: "Send now" })[0]);
  const removeButton = screen.getAllByRole("button", { name: "Remove" })[1];
  await waitFor(() => expect(removeButton).toBeEnabled());
  expect(change).toHaveBeenCalledWith("one", { send: true, turnId: "turn" });
  fireEvent.click(removeButton);
  await waitFor(() => expect(remove).toHaveBeenCalledWith("two"));
});
