import { describe, expect, it } from "vitest";

import type { FileMeta } from "../../shared/uiPort";
import {
  CHAT_DEFAULT_WIDTH,
  CHAT_MAX_WIDTH,
  CHAT_MIN_WIDTH,
  hasChat,
  hydrateShellState,
  initialShellState,
  NAV_WIDTH,
  navMaxWidth,
  sameChat,
  shellReducer,
  showsEditor,
  showsTabStrip,
  tabIsChat,
  toPersisted,
  workspaceClosed,
  type ChatRef,
  type ShellAction,
  type ShellState,
} from "./shellReducer";

const run = (state: ShellState, ...actions: ShellAction[]) => actions.reduce(shellReducer, state);

it("opens MCPs as a top-level page", () => {
  expect(run(initialShellState, { type: "go", page: "mcps" }).page).toBe("mcps");
});

const PLAN: ChatRef = { folderId: "launch", conversationId: "plan" };
const SALES: ChatRef = { folderId: "launch", conversationId: "sales" };
const NEW_CHAT: ChatRef = { folderId: "launch", conversationId: null };

const file = (id: string): FileMeta => ({
  id,
  name: `${id}.docx`,
  type: "doc",
  folderId: "launch",
  createdAt: 0,
  updatedAt: 0,
  lastOpenedAt: null,
  dirty: false,
  pinned: false,
});

describe("launch", () => {
  it("lands on Home with the sidebar showing, no conversation and no tabs (§02)", () => {
    expect(initialShellState).toMatchObject({
      page: "home",
      chat: null,
      navCollapsed: false,
      openFileIds: [],
      activeFileId: null,
      chatWidth: CHAT_DEFAULT_WIDTH,
      chatPosition: "left",
    });
  });
});

describe("opening a conversation (§16)", () => {
  it("shows the chat beside the project's Assets and opens no file", () => {
    const state = run(initialShellState, { type: "open-chat", chat: PLAN });
    expect(state).toMatchObject({ page: "assets", chat: PLAN, panel: "chat", workspaceOpen: true, activeFileId: null });
    expect(state.openFileIds).toEqual([]);
    expect(state.expandedFolderIds).toContain("launch");
  });

  it("does not touch the sidebar", () => {
    const hidden = run(initialShellState, { type: "toggle-nav" }, { type: "open-chat", chat: PLAN });
    expect(hidden.navCollapsed).toBe(true);
    const shown = run(initialShellState, { type: "open-chat", chat: PLAN });
    expect(shown.navCollapsed).toBe(false);
  });

  it("keeps the name of a chat that has not been spoken in, until a run names it", () => {
    const pending = run(initialShellState, { type: "open-chat", chat: NEW_CHAT, name: "  Launch copy  " });
    expect(pending.pendingChatName).toBe("Launch copy");

    const adopted = run(pending, { type: "adopt-conversation", folderId: "launch", conversationId: "c-1" });
    expect(adopted.chat).toEqual({ folderId: "launch", conversationId: "c-1" });
    expect(adopted.pendingChatName).toBeNull();
  });

  it("hands tabs opened in a new chat to the conversation it becomes", () => {
    const state = run(
      initialShellState,
      { type: "open-chat", chat: NEW_CHAT },
      { type: "open-file", fileId: "a" },
      { type: "adopt-conversation", folderId: "launch", conversationId: "c-1" },
    );
    expect(state.tabContexts.a).toEqual({ folderId: "launch", conversationId: "c-1" });
  });

  it("ignores an adoption meant for another project, or for a chat that already has an id", () => {
    const pending = run(initialShellState, { type: "open-chat", chat: NEW_CHAT });
    expect(run(pending, { type: "adopt-conversation", folderId: "other", conversationId: "x" })).toBe(pending);
    const named = run(initialShellState, { type: "open-chat", chat: PLAN });
    expect(run(named, { type: "adopt-conversation", folderId: "launch", conversationId: "x" })).toBe(named);
  });
});

describe("going somewhere else", () => {
  it("leaves the conversation and keeps the tabs", () => {
    const state = run(
      initialShellState,
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "go", page: "local" },
    );
    expect(state).toMatchObject({ page: "local", chat: null, activeFileId: null, workspaceOpen: false });
    expect(state.openFileIds).toEqual(["a"]);
  });

  it("opens Settings at the section asked for, or the last one", () => {
    const account = run(initialShellState, { type: "go", page: "settings", section: "account" });
    expect(account.settingsSection).toBe("account");
    const again = run(account, { type: "go", page: "home" }, { type: "go", page: "settings" });
    expect(again.settingsSection).toBe("account");
  });
});

describe("tabs remember how they were opened (§18)", () => {
  const twoContexts = run(
    initialShellState,
    { type: "open-local-file", fileId: "local" },
    { type: "open-chat", chat: PLAN },
    { type: "open-file", fileId: "chat" },
  );

  it("records the conversation a file was opened from, and null for Local", () => {
    expect(twoContexts.tabContexts).toEqual({ local: null, chat: PLAN });
    expect(tabIsChat(twoContexts, "chat")).toBe(true);
    expect(tabIsChat(twoContexts, "local")).toBe(false);
  });

  it("restores Local when a Local tab is activated beside a conversation", () => {
    const state = run(twoContexts, { type: "activate-file", fileId: "local" });
    expect(state).toMatchObject({ page: "editor", activeFileId: "local", chat: null, workspaceOpen: false });
  });

  it("restores the conversation when a Chat tab is activated from Local", () => {
    const state = run(twoContexts, { type: "activate-file", fileId: "local" }, { type: "activate-file", fileId: "chat" });
    expect(state).toMatchObject({ page: "editor", activeFileId: "chat", chat: PLAN, workspaceOpen: true });
  });

  it("moves between two conversations of one project", () => {
    const state = run(
      twoContexts,
      { type: "open-chat", chat: SALES },
      { type: "open-file", fileId: "forecast" },
      { type: "activate-file", fileId: "chat" },
    );
    expect(state.chat).toEqual(PLAN);
    expect(state.tabContexts.forecast).toEqual(SALES);
  });

  it("re-files a tab under the context it is opened from again", () => {
    const state = run(twoContexts, { type: "open-file", fileId: "local" });
    expect(state.tabContexts.local).toEqual(PLAN);
  });

  it("opening Local from a conversation leaves the conversation", () => {
    const state = run(initialShellState, { type: "open-chat", chat: PLAN }, { type: "open-local-file", fileId: "a" });
    expect(state).toMatchObject({ chat: null, page: "editor", activeFileId: "a" });
    expect(state.tabContexts.a).toBeNull();
  });

  it("does nothing for a file that has no tab", () => {
    expect(run(twoContexts, { type: "activate-file", fileId: "missing" })).toBe(twoContexts);
  });
});

describe("closing a tab", () => {
  it("activates the last remaining tab, in that tab's context", () => {
    const state = run(
      initialShellState,
      { type: "open-local-file", fileId: "local" },
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "chat" },
      { type: "close-file", fileId: "chat" },
    );
    expect(state).toMatchObject({ activeFileId: "local", chat: null, page: "editor" });
    expect(state.tabContexts).toEqual({ local: null });
  });

  it("returns to Assets from a conversation, and Home from Local, when nothing is left", () => {
    const chat = run(
      initialShellState,
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "close-file", fileId: "a" },
    );
    expect(chat).toMatchObject({ page: "assets", chat: PLAN, activeFileId: null });

    const local = run(initialShellState, { type: "open-local-file", fileId: "a" }, { type: "close-file", fileId: "a" });
    expect(local).toMatchObject({ page: "home", chat: null, activeFileId: null });
  });

  it("leaves the screen alone when a background tab closes", () => {
    const state = run(
      initialShellState,
      { type: "open-local-file", fileId: "a" },
      { type: "open-local-file", fileId: "b" },
      { type: "close-file", fileId: "a" },
    );
    expect(state).toMatchObject({ activeFileId: "b", page: "editor" });
    expect(state.openFileIds).toEqual(["b"]);
  });

  it("reopens the most recently closed tab first", () => {
    const state = run(
      initialShellState,
      { type: "open-local-file", fileId: "a" },
      { type: "open-local-file", fileId: "b" },
      { type: "close-file", fileId: "a" },
      { type: "close-file", fileId: "b" },
      { type: "reopen-tab" },
    );
    expect(state.activeFileId).toBe("b");
    expect(state.closedFileIds).toEqual(["a"]);
    expect(run(initialShellState, { type: "reopen-tab" })).toBe(initialShellState);
  });

  it("reorders within the strip and clamps the index", () => {
    const three = run(
      initialShellState,
      { type: "open-local-file", fileId: "a" },
      { type: "open-local-file", fileId: "b" },
      { type: "open-local-file", fileId: "c" },
    );
    expect(run(three, { type: "move-tab", fileId: "a", toIndex: 99 }).openFileIds).toEqual(["b", "c", "a"]);
    expect(run(three, { type: "move-tab", fileId: "c", toIndex: -4 }).openFileIds).toEqual(["c", "a", "b"]);
    expect(run(three, { type: "move-tab", fileId: "x", toIndex: 0 })).toBe(three);
  });
});

describe("a finished run's result (§10)", () => {
  it("adds a tab without taking the screen, and marks it unread", () => {
    const before = run(initialShellState, { type: "open-chat", chat: PLAN }, { type: "open-file", fileId: "a" });
    const state = run(before, { type: "add-tab", fileId: "result", chat: PLAN, unread: true });
    expect(state.activeFileId).toBe("a");
    expect(state.openFileIds).toEqual(["a", "result"]);
    expect(state.unreadFileIds).toEqual(["result"]);
    expect(state.tabContexts.result).toEqual(PLAN);
  });

  it("clears unread when the file is opened or its tab is activated", () => {
    const unread = run(initialShellState, { type: "add-tab", fileId: "result", chat: null, unread: true });
    expect(run(unread, { type: "activate-file", fileId: "result" }).unreadFileIds).toEqual([]);
    expect(run(unread, { type: "open-file", fileId: "result" }).unreadFileIds).toEqual([]);
    expect(run(unread, { type: "open-local-file", fileId: "other" }).unreadFileIds).toEqual(["result"]);
  });

  it("never marks the file on screen as unread", () => {
    const watching = run(initialShellState, { type: "open-local-file", fileId: "a" });
    expect(run(watching, { type: "mark-unread", fileId: "a" })).toBe(watching);
    expect(run(watching, { type: "add-tab", fileId: "a", chat: null, unread: true })).toBe(watching);
    expect(run(watching, { type: "mark-unread", fileId: "b" }).unreadFileIds).toEqual(["b"]);
  });
});

describe("the conversation column (§03)", () => {
  const chat = run(initialShellState, { type: "open-chat", chat: PLAN });

  it("clamps its width to 320–520", () => {
    expect(run(chat, { type: "set-chat-width", width: 10 }).chatWidth).toBe(CHAT_MIN_WIDTH);
    expect(run(chat, { type: "set-chat-width", width: 9000 }).chatWidth).toBe(CHAT_MAX_WIDTH);
    expect(run(chat, { type: "set-chat-width", width: 401.6 }).chatWidth).toBe(402);
  });

  it("swaps sides and back", () => {
    expect(run(chat, { type: "swap-chat" }).chatPosition).toBe("right");
    expect(run(chat, { type: "swap-chat" }, { type: "swap-chat" }).chatPosition).toBe("left");
  });

  it("closes the content region, which leaves the conversation filling the window", () => {
    const closed = run(chat, { type: "toggle-workspace" });
    expect(workspaceClosed(closed)).toBe(true);
    expect(workspaceClosed(run(closed, { type: "toggle-workspace" }))).toBe(false);
  });

  it("collapses both panes and restores the previous sidebar and chat width on exit", () => {
    for (const navCollapsed of [true, false]) {
      const focused = run({ ...chat, navCollapsed, chatWidth: 420 }, { type: "toggle-focus" });
      expect(focused).toMatchObject({ chatMode: "focus", focusPeek: false, navCollapsed: true,
        focusRestore: { chatWidth: 420, navCollapsed } });
      expect(hasChat(focused)).toBe(false);
      const opened = run(focused, { type: "toggle-nav" });
      expect(opened).toMatchObject({ chatMode: "focus", navCollapsed: false });
      expect(run(opened, { type: "toggle-focus" }).navCollapsed).toBe(false);
      expect(run(opened, { type: "toggle-nav" }, { type: "toggle-focus" }).navCollapsed).toBe(true);
      const restored = run(focused, { type: "set-chat-width", width: 500 }, { type: "toggle-focus-peek" }, { type: "toggle-focus" });
      expect(restored).toMatchObject({ chatMode: "docked", focusPeek: false, focusRestore: null, navCollapsed, chatWidth: 420 });
    }
  });

  it("respects explicit sidebar drag and restore choices during full view", () => {
    const focused = run(chat, { type: "toggle-focus" });
    for (const action of [
      { type: "resize-nav", width: 0 },
      { type: "finish-nav-drag", startWidth: 310 },
      { type: "restore-nav", width: 300, collapsed: true },
    ] as const) {
      const moved = run(focused, action);
      expect(moved).toMatchObject({ chatMode: "focus", focusRestore: { navCollapsed: true } });
      expect(run(moved, { type: "toggle-focus" }).navCollapsed).toBe(true);
    }
    expect(run(focused, { type: "resize-nav", width: 300 }, { type: "toggle-focus" }))
      .toMatchObject({ navCollapsed: false, navWidth: 300 });
  });

  it("has no workspace-close action while focused", () => {
    const state = run(chat, { type: "toggle-workspace" }, { type: "toggle-focus" });
    expect(state).toMatchObject({ chatMode: "focus", workspaceOpen: true, page: "assets" });
    expect(run(state, { type: "toggle-workspace" })).toBe(state);
  });

  it("keeps focus through a tab switch and an agent-created conversation, but not a sidebar switch", () => {
    const state = run(chat, { type: "open-file", fileId: "a" }, { type: "toggle-focus" },
      { type: "toggle-focus-peek" }, { type: "resume-chat", chat: PLAN, fileId: "a", fromRun: true },
      { type: "open-local-file", fileId: "b" }, { type: "activate-file", fileId: "a" });
    expect(state).toMatchObject({ chatMode: "focus", focusPeek: false, chat: PLAN, activeFileId: "a" });
    expect(run(state, { type: "resume-chat", chat: SALES, fileId: null }))
      .toMatchObject({ chatMode: "docked", navCollapsed: false, chat: SALES });
  });

  it("locates a review result beside the same conversation without exiting focus", () => {
    const state = run(chat, { type: "toggle-focus" }, { type: "toggle-focus-peek" }, { type: "set-panel", panel: "assets" },
      { type: "open-file", fileId: "result", besideChat: true });
    expect(state).toMatchObject({ chat: chat.chat, page: "editor", panel: "chat", chatMode: "focus", focusPeek: true,
      workspaceOpen: true, activeFileId: "result" });
    expect(state.tabContexts.result).toEqual(chat.chat);
  });

  it("shows the compact Assets list in place of the conversation, and only beside one", () => {
    expect(run(chat, { type: "set-panel", panel: "assets" }).panel).toBe("assets");
    expect(run(initialShellState, { type: "set-panel", panel: "assets" })).toBe(initialShellState);
  });

  it("has nothing to toggle without a conversation", () => {
    const local = run(initialShellState, { type: "open-local-file", fileId: "a" });
    expect(run(local, { type: "toggle-focus" })).toBe(local);
    expect(run(initialShellState, { type: "toggle-workspace" })).toBe(initialShellState);
    expect(run(initialShellState, { type: "toggle-focus" })).toBe(initialShellState);
  });
});

describe("the sidebar (§16)", () => {
  it("moves only when the user moves it", () => {
    const navigation: ShellAction[] = [
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "open-local-file", fileId: "b" },
      { type: "activate-file", fileId: "a" },
      { type: "toggle-workspace" },
      { type: "close-file", fileId: "a" },
      { type: "go", page: "settings" },
      { type: "go", page: "home" },
    ];
    for (const collapsed of [false, true]) {
      let state: ShellState = { ...initialShellState, navCollapsed: collapsed };
      for (const action of navigation) {
        state = shellReducer(state, action);
        expect(state.navCollapsed, action.type).toBe(collapsed);
      }
    }
  });

  it("opens and closes a project in the tree", () => {
    const open = run(initialShellState, { type: "toggle-folder", folderId: "launch" });
    expect(open.expandedFolderIds).toEqual(["launch"]);
    expect(run(open, { type: "toggle-folder", folderId: "launch" }).expandedFolderIds).toEqual([]);
    expect(run(open, { type: "reveal-folder", folderId: "launch" })).toBe(open);
  });
});

describe("what the content region shows", () => {
  it("has a tab strip everywhere but Home, Local and Settings", () => {
    const at = (page: ShellState["page"]) => showsTabStrip({ ...initialShellState, page });
    expect(["home", "local", "settings"].map((page) => at(page as ShellState["page"]))).toEqual([false, false, false]);
    expect(["projects", "assets", "editor", "image"].map((page) => at(page as ShellState["page"]))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("shows the canvas for a file, a stage or the recording", () => {
    expect(showsEditor(run(initialShellState, { type: "open-local-file", fileId: "a" }))).toBe(true);
    expect(showsEditor(run(initialShellState, { type: "enter-stage" }))).toBe(true);
    expect(showsEditor(run(initialShellState, { type: "enter-stage", demo: true }))).toBe(true);
    expect(showsEditor(initialShellState)).toBe(false);
  });
});

describe("a run's stage", () => {
  it("puts the canvas on screen with no file selected", () => {
    const state = run(
      initialShellState,
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "enter-stage" },
    );
    expect(state).toMatchObject({ page: "editor", stage: true, demo: false, activeFileId: null, workspaceOpen: true });
    expect(state.openFileIds).toEqual(["a"]);
  });

  it("is left behind by opening a file", () => {
    const state = run(initialShellState, { type: "enter-stage" }, { type: "open-local-file", fileId: "a" });
    expect(state).toMatchObject({ stage: false, activeFileId: "a" });
  });

  it("stamps each request for the recording later than the last", () => {
    const first = run(initialShellState, { type: "enter-stage", demo: true });
    const second = run(first, { type: "enter-stage", demo: true });
    expect(Date.parse(second.demoStartedAt!)).toBeGreaterThan(Date.parse(first.demoStartedAt!));
    const left = run(second, { type: "leave-demo" });
    expect(left).toMatchObject({ demo: false, demoStartedAt: null });
    expect(run(left, { type: "leave-demo" })).toBe(left);
  });
});

describe("files that disappear", () => {
  const open = run(
    initialShellState,
    { type: "open-chat", chat: PLAN },
    { type: "open-file", fileId: "a" },
    { type: "open-file", fileId: "b" },
    { type: "add-tab", fileId: "c", chat: PLAN, unread: true },
  );

  it("drops their tabs, contexts and unread marks", () => {
    const state = run(open, { type: "prune-files", files: [file("a")] });
    expect(state.openFileIds).toEqual(["a"]);
    expect(state.tabContexts).toEqual({ a: PLAN });
    expect(state.unreadFileIds).toEqual([]);
    expect(state.activeFileId).toBe("a");
  });

  it("falls back to Assets when nothing is left to show", () => {
    const state = run(open, { type: "prune-files", files: [] });
    expect(state).toMatchObject({ page: "assets", activeFileId: null, openFileIds: [] });
  });

  it("returns the same state when nothing was lost", () => {
    expect(run(open, { type: "prune-files", files: [file("a"), file("b"), file("c")] })).toBe(open);
  });
});

describe("preferences", () => {
  it("creates the gift button the first time the features are closed, for good (§21)", () => {
    const closed = run(initialShellState, { type: "set-features", visible: false });
    expect(closed).toMatchObject({ featuresVisible: false, featuresDocked: true });
    expect(run(closed, { type: "set-features", visible: true })).toMatchObject({
      featuresVisible: true,
      featuresDocked: true,
    });
  });

  it("resets appearance and layout, and keeps what is open", () => {
    const changed = run(
      initialShellState,
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "set-theme", theme: "dark" },
      { type: "set-avatar", avatar: "think" },
      { type: "set-chat-width", width: 500 },
      { type: "swap-chat" },
      { type: "toggle-nav" },
      { type: "set-features", visible: false },
    );
    const reset = run(changed, { type: "reset-preferences" });
    expect(reset).toMatchObject({
      theme: "light",
      avatar: "ready",
      chatWidth: CHAT_DEFAULT_WIDTH,
      chatPosition: "left",
      navCollapsed: false,
      featuresVisible: true,
      // The gift button, once made, stays.
      featuresDocked: true,
      chat: PLAN,
      activeFileId: "a",
    });
  });
});

describe("hydration", () => {
  it("round-trips a session", () => {
    const state = run(
      initialShellState,
      { type: "open-local-file", fileId: "local" },
      { type: "open-chat", chat: PLAN },
      { type: "open-file", fileId: "a" },
      { type: "set-chat-width", width: 444 },
      { type: "swap-chat" },
      { type: "set-avatar", avatar: "write" },
    );
    const restored = hydrateShellState(toPersisted(state));
    expect(restored).toMatchObject({
      page: "editor",
      chat: PLAN,
      activeFileId: "a",
      openFileIds: ["local", "a"],
      tabContexts: { local: null, a: PLAN },
      chatWidth: 444,
      chatPosition: "right",
      avatar: "write",
    });
  });

  it("treats what it reads as untrusted", () => {
    const state = hydrateShellState({
      page: "nowhere" as never,
      chatWidth: Number.NaN,
      chatPosition: "top" as never,
      avatar: "clown" as never,
      theme: "sepia" as never,
      settingsSection: "secret" as never,
      openFileIds: ["a", 7 as never],
      activeFileId: "gone",
      tabContexts: { a: { folderId: "" } as never },
      chat: { conversationId: "x" } as never,
    });
    expect(state).toMatchObject({
      page: "home",
      chatWidth: CHAT_DEFAULT_WIDTH,
      chatPosition: "left",
      avatar: "ready",
      theme: "light",
      settingsSection: "general",
      openFileIds: ["a"],
      activeFileId: null,
      tabContexts: { a: null },
      chat: null,
    });
  });

  it("falls to Home from a page whose subject did not come back", () => {
    expect(hydrateShellState({ page: "assets" }).page).toBe("home");
    expect(hydrateShellState({ page: "editor", openFileIds: [] }).page).toBe("home");
    expect(hydrateShellState({ page: "editor", stage: true }).page).toBe("editor");
  });

  it("migrates the focus preference even when navigation is not restored", () => {
    expect(hydrateShellState({ chatFloating: true, panel: "assets", workspaceOpen: true })).toMatchObject({
      chatMode: "focus",
      focusPeek: false,
      navCollapsed: false,
      focusRestore: { chatWidth: CHAT_DEFAULT_WIDTH },
      panel: "chat",
      workspaceOpen: false,
    });
  });
});

describe("sameChat", () => {
  it("compares by project and conversation", () => {
    expect(sameChat(PLAN, { ...PLAN })).toBe(true);
    expect(sameChat(PLAN, SALES)).toBe(false);
    expect(sameChat(null, null)).toBe(true);
    expect(sameChat(PLAN, null)).toBe(false);
  });
});

// 1.0.12 UI-03: the sidebar's width and its hide threshold.
describe("resizing the sidebar", () => {
  it("widens up to 480 and never narrows an expanded sidebar below 244", () => {
    expect(run(initialShellState, { type: "resize-nav", width: 360 }).navWidth).toBe(360);
    expect(run(initialShellState, { type: "resize-nav", width: 900 }).navWidth).toBe(480);
    const narrow = run(initialShellState, { type: "resize-nav", width: 200 });
    expect(narrow.navWidth).toBe(NAV_WIDTH);
    expect(narrow.navCollapsed).toBe(false);
  });

  it("hides the sidebar below 180 and keeps the width it had", () => {
    const wide = run(initialShellState, { type: "resize-nav", width: 320 });
    const hidden = run(wide, { type: "resize-nav", width: 179 });
    expect(hidden.navCollapsed).toBe(true);
    expect(hidden.navWidth).toBe(320);
    // Showing it again brings back that width.
    expect(run(hidden, { type: "toggle-nav" })).toMatchObject({ navCollapsed: false, navWidth: 320 });
  });

  it("drags a hidden sidebar back out once the request reaches 180", () => {
    const hidden = run(initialShellState, { type: "toggle-nav" });
    expect(run(hidden, { type: "resize-nav", width: 120 }).navCollapsed).toBe(true);
    expect(run(hidden, { type: "resize-nav", width: 190 })).toMatchObject({ navCollapsed: false, navWidth: NAV_WIDTH });
  });

  it("leaves the content region at least 520px when the window has room", () => {
    expect(navMaxWidth(1440)).toBe(480);
    expect(navMaxWidth(900)).toBe(380);
    // A narrow window keeps its breakpoints rather than a squeezed sidebar.
    expect(navMaxWidth(600)).toBe(NAV_WIDTH);
    expect(run(initialShellState, { type: "resize-nav", width: 460, max: navMaxWidth(900) }).navWidth).toBe(380);
  });

  it("comes back at the width a hiding drag started from", () => {
    const wide = run(initialShellState, { type: "resize-nav", width: 380 });
    const passing = run(wide, { type: "resize-nav", width: 270 }, { type: "resize-nav", width: 150 });
    expect(passing).toMatchObject({ navCollapsed: true, navWidth: 270 });
    expect(run(passing, { type: "finish-nav-drag", startWidth: 380 })).toMatchObject({ navCollapsed: true, navWidth: 380 });
    // A drag that ends expanded keeps where it ended.
    expect(run(wide, { type: "resize-nav", width: 300 }, { type: "finish-nav-drag", startWidth: 380 }).navWidth).toBe(300);
  });

  it("puts a cancelled drag back where it started", () => {
    const dragged = run(initialShellState, { type: "resize-nav", width: 400 }, { type: "resize-nav", width: 100 });
    expect(run(dragged, { type: "restore-nav", width: NAV_WIDTH, collapsed: false })).toMatchObject({
      navCollapsed: false,
      navWidth: NAV_WIDTH,
    });
  });

  it("survives a relaunch, and a save from before 1.0.12 opens at 244", () => {
    const wide = run(initialShellState, { type: "resize-nav", width: 333 });
    expect(hydrateShellState(toPersisted(wide)).navWidth).toBe(333);
    const { navWidth: _dropped, ...old } = toPersisted(initialShellState);
    expect(hydrateShellState(old).navWidth).toBe(NAV_WIDTH);
    expect(hydrateShellState({ ...old, navWidth: Number.NaN }).navWidth).toBe(NAV_WIDTH);
  });
});

// 1.0.12 §一: unstarted chats live on Home; started ones resume.
describe("Home's draft chat and resuming a chat", () => {
  const DRAFT: ChatRef = { folderId: "launch", conversationId: "conv-draft" };

  it("puts Home's composer on a project's draft chat without opening the conversation", () => {
    const state = run(initialShellState, { type: "open-chat", chat: PLAN }, { type: "open-home-draft", chat: DRAFT });
    expect(state).toMatchObject({ page: "home", chat: null, homeChat: DRAFT, workspaceOpen: false });
    expect(state.expandedFolderIds).toContain("launch");
  });

  it("drops the project for the Logo tab, Local and any opened conversation", () => {
    const drafted = run(initialShellState, { type: "open-home-draft", chat: DRAFT });
    expect(run(drafted, { type: "go", page: "home" }).homeChat).toBeNull();
    expect(run(drafted, { type: "go", page: "local" }).homeChat).toBeNull();
    expect(run(drafted, { type: "open-chat", chat: DRAFT }).homeChat).toBeNull();
    expect(run(drafted, { type: "open-home-draft", chat: null }).homeChat).toBeNull();
  });

  it("resumes a chat beside the file it last showed, in that chat's context", () => {
    const state = run(initialShellState, { type: "resume-chat", chat: SALES, fileId: "sheet" });
    expect(state).toMatchObject({ page: "editor", chat: SALES, activeFileId: "sheet", workspaceOpen: true });
    expect(state.tabContexts.sheet).toEqual(SALES);
  });

  it("resumes a chat without a file at full width and lets the user open Assets", () => {
    const state = run(initialShellState, { type: "resume-chat", chat: SALES, fileId: null });
    expect(state).toMatchObject({ page: "editor", chat: SALES, activeFileId: null, stage: false, workspaceOpen: false });
    expect(run(state, { type: "toggle-workspace" })).toMatchObject({ page: "assets", workspaceOpen: true });
    expect(showsEditor(state)).toBe(false);
    // And a relaunch into it keeps the conversation rather than falling to Home.
    expect(hydrateShellState(toPersisted(state)).page).toBe("editor");
  });
});
