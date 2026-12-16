/**
 * The shell's view state as a pure reducer — OD-UI-1.2 (r10).
 *
 * The workspace is three columns: the sidebar (244px or hidden), the
 * conversation (320–520px, docked left or right, or hidden in focus mode) and the content
 * region, which shows Home, Local, a project's Assets, Settings or an open
 * document. There is no Agent/Editor mode: the standard retired it (§10,
 * "不恢复 Agent / Editor 模式切换"), and what used to be a mode is now simply
 * whether a conversation is open beside the content.
 *
 * Three rules live here and nowhere else, so they can be asserted without
 * mounting React:
 *
 *  - **A tab remembers how it was opened.** `tabContexts` records, per open
 *    file, the conversation it was opened from — or null for Local. Activating
 *    a tab restores that context; it never converts a Local tab into a Chat tab
 *    because a conversation happens to be on screen (§18).
 *  - **Opening a conversation opens nothing else.** It shows the chat and the
 *    project's Assets list, resets no sidebar preference and activates no file
 *    (§16, WORKSPACE-STANDARD §01).
 *  - **The sidebar only moves when the user moves it.** No navigation action
 *    touches `navCollapsed` (§16, "首栏默认常驻").
 *  - **A chat nobody has spoken in lives on Home** (1.0.12 §一). Starting one
 *    — from a project, from New project, from the project picker — puts Home's
 *    composer on it (`homeChat`); only a sent message opens the conversation
 *    workspace. Opening a chat that has history goes straight back to it and
 *    to the file it last showed (`resume-chat`), never to Assets by default.
 */

import type { FileMeta } from "../../shared/uiPort";
import type { PersistedShellState } from "./persist";

export type Page = "home" | "local" | "projects" | "assets" | "editor" | "settings" | "image" | "skills" | "mcps";
/** Skills' two levels (1.0.12 §五): the skill cards, then PPT Templates' own page. */
export type SkillsSection = "library" | "ppt-templates";
export type ChatPanel = "chat" | "assets";
export type ChatPosition = "left" | "right";
export type ChatMode = "docked" | "focus";
export type FocusRestore = { chatWidth: number; navCollapsed?: boolean };

/** The sidebar's default and minimum expanded width (1.0.12 UI-03). */
export const NAV_WIDTH = 244;
export const NAV_MAX_WIDTH = 480;
/** A drag that asks for less than this hides the sidebar instead of narrowing it. */
export const NAV_COLLAPSE_BELOW = 180;
/** What a wide sidebar must leave the rest of the window. */
export const NAV_CONTENT_RESERVE = 520;
/** Arrow-key step on the sidebar's edge; Shift doubles it. */
export const NAV_KEYBOARD_STEP = 16;

/**
 * The widest the sidebar may be in a window this wide: 480px, but never so
 * wide that less than 520px is left beside it — and never below 244px, so a
 * narrow window keeps its existing breakpoints rather than a squeezed sidebar.
 */
export const navMaxWidth = (viewportWidth: number): number =>
  Math.max(NAV_WIDTH, Math.min(NAV_MAX_WIDTH, viewportWidth - NAV_CONTENT_RESERVE));
export const CHAT_DEFAULT_WIDTH = 360;
export const CHAT_MIN_WIDTH = 320;
export const CHAT_MAX_WIDTH = 520;
/** Arrow-key step on the splitter (§03). */
export const CHAT_KEYBOARD_STEP = 16;

/**
 * Which conversation the second column shows.
 *
 * `conversationId` is null for a chat that has been started but not yet spoken
 * in: the runtime names a conversation after its first run, so until a message
 * is sent there is nothing to call it. `folderId` is the project — or the
 * default folder for a chat that belongs to none ("Unfiled").
 */
export interface ChatRef {
  folderId: string;
  conversationId: string | null;
}

export const sameChat = (left: ChatRef | null, right: ChatRef | null): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.folderId === right.folderId &&
    left.conversationId === right.conversationId);

export type SettingsSectionId =
  | "general"
  | "files"
  | "models"
  | "permissions"
  | "notifications"
  | "account"
  | "license"
  | "about";

export const SETTINGS_SECTIONS: readonly SettingsSectionId[] = [
  "general",
  "files",
  "models",
  "permissions",
  "notifications",
  "account",
  "license",
  "about",
];

/** The six static Dex avatars, by the state each was drawn from (WORKSPACE-STANDARD §05). */
export type AvatarId = "ready" | "hover" | "done" | "think" | "write" | "celebrate";
export const AVATAR_IDS: readonly AvatarId[] = ["ready", "hover", "done", "think", "write", "celebrate"];

export interface ShellState {
  page: Page;
  chat: ChatRef | null;
  /**
   * The name the user gave a chat that has not been spoken in yet. It becomes
   * the conversation's name when its first run gives it an id.
   */
  pendingChatName: string | null;
  /**
   * The not-yet-started chat Home's composer is writing into (1.0.12 §一):
   * its project and the id the shell minted for it. Null is Home's own new
   * chat, in no project. The draft text and references are kept per chat.
   */
  homeChat: ChatRef | null;
  /** What the second column shows: the conversation, or the compact Assets list. */
  panel: ChatPanel;
  /** Whether the content region is showing beside an open conversation. */
  workspaceOpen: boolean;
  chatMode: ChatMode;
  focusPeek: boolean;
  focusRestore: FocusRestore | null;
  focusAnchor: ChatPosition;
  /** A Local file can show a docked composer without creating a conversation. */
  localChatOpen: boolean;
  chatPosition: ChatPosition;
  chatWidth: number;
  /** The sidebar is fully hidden (0px). Hover shows it temporarily; that is not state. */
  navCollapsed: boolean;
  /**
   * The expanded sidebar's width, 244–480 (1.0.12 UI-03). Kept while hidden,
   * so showing it again brings back the width it had.
   */
  navWidth: number;
  /** Projects open in the sidebar tree. */
  expandedFolderIds: string[];
  openFileIds: string[];
  activeFileId: string | null;
  tabContexts: Record<string, ChatRef | null>;
  /** Most recently closed first, for Reopen. */
  closedFileIds: string[];
  /**
   * Files an agent finished with that the user has not looked at since (§10).
   * Opening or re-focusing the file clears it; seeing the tab, or opening some
   * other file, does not.
   */
  unreadFileIds: string[];
  /** The Dex panel over a Local document. */
  dexOpen: boolean;
  settingsSection: SettingsSectionId;
  skillsSection: SkillsSection;
  avatar: AvatarId;
  theme: "light" | "dark";
  /** Hot and fresh features: shown on Home, and whether its gift button exists yet (§21). */
  featuresVisible: boolean;
  featuresDocked: boolean;
  /**
   * The canvas is showing the bundled recording, not a file. See `enter-stage`.
   */
  demo: boolean;
  /** When the recording was last asked for, ISO; it loses the canvas to anything newer. */
  demoStartedAt: string | null;
  /**
   * The content region is showing a run's live stage rather than a library
   * file — a document being generated has no file until it finishes.
   */
  stage: boolean;
}

export type ShellAction =
  /** Home, Local, Settings or the image creator: leaves any conversation. */
  | {
      type: "go";
      page: "home" | "local" | "projects" | "settings" | "image" | "skills" | "mcps";
      section?: SettingsSectionId;
      /** Skills only: which level. Absent opens the skill cards. */
      skills?: SkillsSection;
    }
  | { type: "open-chat"; chat: ChatRef; name?: string }
  /**
   * Home, writing into a chat that has not been started (1.0.12 §一): the
   * project's New chat, a new project, a draft chat's row, the project picker.
   * Null is Home's own unfiled draft.
   */
  | { type: "open-home-draft"; chat: ChatRef | null; fromConversationSwitch?: boolean }
  /**
   * Back to a chat that has history: its messages beside the file it last
   * showed (`fileId`), or an empty editor region when it has none it can show
   * — not Assets, and nothing is re-run (1.0.12 §一, §四).
   */
  | { type: "resume-chat"; chat: ChatRef; fileId: string | null; fromRun?: boolean }
  /** A chat that had no conversation id has just been given one by its first run. */
  | { type: "adopt-conversation"; folderId: string; conversationId: string }
  | { type: "set-panel"; panel: ChatPanel }
  | { type: "toggle-workspace" }
  | { type: "toggle-focus"; narrow?: boolean }
  | { type: "toggle-focus-peek" }
  | { type: "close-focus-peek" }
  | { type: "swap-focus-anchor" }
  | { type: "swap-chat" }
  | { type: "set-chat-width"; width: number }
  | { type: "toggle-nav" }
  /**
   * The sidebar's edge, dragged or stepped to `width`. Less than 180 hides the
   * sidebar and keeps the width it had; 180–244 is 244; `max` is the window's
   * own limit (`navMaxWidth`).
   */
  | { type: "resize-nav"; width: number; max?: number }
  /** A drag on the edge cancelled: put back what it started from. */
  | { type: "restore-nav"; width: number; collapsed: boolean }
  /**
   * A drag on the edge let go. If it ended hidden, the width to come back to is
   * the one the drag started from, not whatever it passed through on the way.
   */
  | { type: "finish-nav-drag"; startWidth: number }
  | { type: "toggle-folder"; folderId: string }
  | { type: "reveal-folder"; folderId: string }
  | { type: "move-chat"; conversationId: string; folderId: string; reveal?: boolean }
  /** Opens a file in the context on screen: the open conversation, or Local. */
  | { type: "open-file"; fileId: string; besideChat?: boolean }
  /** Opens a file as Local, leaving any conversation. */
  | { type: "open-local-file"; fileId: string }
  /** Activates an open tab, restoring the context it was opened in. */
  | { type: "activate-file"; fileId: string }
  /** Adds a tab without activating it — a finished run's result (§10). */
  | { type: "add-tab"; fileId: string; chat: ChatRef | null; unread?: boolean }
  | { type: "mark-unread"; fileId: string }
  | { type: "close-file"; fileId: string }
  | { type: "move-tab"; fileId: string; toIndex: number }
  | { type: "reopen-tab" }
  | { type: "set-dex-open"; open: boolean }
  | { type: "set-settings-section"; section: SettingsSectionId }
  | { type: "set-avatar"; avatar: AvatarId }
  | { type: "set-theme"; theme: "light" | "dark" }
  /** Settings → Reset: appearance and layout go back; what is open stays open. */
  | { type: "reset-preferences" }
  | { type: "set-features"; visible: boolean }
  /**
   * Puts the canvas on screen without a file: a run's live stage, or (`demo`)
   * the bundled recording. Asking for the recording again replays it.
   */
  | { type: "enter-stage"; demo?: boolean }
  | { type: "leave-demo" }
  | { type: "prune-files"; files: FileMeta[] };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Persisted view state is untrusted input: `??` lets NaN through. */
const finite = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const initialShellState: ShellState = {
  page: "home",
  chat: null,
  pendingChatName: null,
  homeChat: null,
  panel: "chat",
  workspaceOpen: false,
  chatMode: "docked",
  focusPeek: false,
  focusRestore: null,
  focusAnchor: "right",
  localChatOpen: false,
  chatPosition: "left",
  chatWidth: CHAT_DEFAULT_WIDTH,
  navCollapsed: false,
  navWidth: NAV_WIDTH,
  expandedFolderIds: [],
  openFileIds: [],
  activeFileId: null,
  tabContexts: {},
  closedFileIds: [],
  unreadFileIds: [],
  dexOpen: false,
  settingsSection: "general",
  skillsSection: "library",
  avatar: "ready",
  theme: "light",
  featuresVisible: true,
  featuresDocked: false,
  demo: false,
  demoStartedAt: null,
  stage: false,
};

/** A stamp that is always newer than the last one, never just different. */
function nextDemoStamp(previous: string | null): string {
  const now = Date.now();
  const last = previous === null ? Number.NaN : Date.parse(previous);
  return new Date(Number.isNaN(last) ? now : Math.max(now, last + 1)).toISOString();
}

const toggleIn = (list: string[], value: string) =>
  list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

/* ---------------------------------------------------------------- selectors */

export const canFocus = (state: ShellState): boolean =>
  state.chat !== null || (state.page === "editor" && state.activeFileId !== null);

export const showsFocusLauncher = (state: ShellState): boolean =>
  state.chatMode === "focus" && canFocus(state);

/** The conversation column, including a Local document's opt-in dock. */
export const hasChat = (state: ShellState): boolean =>
  state.chatMode === "docked" && (state.chat !== null || (state.localChatOpen && canFocus(state)));

/** Home, Local and Settings show no document strip (they keep a blank 40px band). */
export const showsTabStrip = (state: ShellState): boolean =>
  state.page !== "home" && state.page !== "local" && state.page !== "settings";

/** An open document, or a run's stage, is what the content region shows. */
export const showsEditor = (state: ShellState): boolean =>
  state.page === "editor" && (state.activeFileId !== null || state.stage || state.demo);

/** The conversation fills the window because the content region is closed. */
export const workspaceClosed = (state: ShellState): boolean =>
  state.chatMode === "docked" && state.chat !== null && !state.workspaceOpen;

/** Whether an open file's tab belongs to a conversation (compact toolbar, chat context). */
export const tabIsChat = (state: ShellState, fileId: string): boolean =>
  Boolean(state.tabContexts[fileId]);

/* ------------------------------------------------------------------ reducer */

/** Leaving a conversation drops everything that only means something inside one. */
function withoutChat(state: ShellState): ShellState {
  return { ...state, chat: null, pendingChatName: null, panel: "chat", workspaceOpen: false,
    focusPeek: false, localChatOpen: false };
}

function leaveFocus(state: ShellState): ShellState {
  if (state.chatMode !== "focus") return state;
  return {
    ...state,
    chatWidth: state.focusRestore?.chatWidth ?? state.chatWidth,
    navCollapsed: state.focusRestore?.navCollapsed ?? state.navCollapsed,
    chatMode: "docked", focusPeek: false, focusRestore: null,
  };
}

/** An explicit sidebar gesture supersedes the choice saved on entry, even if already collapsed. */
function setNav(state: ShellState, navCollapsed: boolean, navWidth = state.navWidth): ShellState {
  const restore = state.chatMode === "focus" ? state.focusRestore : null;
  if (state.navCollapsed === navCollapsed && state.navWidth === navWidth && (!restore || restore.navCollapsed === navCollapsed)) return state;
  return { ...state, navCollapsed, navWidth, focusRestore: restore ? { ...restore, navCollapsed } : null };
}

function openChat(state: ShellState, chat: ChatRef, name?: string): ShellState {
  return {
    ...state,
    homeChat: null,
    chat,
    pendingChatName: chat.conversationId === null ? (name?.trim() || null) : null,
    page: "assets",
    panel: "chat",
    workspaceOpen: true,
    activeFileId: null,
    stage: false,
    demo: false,
    demoStartedAt: null,
    dexOpen: false,
    localChatOpen: false,
    expandedFolderIds: state.expandedFolderIds.includes(chat.folderId)
      ? state.expandedFolderIds
      : [...state.expandedFolderIds, chat.folderId],
  };
}

function withContext(state: ShellState, context: ChatRef | null): ShellState {
  if (sameChat(state.chat, context)) {
    return { ...state, workspaceOpen: context !== null };
  }
  return {
    ...state,
    chat: context,
    pendingChatName: null,
    panel: "chat",
    focusPeek: false,
    localChatOpen: false,
    workspaceOpen: context !== null,
  };
}

export function shellReducer(state: ShellState, action: ShellAction): ShellState {
  switch (action.type) {
    case "go": {
      const next = withoutChat(state);
      return {
        ...next,
        page: action.page,
        // The Logo tab, Local, Settings: Home is its own unfiled draft again.
        homeChat: null,
        activeFileId: null,
        stage: false,
        demo: false,
        demoStartedAt: null,
        dexOpen: false,
        settingsSection:
          action.page === "settings" ? (action.section ?? state.settingsSection) : state.settingsSection,
        skillsSection: action.page === "skills" ? (action.skills ?? "library") : state.skillsSection,
      };
    }

    case "open-home-draft": {
      const base = action.fromConversationSwitch ? leaveFocus(state) : state;
      const home = shellReducer(base, { type: "go", page: "home" });
      if (!action.chat) return home;
      const folderId = action.chat.folderId;
      return {
        ...home,
        homeChat: action.chat,
        expandedFolderIds: home.expandedFolderIds.includes(folderId)
          ? home.expandedFolderIds
          : [...home.expandedFolderIds, folderId],
      };
    }

    case "resume-chat": {
      const base = action.fromRun || !canFocus(state) || sameChat(state.chat, action.chat) ? state : leaveFocus(state);
      const opened = openChat(base, action.chat);
      if (action.fileId === null) return { ...opened, page: "editor", workspaceOpen: opened.chatMode === "focus" };
      return shellReducer(opened, { type: "open-file", fileId: action.fileId });
    }

    case "open-chat":
      return openChat(!canFocus(state) || sameChat(state.chat, action.chat) ? state : leaveFocus(state), action.chat, action.name);

    case "adopt-conversation": {
      if (
        !state.chat ||
        state.chat.folderId !== action.folderId ||
        state.chat.conversationId !== null
      ) {
        return state;
      }
      const chat: ChatRef = { folderId: action.folderId, conversationId: action.conversationId };
      const tabContexts = Object.fromEntries(
        Object.entries(state.tabContexts).map(([fileId, context]) => [
          fileId,
          context && context.folderId === action.folderId && context.conversationId === null ? chat : context,
        ]),
      );
      return { ...state, chat, pendingChatName: null, tabContexts };
    }

    case "set-panel":
      return state.chat ? { ...state, panel: action.panel } : state;

    case "toggle-workspace": {
      if (!state.chat || state.chatMode === "focus") return state;
      const open = !state.workspaceOpen;
      return {
        ...state,
        workspaceOpen: open,
        page: open && !showsEditorTarget(state) ? "assets" : state.page,
      };
    }

    case "toggle-focus": {
      if (state.chatMode === "focus") {
        return {
          ...leaveFocus(state),
          // In narrow windows the dock and the document are presented one at a time.
          workspaceOpen: action.narrow ? false : state.workspaceOpen,
          localChatOpen: !state.chat && canFocus(state),
        };
      }
      if (!hasChat(state)) return state;
      return {
        ...state,
        chatMode: "focus",
        focusPeek: false,
        focusRestore: { chatWidth: state.chatWidth, navCollapsed: state.navCollapsed },
        navCollapsed: true,
        workspaceOpen: state.chat !== null,
        dexOpen: false,
        localChatOpen: false,
      };
    }

    case "toggle-focus-peek":
      return showsFocusLauncher(state) ? { ...state, focusPeek: !state.focusPeek } : state;

    case "close-focus-peek":
      return state.focusPeek ? { ...state, focusPeek: false } : state;

    case "swap-focus-anchor":
      return { ...state, focusAnchor: state.focusAnchor === "right" ? "left" : "right" };

    case "swap-chat":
      return { ...state, chatPosition: state.chatPosition === "left" ? "right" : "left" };

    case "set-chat-width":
      return { ...state, chatWidth: clamp(Math.round(action.width), CHAT_MIN_WIDTH, CHAT_MAX_WIDTH) };

    case "toggle-nav":
      return setNav(state, !state.navCollapsed);

    case "resize-nav": {
      if (!Number.isFinite(action.width)) return state;
      if (action.width < NAV_COLLAPSE_BELOW) return setNav(state, true);
      const max = clamp(finite(action.max, NAV_MAX_WIDTH), NAV_WIDTH, NAV_MAX_WIDTH);
      const navWidth = clamp(Math.round(action.width), NAV_WIDTH, max);
      return setNav(state, false, navWidth);
    }

    case "finish-nav-drag":
      return setNav(state, state.navCollapsed, state.navCollapsed
        ? clamp(finite(action.startWidth, NAV_WIDTH), NAV_WIDTH, NAV_MAX_WIDTH) : state.navWidth);

    case "restore-nav":
      return setNav(state, action.collapsed, clamp(finite(action.width, NAV_WIDTH), NAV_WIDTH, NAV_MAX_WIDTH));

    case "toggle-folder":
      return { ...state, expandedFolderIds: toggleIn(state.expandedFolderIds, action.folderId) };

    case "reveal-folder":
      return state.expandedFolderIds.includes(action.folderId)
        ? state
        : { ...state, expandedFolderIds: [...state.expandedFolderIds, action.folderId] };

    case "move-chat": {
      const chat =
        state.chat?.conversationId === action.conversationId
          ? { ...state.chat, folderId: action.folderId }
          : state.chat;
      const homeChat =
        state.homeChat?.conversationId === action.conversationId
          ? { ...state.homeChat, folderId: action.folderId }
          : state.homeChat;
      let tabContextsChanged = false;
      const nextTabContexts: Record<string, ChatRef | null> = {};
      for (const [fileId, ref] of Object.entries(state.tabContexts)) {
        if (ref?.conversationId === action.conversationId && ref.folderId !== action.folderId) {
          nextTabContexts[fileId] = { ...ref, folderId: action.folderId };
          tabContextsChanged = true;
        } else {
          nextTabContexts[fileId] = ref;
        }
      }
      const expandedFolderIds =
        action.reveal && !state.expandedFolderIds.includes(action.folderId)
          ? [...state.expandedFolderIds, action.folderId]
          : state.expandedFolderIds;
      if (
        chat === state.chat &&
        homeChat === state.homeChat &&
        !tabContextsChanged &&
        expandedFolderIds === state.expandedFolderIds
      ) {
        return state;
      }
      return {
        ...state,
        chat,
        homeChat,
        tabContexts: tabContextsChanged ? nextTabContexts : state.tabContexts,
        expandedFolderIds,
      };
    }

    case "open-file": {
      const openFileIds = state.openFileIds.includes(action.fileId)
        ? state.openFileIds
        : [...state.openFileIds, action.fileId];
      return {
        ...state,
        page: "editor",
        openFileIds,
        activeFileId: action.fileId,
        // Opening from another entry deliberately updates the tab's context.
        tabContexts: { ...state.tabContexts, [action.fileId]: state.chat },
        unreadFileIds: state.unreadFileIds.filter((id) => id !== action.fileId),
        workspaceOpen: state.chat !== null,
        ...(action.besideChat && state.chat ? { panel: "chat" } : {}),
        dexOpen: false,
        stage: false,
        demo: false,
        demoStartedAt: null,
      };
    }

    case "open-local-file":
      return shellReducer(withoutChat(state), { type: "open-file", fileId: action.fileId });

    case "activate-file": {
      if (!state.openFileIds.includes(action.fileId)) return state;
      const context = state.tabContexts[action.fileId] ?? null;
      return {
        ...withContext(state, context),
        page: "editor",
        activeFileId: action.fileId,
        unreadFileIds: state.unreadFileIds.filter((id) => id !== action.fileId),
        focusPeek: false,
        dexOpen: false,
        stage: false,
        demo: false,
        demoStartedAt: null,
      };
    }

    case "add-tab": {
      const unreadFileIds =
        action.unread && state.activeFileId !== action.fileId && !state.unreadFileIds.includes(action.fileId)
          ? [...state.unreadFileIds, action.fileId]
          : state.unreadFileIds;
      if (state.openFileIds.includes(action.fileId)) {
        return unreadFileIds === state.unreadFileIds ? state : { ...state, unreadFileIds };
      }
      return {
        ...state,
        openFileIds: [...state.openFileIds, action.fileId],
        tabContexts: { ...state.tabContexts, [action.fileId]: action.chat },
        unreadFileIds,
      };
    }

    case "mark-unread":
      // The file on screen is being looked at; it cannot also be unseen.
      if (state.unreadFileIds.includes(action.fileId)) return state;
      if (state.page === "editor" && state.activeFileId === action.fileId) return state;
      return { ...state, unreadFileIds: [...state.unreadFileIds, action.fileId] };

    case "close-file": {
      if (!state.openFileIds.includes(action.fileId)) return state;
      const openFileIds = state.openFileIds.filter((id) => id !== action.fileId);
      const { [action.fileId]: _closed, ...tabContexts } = state.tabContexts;
      const closedFileIds = [action.fileId, ...state.closedFileIds.filter((id) => id !== action.fileId)].slice(0, 20);
      const base = { ...state, openFileIds, tabContexts, closedFileIds };
      if (state.activeFileId !== action.fileId) return base;
      const next = openFileIds.at(-1) ?? null;
      if (next !== null) {
        return {
          ...withContext(base, tabContexts[next] ?? null),
          page: "editor",
          activeFileId: next,
          focusPeek: false,
          dexOpen: false,
        };
      }
      return {
        ...base,
        activeFileId: null,
        focusPeek: false,
        localChatOpen: false,
        dexOpen: false,
        page: state.chat ? "assets" : "home",
      };
    }

    case "move-tab": {
      const from = state.openFileIds.indexOf(action.fileId);
      if (from < 0) return state;
      const openFileIds = state.openFileIds.filter((id) => id !== action.fileId);
      openFileIds.splice(clamp(action.toIndex, 0, openFileIds.length), 0, action.fileId);
      return { ...state, openFileIds };
    }

    case "reopen-tab": {
      const [fileId, ...closedFileIds] = state.closedFileIds;
      if (!fileId) return state;
      return shellReducer({ ...state, closedFileIds }, { type: "open-file", fileId });
    }

    case "set-dex-open":
      return state.dexOpen === action.open ? state : { ...state, dexOpen: action.open };

    case "set-settings-section":
      return { ...state, settingsSection: action.section };

    case "set-avatar":
      return { ...state, avatar: action.avatar };

    case "set-theme":
      return { ...state, theme: action.theme };

    case "reset-preferences":
      return {
        ...state,
        theme: initialShellState.theme,
        avatar: initialShellState.avatar,
        navCollapsed: initialShellState.navCollapsed,
        navWidth: initialShellState.navWidth,
        chatWidth: initialShellState.chatWidth,
        chatPosition: initialShellState.chatPosition,
        chatMode: initialShellState.chatMode,
        focusPeek: false,
        focusRestore: null,
        focusAnchor: initialShellState.focusAnchor,
        localChatOpen: false,
        featuresVisible: initialShellState.featuresVisible,
      };

    case "set-features":
      // Closing it once is what creates the gift button; it never goes away again.
      return { ...state, featuresVisible: action.visible, featuresDocked: state.featuresDocked || !action.visible };

    case "enter-stage": {
      const demo = action.demo === true;
      return {
        ...state,
        page: "editor",
        /*
         * Nothing is open — including whatever was open before this. Everything
         * drawn around the canvas reads `activeFileId`: the selected tab and the
         * composer's target, which is a routing decision and not a hint. A
         * follow-up typed while a workbook was being written would otherwise be
         * sent as an edit of the document that was open underneath it.
         */
        activeFileId: null,
        workspaceOpen: state.chat !== null,
        dexOpen: false,
        stage: !demo,
        demo,
        demoStartedAt: demo ? nextDemoStamp(state.demoStartedAt) : state.demoStartedAt,
      };
    }

    case "leave-demo":
      if (!state.demo && state.demoStartedAt === null) return state;
      return { ...state, demo: false, demoStartedAt: null };

    case "prune-files": {
      // Files can disappear underneath the shell. Tabs that point at nothing
      // are dropped rather than rendered as ghosts.
      const live = new Set(action.files.map((file) => file.id));
      const openFileIds = state.openFileIds.filter((id) => live.has(id));
      if (openFileIds.length === state.openFileIds.length) return state;
      const tabContexts = Object.fromEntries(
        Object.entries(state.tabContexts).filter(([fileId]) => live.has(fileId)),
      );
      const activeFileId =
        state.activeFileId && live.has(state.activeFileId) ? state.activeFileId : (openFileIds.at(-1) ?? null);
      const orphaned = state.page === "editor" && activeFileId === null && !state.stage && !state.demo;
      return {
        ...state,
        openFileIds,
        tabContexts,
        activeFileId,
        focusPeek: orphaned ? false : state.focusPeek,
        closedFileIds: state.closedFileIds.filter((id) => live.has(id)),
        unreadFileIds: state.unreadFileIds.filter((id) => live.has(id)),
        page: orphaned ? (state.chat ? "assets" : "home") : state.page,
      };
    }

    default:
      return state;
  }
}

/** Whether the content region has a document (or a stage) to keep showing. */
function showsEditorTarget(state: ShellState): boolean {
  return state.page === "editor" && (state.activeFileId !== null || state.stage || state.demo);
}

/* -------------------------------------------------------------- persistence */

const chatRefOf = (value: unknown): ChatRef | null => {
  if (!value || typeof value !== "object") return null;
  const { folderId, conversationId } = value as Partial<ChatRef>;
  if (typeof folderId !== "string" || !folderId) return null;
  return { folderId, conversationId: typeof conversationId === "string" ? conversationId : null };
};

export function hydrateShellState(persisted: Partial<PersistedShellState>): ShellState {
  const openFileIds = Array.isArray(persisted.openFileIds) ? persisted.openFileIds.filter((id) => typeof id === "string") : [];
  const tabContexts: Record<string, ChatRef | null> = {};
  for (const fileId of openFileIds) tabContexts[fileId] = chatRefOf(persisted.tabContexts?.[fileId]);
  const pages: readonly Page[] = ["home", "local", "projects", "assets", "editor", "settings", "image", "skills", "mcps"];
  const page = pages.includes(persisted.page as Page) ? (persisted.page as Page) : initialShellState.page;
  const chat = chatRefOf(persisted.chat);
  const activeFileId =
    typeof persisted.activeFileId === "string" && openFileIds.includes(persisted.activeFileId)
      ? persisted.activeFileId
      : null;
  const demo = persisted.demo === true;
  const stage = persisted.stage === true;
  const chatWidth = clamp(finite(persisted.chatWidth, CHAT_DEFAULT_WIDTH), CHAT_MIN_WIDTH, CHAT_MAX_WIDTH);
  const focus = persisted.chatMode === "focus" || (persisted.chatMode === undefined && persisted.chatFloating === true);
  const focusRestore = focus ? {
    chatWidth: clamp(finite(persisted.focusRestore?.chatWidth, chatWidth), CHAT_MIN_WIDTH, CHAT_MAX_WIDTH),
    ...(typeof persisted.focusRestore?.navCollapsed === "boolean" && { navCollapsed: persisted.focusRestore.navCollapsed }),
  } : null;
  return {
    ...initialShellState,
    // A page that needs something the session did not bring back falls to Home.
    // A conversation's empty editor region is a page of its own (`resume-chat`).
    page:
      (page === "assets" && !chat) || (page === "editor" && !activeFileId && !demo && !stage && !chat) ? "home" : page,
    chat,
    panel: persisted.panel === "assets" && chat ? "assets" : "chat",
    workspaceOpen: Boolean(chat) && (focus || persisted.workspaceOpen !== false),
    chatMode: focus ? "focus" : "docked",
    focusRestore,
    focusAnchor: persisted.focusAnchor === "left" ? "left" : "right",
    chatPosition: persisted.chatPosition === "right" ? "right" : "left",
    chatWidth,
    navCollapsed: persisted.navCollapsed === true,
    navWidth: clamp(finite(persisted.navWidth, NAV_WIDTH), NAV_WIDTH, NAV_MAX_WIDTH),
    expandedFolderIds: Array.isArray(persisted.expandedFolderIds) ? persisted.expandedFolderIds : [],
    openFileIds,
    activeFileId,
    tabContexts,
    settingsSection: SETTINGS_SECTIONS.includes(persisted.settingsSection as SettingsSectionId)
      ? (persisted.settingsSection as SettingsSectionId)
      : "general",
    avatar: AVATAR_IDS.includes(persisted.avatar as AvatarId) ? (persisted.avatar as AvatarId) : "ready",
    theme: persisted.theme === "dark" ? "dark" : "light",
    featuresVisible: persisted.featuresVisible !== false,
    featuresDocked: persisted.featuresDocked === true,
    demo,
    demoStartedAt: persisted.demoStartedAt ?? null,
    stage,
  };
}

export function toPersisted(state: ShellState): PersistedShellState {
  return {
    page: state.page,
    chat: state.chat,
    panel: state.panel,
    workspaceOpen: state.workspaceOpen,
    chatMode: state.chatMode,
    focusRestore: state.focusRestore,
    focusAnchor: state.focusAnchor,
    chatPosition: state.chatPosition,
    chatWidth: state.chatWidth,
    navCollapsed: state.navCollapsed,
    navWidth: state.navWidth,
    expandedFolderIds: state.expandedFolderIds,
    openFileIds: state.openFileIds,
    activeFileId: state.activeFileId,
    tabContexts: state.tabContexts,
    settingsSection: state.settingsSection,
    avatar: state.avatar,
    theme: state.theme,
    featuresVisible: state.featuresVisible,
    featuresDocked: state.featuresDocked,
    demo: state.demo,
    demoStartedAt: state.demoStartedAt,
    stage: state.stage,
  };
}
