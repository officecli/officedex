import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { initialShellState } from "../state/shellReducer";

const mocks = vi.hoisted(() => ({ save: vi.fn(), dispatch: vi.fn(), file: { id: "deck", name: "OD23.pptx" }, focused: false, docked: true }));
const windowPort = vi.hoisted(() => ({
  onSaveRequested: vi.fn<(listener: () => void) => () => void>(),
  onFocusShortcut: vi.fn<(listener: (key: "f" | "j") => void) => () => void>(),
  setFocusShortcuts: vi.fn(),
  onToggleSidebarRequested: vi.fn<(listener: () => void) => () => void>(),
}));
vi.mock("../port/PortContext", () => ({ usePort: () => ({ window: windowPort }) }));
vi.mock("./useFileActions", () => ({ useFileActions: () => ({ save: mocks.save }) }));
vi.mock("../nav/useLibraryActions", () => ({ useLibraryActions: () => ({ openFromDisk: vi.fn() }) }));
vi.mock("../state/ShellContext", () => ({ useShell: () => ({
  dispatch: mocks.dispatch, activeFile: mocks.file,
  state: { ...initialShellState, page: "editor", activeFileId: "deck", localChatOpen: mocks.docked, chatMode: mocks.focused ? "focus" : "docked" },
}) }));

afterEach(() => {
  cleanup();
  document.querySelectorAll("iframe").forEach(frame => frame.remove());
  mocks.focused = false;
  mocks.docked = true;
  vi.clearAllMocks();
});

it("reserves J for focus mode, including events relayed from an isolated native frame", () => {
  let handle!: (key: "f" | "j") => void;
  windowPort.onFocusShortcut.mockImplementation(listener => { handle = listener; return vi.fn(); });
  const hook = renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  expect(windowPort.setFocusShortcuts).toHaveBeenLastCalledWith(true, false);
  handle("j");
  expect(mocks.dispatch).not.toHaveBeenCalled();
  handle("f");
  expect(mocks.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "toggle-focus" }));
  mocks.focused = true;
  hook.rerender();
  expect(windowPort.setFocusShortcuts).toHaveBeenLastCalledWith(true, true);
  handle("j");
  expect(mocks.dispatch).toHaveBeenLastCalledWith({ type: "toggle-focus-peek" });
  hook.unmount();
  expect(windowPort.setFocusShortcuts).toHaveBeenLastCalledWith(false, false);
});

it("only takes modified Shift+F in a chat and leaves Find and backslash alone", () => {
  const hook = renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  function press(init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { key: "F", shiftKey: true, bubbles: true, cancelable: true, ...init });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  }
  expect(press({ metaKey: true, key: "Ф", code: "KeyF" })).toBe(true);
  expect(press({ ctrlKey: true })).toBe(true);
  expect(press({ metaKey: true, shiftKey: false, key: "\\" })).toBe(false);
  expect(press({ ctrlKey: true, shiftKey: false })).toBe(false);
  expect(press({ metaKey: true, altKey: true })).toBe(false);
  mocks.docked = false;
  hook.rerender();
  expect(windowPort.setFocusShortcuts).toHaveBeenLastCalledWith(false, false);
  expect(press({ metaKey: true })).toBe(false);
  expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggle-focus" }));
});

it("saves through the same host action from slide title, notes and shell focus, exactly once", async () => {
  const hook = renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  const frame = document.createElement("iframe"); document.body.append(frame);
  frame.contentDocument!.body.innerHTML = '<div contenteditable="true">Slide title</div><textarea>Notes</textarea>';
  await act(async () => {}); // MutationObserver binds the newly mounted frame.
  const editorSave = vi.fn(); frame.contentWindow!.addEventListener("keydown", editorSave);
  const press = (element: Element, patch = {}) => {
    const event = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true, ...patch });
    element.dispatchEvent(event); return event;
  };
  for (const target of [frame.contentDocument!.querySelector("div")!, frame.contentDocument!.querySelector("textarea")!, document.body]) {
    expect(press(target).defaultPrevented).toBe(true);
  }
  expect(mocks.save).not.toHaveBeenCalled(); // no binding on the iframe event stack
  await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(3));
  expect(mocks.save).toHaveBeenLastCalledWith(mocks.file, { quiet: true });
  expect(editorSave).not.toHaveBeenCalled();
  press(document.body, { shiftKey: true }); press(document.body, { altKey: true }); press(document.body, { isComposing: true });
  expect(mocks.save).toHaveBeenCalledTimes(3);
  hook.unmount(); press(document.body);
  expect(mocks.save).toHaveBeenCalledTimes(3);
});

it("removes listeners from unmounted editor frames", async () => {
  const frame = document.createElement("iframe"); document.body.append(frame);
  const win = frame.contentWindow!;
  const remove = vi.spyOn(win, "removeEventListener");
  renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  frame.remove();
  await waitFor(() => expect(remove).toHaveBeenCalledWith("keydown", expect.any(Function), true));
});

it("N24-04 native menu Save reaches the same action with editor focus and unsubscribes", () => {
  const dispose = vi.fn(); let callback!: () => void;
  windowPort.onSaveRequested.mockImplementationOnce(listener => { callback = listener; return dispose; });
    const hook = renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
    callback();
    expect(mocks.save).toHaveBeenCalledWith(mocks.file, { quiet: true });
    hook.unmount(); expect(dispose).toHaveBeenCalledOnce();
});


it("exports even when the editor has already claimed Cmd+S for its own session flush", async () => {
  const frame = document.createElement("iframe"); document.body.append(frame);
  frame.contentDocument!.body.innerHTML = '<textarea>Notes</textarea>';
  const editorFlush = vi.fn((event: KeyboardEvent) => event.preventDefault());
  frame.contentWindow!.addEventListener("keydown", editorFlush, true);
  renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  const event = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
  frame.contentDocument!.querySelector("textarea")!.dispatchEvent(event);
  expect(editorFlush).toHaveBeenCalledOnce();
  expect(event.defaultPrevented).toBe(true);
  expect(mocks.save).not.toHaveBeenCalled();
  await waitFor(() => expect(mocks.save).toHaveBeenCalledExactlyOnceWith(mocks.file, { quiet: true }));
});

it("toggles the sidebar on Option+Cmd+S / Ctrl+Alt+S (including macOS deadkey 'ß' and inside editors) without intercepting Cmd+B", async () => {
  const disposeNative = vi.fn();
  let nativeToggle!: () => void;
  windowPort.onToggleSidebarRequested.mockImplementationOnce(listener => { nativeToggle = listener; return disposeNative; });
  const hook = renderHook(() => useKeyboardShortcuts({ onNew: vi.fn() }));
  const frame = document.createElement("iframe"); document.body.append(frame);
  frame.contentDocument!.body.innerHTML = '<div contenteditable="true">Paragraph</div>';
  await act(async () => {});

  // macOS Option+Cmd+S often reports key "ß" with code "KeyS".
  const macInEditor = new KeyboardEvent("keydown", { key: "ß", code: "KeyS", metaKey: true, altKey: true, bubbles: true, cancelable: true });
  frame.contentDocument!.querySelector("div")!.dispatchEvent(macInEditor);
  expect(macInEditor.defaultPrevented).toBe(true);
  expect(mocks.dispatch).toHaveBeenCalledWith({ type: "toggle-nav" });

  // Windows/Linux Ctrl+Alt+S.
  const winInShell = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
  document.body.dispatchEvent(winInShell);
  expect(winInShell.defaultPrevented).toBe(true);
  expect(mocks.dispatch).toHaveBeenCalledTimes(2);

  // Cmd+B stays free for Bold in editors.
  const bold = new KeyboardEvent("keydown", { key: "b", code: "KeyB", metaKey: true, bubbles: true, cancelable: true });
  frame.contentDocument!.querySelector("div")!.dispatchEvent(bold);
  expect(bold.defaultPrevented).toBe(false);
  expect(mocks.dispatch).toHaveBeenCalledTimes(2);

  // Native Electron relay reaches the same action and cleans up on unmount.
  nativeToggle();
  expect(mocks.dispatch).toHaveBeenCalledTimes(3);
  expect(mocks.dispatch).toHaveBeenLastCalledWith({ type: "toggle-nav" });
  hook.unmount();
  expect(disposeNative).toHaveBeenCalledOnce();
});
