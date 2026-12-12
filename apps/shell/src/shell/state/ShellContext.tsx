import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { translate } from "@officedex/ui-shared/i18n";
import { readNotificationsEnabled } from "../../renderer/notifications";
import { usePort } from "../port/PortContext";
import { logShellEvent } from "../port/shellLog";
import type { AgentTaskSummary, FileMeta, Folder } from "../../shared/uiPort";
import { bootPersisted, writePersisted, type PersistedShellState } from "./persist";
import {
  conversationForFile,
  patchChatMeta,
  patchChatWorkspace,
  patchProjectMeta,
  readLibraryMeta,
  shellConversations,
  toggleTurnBookmark,
  writeLibraryMeta,
  type ChatMeta,
  type ChatWorkspace,
  type LibraryMeta,
  type ProjectMeta,
} from "./libraryMeta";
import {
  hydrateShellState,
  sameChat,
  shellReducer,
  toPersisted,
  workspaceClosed,
  type ChatRef,
  type ShellAction,
  type ShellState,
} from "./shellReducer";

/**
 * A conversation, as the sidebar and the chat header show it.
 *
 * Built from the port's per-conversation summary with the user's own naming,
 * pinning and archiving laid over it — see `libraryMeta.ts`.
 */
export interface Chat {
  /** The conversation id. Stable as runs are added. */
  id: string;
  folderId: string;
  name: string;
  pinned: boolean;
  archived: boolean;
  /** In Projects → Deleted (1.0.12 §五). */
  deleted: boolean;
  /** A run in this conversation is under way. */
  running: boolean;
  /**
   * The port has a run for it: a message was accepted, so it has history,
   * a task, a question waiting or a result. False for a chat that only exists
   * in the shell's overlay — one nobody has spoken in yet (1.0.12 §一).
   */
  started: boolean;
  /** Started from New chat and still unsent; see `ChatMeta.draft`. */
  draft: boolean;
  summary: AgentTaskSummary;
}

/**
 * Which conversation the composer on screen speaks into, and the task panel
 * shows. Derived from the view state and nowhere else, so every surface agrees.
 *
 *  - `conversation`: a thread with an id — the chat in the second column, or
 *    the one a Local document owns. Only its runs reach the panel.
 *  - `folder`: a chat that has been started but not named by a run yet (Home's,
 *    or New → AI Chat); the port's idea of the folder's current thread is it.
 *  - `file`: a Local document that has no conversation yet. Nothing is shown,
 *    and the first message starts the document's own thread — never the
 *    folder's last one, which is how Dex came to show the previous file's chat.
 */
export type ConversationScope =
  | { kind: "conversation"; folderId: string; conversationId: string }
  | { kind: "folder"; folderId: string }
  | { kind: "file"; folderId: string; fileId: string };

/** A project is a folder that is not the default one (WORKSPACE-STANDARD §01). */
export interface Project {
  id: string;
  name: string;
  archived: boolean;
  /** In Projects → Deleted, with its conversations (1.0.12 §五). */
  deleted: boolean;
  folder: Folder;
}

/** A project the user works in: neither archived nor deleted (1.0.12 §五). */
export const activeProject = (project: Project | null | undefined): project is Project =>
  Boolean(project) && !project!.archived && !project!.deleted;

/** A conversation that can be opened: not archived or deleted, and its project is active. */
export const usableChat = (chat: Chat, projects: readonly Project[], defaultFolderId: string): boolean =>
  !chat.archived &&
  !chat.deleted &&
  (chat.folderId === defaultFolderId ||
    !projects.some((project) => project.id === chat.folderId) ||
    activeProject(projects.find((project) => project.id === chat.folderId)));

interface ShellContextValue {
  state: ShellState;
  dispatch: (action: ShellAction) => void;
  folders: Folder[];
  files: FileMeta[];
  /** Every project, archived ones included; the sidebar filters. */
  projects: Project[];
  /** Every conversation the port knows of, pinned first, then most recent. */
  chats: Chat[];
  /** The conversation in the second column, when it has been spoken in. */
  currentChat: Chat | null;
  chatMeta: Record<string, ChatMeta>;
  /** The file the canvas is showing, or null when the page is not a document. */
  activeFile: FileMeta | null;
  failedPreviewImport: { sessionId: string; taskId: string } | null;
  readingWordTask: { current: string | null };
  /** Where unfiled conversations and Local files live. */
  defaultFolderId: string;
  /** The folder a message or a new file lands in. Never empty once loaded. */
  scopeFolderId: string;
  /** The conversation a message joins; see `ConversationScope`. */
  scope: ConversationScope;
  loaded: boolean;
  reload: () => Promise<void>;
  reloadChats: () => Promise<void>;
  setChatMeta: (id: string, patch: ChatMeta) => void;
  /** Merges into a conversation's remembered place (file, reading position). */
  setChatWorkspace: (id: string, patch: ChatWorkspace) => void;
  /** Toggles a bookmarked timeline turn on a conversation. */
  toggleChatBookmark: (id: string, turnId: string) => void;
  setProjectMeta: (id: string, patch: ProjectMeta) => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

const RUNNING = new Set<AgentTaskSummary["status"]>(["working", "reading", "writing"]);
/** Enough rows that a project's tree is its conversations, not its latest eight. */
const CHAT_LIMIT = 200;

/**
 * `stateOverride` is merged over the persisted view state at boot. Only the dev
 * fixture passes it (see `dev/fixture.ts`), so a URL can put the shell straight
 * into one of the combinations the audit walks.
 */
export function ShellProvider({
  children,
  stateOverride,
  initialFocusPeek = false,
  persist = true,
}: {
  children: ReactNode;
  stateOverride?: Partial<PersistedShellState>;
  initialFocusPeek?: boolean;
  /**
   * Off under the dev fixture. Every audit run must start from its URL, not
   * from what the previous run left in localStorage — and a fixture's file ids
   * have no meaning in the real workspace.
   */
  persist?: boolean;
}) {
  const port = usePort();
  const [state, dispatch] = useReducer(shellReducer, undefined, () => {
    const initial = hydrateShellState(bootPersisted(stateOverride));
    return initialFocusPeek ? shellReducer(initial, { type: "toggle-focus-peek" }) : initial;
  });
  const [folders, setFolders] = useState<Folder[]>([]);
  const [files, setFiles] = useState<FileMeta[]>([]);
  const [summaries, setSummaries] = useState<AgentTaskSummary[]>([]);
  const [meta, setMeta] = useState<LibraryMeta>(() => (persist ? readLibraryMeta() : { chats: {}, projects: {} }));
  const [loaded, setLoaded] = useState(false);
  const [failedPreviewImport, setFailedPreviewImport] = useState<ShellContextValue["failedPreviewImport"]>(null);
  /** Read inside the agent subscription, which must not resubscribe on every navigation. */
  const stateRef = useRef(state);
  const activeNotifications = useRef(new Set<string>());
  const readingWordTask = useRef<string | null>(null);
  stateRef.current = state;

  const load = useCallback(async () => {
    const [nextFolders, nextFiles] = await Promise.all([port.folders.list(), port.files.list()]);
    setFolders(nextFolders);
    setFiles(nextFiles);
    dispatch({ type: "prune-files", files: nextFiles });
    return { folders: nextFolders, files: nextFiles };
  }, [port]);

  const reload = useCallback(async () => {
    await load();
  }, [load]);

  const reloadChats = useCallback(async () => {
    try {
      setSummaries(await port.agent.list({ limit: CHAT_LIMIT }));
    } catch {
      // The tree keeps what it had; a failed refresh is not an empty workspace.
    }
  }, [port]);

  useEffect(() => {
    let cancelled = false;
    performance.mark?.("officedex:workspace-load-start");
    void (async () => {
      await Promise.all([reload(), reloadChats()]);
      if (!cancelled) {
        performance.mark?.("officedex:workspace-load-finish");
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, reloadChats]);

  useEffect(() => {
    let cancelled = false;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = port.agent.subscribe((event) => {
      if (event.kind !== "task") return;
      const { task } = event;
      if (RUNNING.has(task.status)) {
        activeNotifications.current.add(task.id);
      } else if (activeNotifications.current.delete(task.id) && readNotificationsEnabled()) {
        const key = task.status === "awaiting-review" ? "shell.agentStatus.awaitingReview"
          : task.outcome === "failed" ? "notification.taskFailed"
          : task.status === "done" && (!task.outcome || task.outcome === "completed") ? "notification.taskCompleted" : null;
        if (key) void port.system.notify?.({ title: translate("notification.title"), body: translate(key) }).catch(() => {});
      }

      // The tree's rows are per conversation; any run moving changes one of them.
      clearTimeout(refresh);
      refresh = setTimeout(() => void reloadChats(), 120);

      // A chat that had not been spoken in now has a name to go by.
      if (task.conversationId && event.focused !== false) {
        const { chat, pendingChatName } = stateRef.current;
        if (chat && chat.conversationId === null && chat.folderId === task.folderId && pendingChatName) {
          const id = task.conversationId;
          setMeta((current) => patchChatMeta(current, id, { name: pendingChatName }));
        }
        dispatch({ type: "adopt-conversation", folderId: task.folderId, conversationId: task.conversationId });
      }

      // Apply writes the source file on disk. Reopen that source in the real
      // editor so its in-memory session cannot keep showing the pre-Apply bytes.
      if (task.suggestion?.applied) {
        const sourceId = task.suggestion.targetFileId;
        void (async () => {
          try {
            const opened = await port.files.open(sourceId);
            if (cancelled) return;
            // Refreshing the active source must leave its Dex composer and queue open.
            const current = stateRef.current;
            if (current.page !== "editor" || current.activeFileId !== opened.id) {
              dispatch({ type: "open-file", fileId: opened.id });
            }
            await reload();
          } catch {
            // The Apply call already reported its failure.
          }
        })();
        return;
      }
      if (task.status !== "done") return;
      const taskId = task.id;
      const origin: ChatRef | null = task.conversationId
        ? { folderId: task.folderId, conversationId: task.conversationId }
        : null;
      const watching = () => {
        const current = stateRef.current;
        return current.page === "editor" && current.stage && !workspaceClosed(current) && sameChat(current.chat, origin) &&
          readingWordTask.current !== taskId;
      };
      const failPreviewImport = () => {
        if (!cancelled && task.documentType === "pptx" && task.outcome === "completed" &&
            origin?.conversationId && watching()) {
          setFailedPreviewImport({ sessionId: origin.conversationId, taskId });
        }
      };

      // The event is emitted before the writer finishes recording the artifact.
      // Retry briefly instead of leaving a finished result invisible.
      const delays = [0, 120, 400];
      void (async () => {
        for (const delay of delays) {
          if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
          if (cancelled) return;
          const next = await load();
          const artifact = next.files.find((file) => file.artifactTaskId === taskId ||
            file.id === task.artifact?.fileId && file.folderId === task.folderId);
          if (!artifact) continue;
          /*
           * A finished run does not take the screen (§10): its result becomes a
           * tab with the unread dot, and the user opens it when they choose to.
           *
           * The one exception is a user who is already watching it being made —
           * the run's stage is what the content region shows. The stage goes
           * away when the run ends, and what replaces it is the document the
           * stage was drawing, not a blank region with a dot somewhere else.
           */
          try {
            if (watching()) {
              const opened = await port.files.open(artifact.id);
              if (cancelled) return;
              if (watching()) dispatch({ type: "open-file", fileId: opened.id });
              else dispatch({ type: "add-tab", fileId: artifact.id, chat: origin, unread: true });
              await reload();
            } else {
              dispatch({ type: "add-tab", fileId: artifact.id, chat: origin, unread: true });
            }
          } catch {
            // A transient open failure must not turn a successful generation
            // into a shell error; the result stays in the refreshed library.
            failPreviewImport();
          }
          return;
        }
        failPreviewImport();
        logShellEvent("agent.artifact-not-found", { taskId, files: (await load()).files.length });
      })().catch(failPreviewImport);
    });
    return () => {
      cancelled = true;
      clearTimeout(refresh);
      unsubscribe();
    };
  }, [load, reload, reloadChats, port]);

  useEffect(() => {
    // Only persist once the workspace is known, so a slow first load cannot
    // write an empty tab list over a good one.
    if (persist && loaded) writePersisted(toPersisted(state));
  }, [state, loaded, persist]);

  useEffect(() => {
    if (persist) writeLibraryMeta(meta);
  }, [meta, persist]);

  /*
   * The file a conversation last showed beside it (1.0.12 §四) — recorded
   * whenever a file opened in that conversation's context is on screen, so
   * coming back to the chat brings it back. A Local tab, or a tab another
   * conversation opened, is never written to this one.
   */
  const shownConversationId = state.chat?.conversationId ?? null;
  const shownFileId =
    state.page === "editor" &&
    state.activeFileId &&
    shownConversationId &&
    sameChat(state.tabContexts[state.activeFileId] ?? null, state.chat)
      ? state.activeFileId
      : null;
  useEffect(() => {
    if (!shownConversationId || !shownFileId) return;
    setMeta((current) =>
      current.chats[shownConversationId]?.workspace?.fileId === shownFileId
        ? current
        : patchChatWorkspace(current, shownConversationId, { fileId: shownFileId }),
    );
  }, [shownConversationId, shownFileId]);

  const setChatMeta = useCallback((id: string, patch: ChatMeta) => {
    setMeta((current) => patchChatMeta(current, id, patch));
  }, []);
  const setChatWorkspace = useCallback((id: string, patch: ChatWorkspace) => {
    setMeta((current) => patchChatWorkspace(current, id, patch));
  }, []);
  const toggleChatBookmark = useCallback((id: string, turnId: string) => {
    setMeta((current) => toggleTurnBookmark(current, id, turnId));
  }, []);
  const setProjectMeta = useCallback((id: string, patch: ProjectMeta) => {
    setMeta((current) => patchProjectMeta(current, id, patch));
  }, []);

  const defaultFolderId = useMemo(
    () => folders.find((folder) => folder.isDefault)?.id ?? folders[0]?.id ?? "",
    [folders],
  );

  const projects = useMemo<Project[]>(
    () =>
      folders
        .filter((folder) => !folder.isDefault)
        .map((folder) => ({
          id: folder.id,
          name: folder.name,
          archived: meta.projects[folder.id]?.archived === true,
          deleted: meta.projects[folder.id]?.deleted === true,
          folder,
        })),
    [folders, meta.projects],
  );

  const chats = useMemo<Chat[]>(() => {
    const rows = summaries.map((summary): Chat => {
      const id = summary.conversationId ?? summary.id;
      const own = meta.chats[id];
      return {
        id,
        folderId: summary.folderId,
        name: own?.name?.trim() || own?.localPromptTitle || summary.title,
        pinned: own?.pinned === true,
        archived: own?.archived === true,
        deleted: own?.deleted === true,
        running: RUNNING.has(summary.status),
        started: true,
        draft: false,
        summary,
      };
    });
    /*
     * A conversation the shell created and nobody has spoken in has no row at
     * the port. It is still a conversation — it has a name, a project and a
     * place in the tree — so it is listed from the overlay until its first run
     * gives the port a row under the same id. Newest first, ahead of the runs:
     * it was made after any of them finished.
     */
    const known = new Set(rows.map((chat) => chat.id));
    const empties = shellConversations(meta)
      .filter((entry) => !known.has(entry.id))
      .map(
        (entry): Chat => ({
          id: entry.id,
          folderId: entry.folderId,
          name: entry.meta.name?.trim() || translate("dx.chat.untitled"),
          pinned: entry.meta.pinned === true,
          archived: entry.meta.archived === true,
          deleted: entry.meta.deleted === true,
          running: false,
          started: false,
          draft: entry.meta.draft === true,
          summary: {
            id: entry.id,
            conversationId: entry.id,
            title: entry.meta.name?.trim() || translate("dx.chat.untitled"),
            folderId: entry.folderId,
            status: "idle",
            phase: "",
            ...(entry.meta.createdAt ? { updatedAt: entry.meta.createdAt } : {}),
          },
        }),
      );
    const all = [...empties, ...rows];
    // Stable: the port's order is most recent first, and pinning only lifts.
    return [...all.filter((chat) => chat.pinned), ...all.filter((chat) => !chat.pinned)];
  }, [summaries, meta]);

  const currentChat = useMemo(
    () => (state.chat?.conversationId ? (chats.find((chat) => chat.id === state.chat!.conversationId) ?? null) : null),
    [chats, state.chat],
  );

  const activeFile = useMemo(
    () => (state.page === "editor" ? (files.find((file) => file.id === state.activeFileId) ?? null) : null),
    [files, state.activeFileId, state.page],
  );

  const scope = useMemo<ConversationScope>(() => {
    if (state.chat && folders.some((folder) => folder.id === state.chat!.folderId)) {
      const { folderId, conversationId } = state.chat;
      return conversationId ? { kind: "conversation", folderId, conversationId } : { kind: "folder", folderId };
    }
    // A Local document owns its conversation. Its folder is where the agent
    // will write, so "what the agent will touch" stays aligned with "what you
    // are looking at" — but the thread is the file's, not the folder's.
    if (activeFile) {
      const owned = conversationForFile(meta, activeFile.id);
      return owned
        ? { kind: "conversation", folderId: activeFile.folderId, conversationId: owned }
        : { kind: "file", folderId: activeFile.folderId, fileId: activeFile.id };
    }
    return { kind: "folder", folderId: defaultFolderId };
  }, [folders, state.chat, activeFile, defaultFolderId, meta]);
  const scopeFolderId = scope.folderId;

  const value = useMemo<ShellContextValue>(
    () => ({
      state,
      dispatch,
      folders,
      files,
      projects,
      chats,
      currentChat,
      chatMeta: meta.chats,
      activeFile,
      failedPreviewImport,
      readingWordTask,
      defaultFolderId,
      scopeFolderId,
      scope,
      loaded,
      reload,
      reloadChats,
      setChatMeta,
      setChatWorkspace,
      toggleChatBookmark,
      setProjectMeta,
    }),
    [
      state,
      meta.chats,
      folders,
      files,
      projects,
      chats,
      currentChat,
      activeFile,
      failedPreviewImport,
      defaultFolderId,
      scopeFolderId,
      scope,
      loaded,
      reload,
      reloadChats,
      setChatMeta,
      setChatWorkspace,
      toggleChatBookmark,
      setProjectMeta,
    ],
  );

  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellContextValue {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell must be used inside <ShellProvider>");
  return value;
}
