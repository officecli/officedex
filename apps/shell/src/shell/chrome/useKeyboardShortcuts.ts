import { useEffect } from "react";
import { listenToShortcutDocuments } from "./shortcutDocuments";

import { useLibraryActions } from "../nav/useLibraryActions";
import { useShell } from "../state/ShellContext";
import { useFileActions } from "./useFileActions";
import { usePort } from "../port/PortContext";
import { menuIsOpen, modalIsOpen, popoverIsOpen } from "../kit/layers";
import { hasChat, showsFocusLauncher } from "../state/shellReducer";

/**
 * Application shortcuts — OD-UI-1.2 §13.
 *
 *   ⌘O  open a file        ⌘N  New         ⌘S  save the document on screen
 *   ⌘,  Settings           ⌘W  close the document (see `DocumentTabs`)
 *
 * ⌘S belongs to the document: it is handled here only while one is on screen,
 * and it saves through the editor first, so the conversation can never take it.
 * Shortcuts that belong to an editor — and ⌘F, which searches whatever has
 * focus — are left to whatever has focus.
 */
export function useKeyboardShortcuts({
  onNew,
  onSearch,
  enabled = true,
}: {
  onNew: () => void;
  onSearch?: () => void;
  enabled?: boolean;
}) {
  const library = useLibraryActions();
  const { dispatch, activeFile, state } = useShell();
  const { save } = useFileActions();
  const { window: windowPort } = usePort();

  const toggleFocus = state.chatMode === "focus" || hasChat(state);
  const togglePeek = showsFocusLauncher(state);
  const peekOpen = togglePeek && state.focusPeek;
  useEffect(() => {
    windowPort.setFocusShortcuts?.(enabled && toggleFocus, enabled && togglePeek);
    return () => windowPort.setFocusShortcuts?.(false, false);
  }, [windowPort, enabled, toggleFocus, togglePeek]);

  useEffect(() => {
    if (!enabled) return;
    const focusShortcut = (key: string) => {
      if (modalIsOpen() || menuIsOpen() || popoverIsOpen()) return false;
      if (key === "f" && toggleFocus) dispatch({ type: "toggle-focus", narrow: window.innerWidth <= 960 });
      else if (key === "j" && togglePeek) dispatch({ type: "toggle-focus-peek" });
      else return false;
      return true;
    };
    const toggleSidebar = () => {
      if (modalIsOpen() || menuIsOpen() || popoverIsOpen()) return false;
      dispatch({ type: "toggle-nav" });
      return true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && peekOpen && !event.isComposing && !event.defaultPrevented &&
          !modalIsOpen() && !menuIsOpen() && !popoverIsOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        dispatch({ type: "close-focus-peek" });
        return;
      }
      if (event.isComposing || event.repeat || !(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      // Global sidebar toggle: Option+Cmd+S (macOS) / Ctrl+Alt+S (Windows/Linux).
      // Check `event.code` too because Option+S on macOS produces "ß" in `event.key`.
      if (event.altKey) {
        if (!event.shiftKey && event.metaKey !== event.ctrlKey && (event.code === "KeyS" || key === "s") && toggleSidebar()) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      // The embedded editor may already prevent Cmd+S while flushing its
      // session. That is not a disk save: the shell must still export it.
      if (event.defaultPrevented && !(key === "s" && !event.shiftKey && activeFile)) return;
      if (modalIsOpen()) return;
      if ((event.shiftKey && (event.code === "KeyF" || key === "f") && focusShortcut("f")) ||
          (!event.shiftKey && key === "j" && focusShortcut("j"))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (key === "k" && !event.shiftKey && onSearch) {
        event.preventDefault();
        onSearch();
      } else if (key === "o") {
        event.preventDefault();
        void library.openFromDisk();
      } else if (key === "n" && !event.shiftKey) {
        event.preventDefault();
        onNew();
      } else if (key === ",") {
        event.preventDefault();
        dispatch({ type: "go", page: "settings" });
      } else if (key === "s" && !event.shiftKey && activeFile) {
        event.preventDefault();
        // The shell owns persistence; prevent a second editor-local save.
        event.stopImmediatePropagation();
        // The same path as the Save button, so a refused write is recorded
        // against the file and shown with a Retry rather than lost; quiet,
        // because ⌘S has never announced itself.
        window.setTimeout(() => { void save(activeFile, { quiet: true }); }, 0);
      }
    };
    const removeKeys = listenToShortcutDocuments(window, onKeyDown);
    const removeSave = windowPort.onSaveRequested?.(() => {
      if (activeFile) void save(activeFile, { quiet: true });
    });
    const removeFocus = windowPort.onFocusShortcut?.(focusShortcut);
    const removeToggleSidebar = windowPort.onToggleSidebarRequested?.(() => {
      toggleSidebar();
    });
    return () => { removeKeys(); removeSave?.(); removeFocus?.(); removeToggleSidebar?.(); };
  }, [windowPort, library, dispatch, activeFile, save, onNew, onSearch, enabled, toggleFocus, togglePeek, peekOpen]);
}
