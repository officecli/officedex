import { hasChat, showsFocusLauncher, workspaceClosed, type ShellState } from "./shellReducer";

/**
 * The state classes `#dx-workspace` carries — OD-UI-1.2 §03.
 *
 * The design's stylesheets lay the three columns out from these: which are on
 * screen, which side the conversation is on, and whether focus is active. They are
 * derived here, in one function, because the stylesheets and the gate that
 * checks them (`test/combinationSelectors.test.ts`) both need to know exactly
 * which combinations can occur, and a list kept in two places is two lists.
 */
export const WORKSPACE_STATE_CLASSES = [
  "dx-compact",
  "dx-with-chat",
  "dx-chat-right",
  "dx-workspace-closed",
  "dx-focus",
  "dx-focus-peek",
  "dx-at-home",
  "dx-at-settings",
  "dx-at-local",
] as const;

export type WorkspaceStateClass = (typeof WORKSPACE_STATE_CLASSES)[number];

export function workspaceClasses(state: ShellState): WorkspaceStateClass[] {
  const chat = hasChat(state);
  const focus = showsFocusLauncher(state);
  const on: Record<WorkspaceStateClass, boolean> = {
    "dx-compact": state.navCollapsed,
    "dx-with-chat": chat,
    // Which side is a preference, kept while no conversation is open.
    "dx-chat-right": state.chatPosition === "right",
    "dx-workspace-closed": workspaceClosed(state),
    "dx-focus": focus,
    "dx-focus-peek": focus && state.focusPeek,
    "dx-at-home": state.page === "home",
    "dx-at-settings": state.page === "settings",
    "dx-at-local": state.page === "local",
  };
  return WORKSPACE_STATE_CLASSES.filter((name) => on[name]);
}
