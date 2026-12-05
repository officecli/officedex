import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FileMeta } from "../../shared/uiPort";
import { SEED_FOLDER_ID, seedFiles } from "../port/fake/seed";
import { renderShell } from "../test/renderShell";
import { resetComposerDrafts } from "./Composer";
import { imageEditKey, readImageEdit } from "./imageEditRecovery";

const image = (id: string): FileMeta => ({
  id, name: `${id}.png`, type: "image", folderId: SEED_FOLDER_ID, createdAt: 0, updatedAt: 0,
  lastOpenedAt: null, pinned: false, dirty: false,
});
const key = (id: string) => imageEditKey(SEED_FOLDER_ID, id);
async function open(keepStorage = false) {
  const shell = await renderShell({ files: [...seedFiles(), image("a"), image("b")], fastAgent: true, keepStorage });
  const send = vi.spyOn(shell.port.agent, "send").mockResolvedValue(undefined);
  await shell.dispatch({ type: "open-chat", chat: { folderId: SEED_FOLDER_ID, conversationId: null } });
  const chat = () => within(shell.view.container.querySelector<HTMLElement>("#dx-conversation")!);
  return { ...shell, send, chat, input: () => chat().getByRole("textbox") };
}

afterEach(() => { cleanup(); resetComposerDrafts(); localStorage.clear(); });

it("recovers only the explicitly opened base after losing renderer memory, and sends only on request", async () => {
  const before = await open();
  await before.dispatch({ type: "open-file", fileId: "a" });
  fireEvent.change(before.input(), { target: { value: "Keep the desk, warm the light" } });
  await before.dispatch({ type: "open-file", fileId: "b" });
  expect(before.input()).toHaveValue("");
  fireEvent.change(before.input(), { target: { value: "Cooler light" } });
  await before.dispatch({ type: "open-file", fileId: "file-plan" });
  expect(before.input()).toHaveValue("");
  fireEvent.change(before.input(), { target: { value: "Ordinary message" } });
  expect(readImageEdit(imageEditKey("another-project", "a"))).toBeUndefined();
  before.view.unmount();
  resetComposerDrafts();
  const after = await open(true);
  await after.dispatch({ type: "open-file", fileId: "file-plan" });
  expect(after.input()).toHaveValue("");
  await after.dispatch({ type: "open-file", fileId: "a" });
  expect(after.input()).toHaveValue("Keep the desk, warm the light");
  expect(after.send).not.toHaveBeenCalled();
  fireEvent.click(after.chat().getByTitle("Send message"));
  expect(after.send).toHaveBeenCalledWith(expect.objectContaining({
    imageGeneration: expect.objectContaining({ baseFileId: "a", prompt: "Keep the desk, warm the light" }),
  }));
  await waitFor(() => expect(readImageEdit(key("a"))).toBeUndefined());
  expect(readImageEdit(key("b"))?.text).toBe("Cooler light");
});

it("keeps an outstanding edit recoverable and preserves typing during its dispatch", async () => {
  const shell = await open();
  await shell.dispatch({ type: "open-file", fileId: "a" });
  let finish!: () => void;
  shell.send.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  fireEvent.change(shell.input(), { target: { value: "First instruction" } });
  fireEvent.click(shell.chat().getByTitle("Send message"));
  fireEvent.keyDown(shell.input(), { key: "Enter" });
  expect(shell.send).toHaveBeenCalledTimes(1);
  expect(readImageEdit(key("a"))?.text).toBe("First instruction");
  fireEvent.change(shell.input(), { target: { value: "New instruction" } });
  await act(async () => finish());
  expect(readImageEdit(key("a"))?.text).toBe("New instruction");
});

it("requires explicit removal of an unavailable attachment before a recovered instruction can send", async () => {
  const before = await open();
  await before.dispatch({ type: "open-file", fileId: "a" });
  fireEvent.change(before.input(), { target: { value: "Match the attached example" } });
  const file = new File(["example"], "example.jpg", { type: "image/jpeg" });
  fireEvent.change(before.view.container.querySelector('#dx-conversation input[type=file]:not([accept]):not([webkitdirectory])')!, { target: { files: [file] } });
  expect(readImageEdit(key("a"))?.missing).toEqual(["example.jpg"]);
  before.view.unmount();
  resetComposerDrafts();
  const after = await open(true);
  await after.dispatch({ type: "open-file", fileId: "a" });
  expect(after.input()).toHaveValue("Match the attached example");
  expect(after.chat().getByTitle("Send message")).toBeDisabled();
  fireEvent.keyDown(after.input(), { key: "Enter" });
  expect(after.send).not.toHaveBeenCalled();
  fireEvent.click(after.chat().getByRole("button", { name: /remove.*example.jpg/i }));
  expect(after.chat().getByTitle("Send message")).toBeEnabled();
  expect(after.send).not.toHaveBeenCalled();
  fireEvent.change(after.input(), { target: { value: "" } });
  expect(readImageEdit(key("a"))).toBeUndefined();
});
