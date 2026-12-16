import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Blocks, ChevronDown, ChevronRight, CircleAlert, Puzzle, Settings, SquarePen } from "lucide-react";

import { useLocale, useT } from "@officedex/ui-shared/i18n";
import type { Account } from "../account/useAccount";
import { Icon } from "../kit/Icon";
import {
  chatSidebarStatus,
  recentChats,
  RECENT_CHATS_LIMIT,
  relativeChatTime,
  sidebarChatLabel,
  type SidebarChatStatus,
} from "../nav/conversationNav";
import { useConversationSearch } from "../nav/ConversationSearch";
import { activeProject, usableChat, useShell, type Chat, type Project } from "../state/ShellContext";
import { sameChat, type AvatarId, type ChatRef } from "../state/shellReducer";
import { openSkills } from "../skills/templateLibrary";
import { useChatEntry } from "./useChatEntry";
import { canMoveChat, useWorkspaceMenus } from "./useWorkspaceMenus";

import giftIcon from "../assets/ui/ic_fluent_gift_open_20_regular.svg";

const NEW_CHAT_SHORTCUT = "Meta+N Control+N";
const CHAT_DRAG_MIME = "application/x-officedex-chat";
const EXPAND_HOVER_MS = 500;

const AVATARS = import.meta.glob<string>("../assets/avatars/dex-avatar-*.svg", {
  eager: true,
  query: "?url",
  import: "default",
});

/** The static Dex avatar for a user's choice (WORKSPACE-STANDARD §05). */
export function avatarUrl(id: AvatarId): string {
  return AVATARS[`../assets/avatars/dex-avatar-${id}.svg`] ?? AVATARS["../assets/avatars/dex-avatar-ready.svg"] ?? "";
}

export function Sidebar({
  account,
  newChatProjectId,
  onOpenFeatures,
  featuresExpanded,
  resizing = false,
  reduceMotion = false,
  children,
}: {
  account: Account;
  newChatProjectId: string | null;
  onOpenFeatures: () => void;
  featuresExpanded: boolean;
  resizing?: boolean;
  reduceMotion?: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const { state, dispatch, projects, chats, chatMeta, defaultFolderId, loaded } = useShell();
  const menus = useWorkspaceMenus();
  const entry = useChatEntry();
  const openSearch = useConversationSearch();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const draggedChatRef = useRef<Chat | null>(null);
  const expandTimerRef = useRef<number | null>(null);
  const expandFolderRef = useRef<string | null>(null);
  const [draggingChatId, setDraggingChatId] = useState<string | null>(null);
  const [draggingFromProject, setDraggingFromProject] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const prevCollapsedRef = useRef(state.navCollapsed);
  const [navMotion, setNavMotion] = useState<"opening" | "closing" | null>(null);

  useLayoutEffect(() => {
    const wasCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = state.navCollapsed;
    if (wasCollapsed === state.navCollapsed) return;
    if (resizing || reduceMotion) {
      setNavMotion(null);
      return;
    }
    const next = state.navCollapsed ? "closing" : "opening";
    setNavMotion(next);
    const timer = window.setTimeout(() => setNavMotion((current) => (current === next ? null : current)), next === "closing" ? 170 : 190);
    return () => window.clearTimeout(timer);
  }, [state.navCollapsed, resizing, reduceMotion]);

  useEffect(() => {
    if (resizing || reduceMotion) setNavMotion(null);
  }, [resizing, reduceMotion]);

  const clearExpandTimer = useCallback(() => {
    if (expandTimerRef.current !== null) {
      window.clearTimeout(expandTimerRef.current);
      expandTimerRef.current = null;
    }
    expandFolderRef.current = null;
  }, []);

  const clearDragState = useCallback(() => {
    draggedChatRef.current = null;
    clearExpandTimer();
    setDraggingChatId(null);
    setDraggingFromProject(false);
    setDropTarget(null);
  }, [clearExpandTimer]);

  useEffect(() => {
    if (!draggingChatId) return;
    window.addEventListener("dragend", clearDragState);
    return () => window.removeEventListener("dragend", clearDragState);
  }, [draggingChatId, clearDragState]);

  useEffect(() => clearExpandTimer, [clearExpandTimer]);

  const visibleProjects = projects.filter(activeProject);
  const liveChats = chats.filter((chat) => usableChat(chat, projects, defaultFolderId));
  const projectedIds = new Set(visibleProjects.map((project) => project.id));
  const recents = recentChats(liveChats.filter((chat) => chat.started)).slice(0, RECENT_CHATS_LIMIT);
  const recentIds = new Set(recents.map((chat) => chat.id));
  const unfiled = liveChats.filter((chat) => !projectedIds.has(chat.folderId) && !recentIds.has(chat.id));
  const pendingChat: ChatRef | null = state.chat && state.chat.conversationId === null ? state.chat : null;
  const pendingName = state.pendingChatName || t("dx.chat.untitled");

  const resolveDraggedChat = (event: DragEvent<HTMLElement>): Chat | null => {
    if (draggedChatRef.current) return draggedChatRef.current;
    const id = event.dataTransfer?.getData(CHAT_DRAG_MIME);
    if (!id) return null;
    return liveChats.find((entry) => entry.id === id) ?? null;
  };

  const onUnfiledDragOver = (event: DragEvent<HTMLElement>) => {
    const dragged = resolveDraggedChat(event);
    if (!dragged || !projectedIds.has(dragged.folderId)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    if (dropTarget !== defaultFolderId) setDropTarget(defaultFolderId);
  };

  const onUnfiledDragLeave = (event: DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropTarget((current) => (current === defaultFolderId ? null : current));
  };

  const onUnfiledDrop = (event: DragEvent<HTMLElement>) => {
    const dragged = resolveDraggedChat(event);
    clearDragState();
    if (!dragged || !projectedIds.has(dragged.folderId)) return;
    event.preventDefault();
    void menus.moveChat(dragged, defaultFolderId);
  };

  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tree = event.currentTarget;
    const rows = [...tree.querySelectorAll<HTMLButtonElement>("[data-act=toggle-project],[data-act=open-chat],[data-act=open-recent-chat]")];
    const target = event.target as HTMLElement;
    const index = rows.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      rows[next]?.focus();
      return;
    }
    const item = target.closest<HTMLElement>("[data-project]");
    const projectId = item?.dataset.project;
    if (!projectId) return;
    const expanded = state.expandedFolderIds.includes(projectId);
    const toggle = item.querySelector<HTMLButtonElement>("[data-act=toggle-project]");
    if (target.dataset.act === "open-chat") {
      if (event.key === "ArrowLeft") toggle?.focus();
      return;
    }
    if (expanded !== (event.key === "ArrowRight")) dispatch({ type: "toggle-folder", folderId: projectId });
    else if (event.key === "ArrowRight") item.querySelector<HTMLButtonElement>("[data-act=open-chat]")?.focus();
  };

  const chatRow = (chat: Chat, inRecents = false) => {
    const ref = { folderId: chat.folderId, conversationId: chat.id };
    // A draft chat being written on Home is the one in hand (1.0.12 §一).
    const selected = sameChat(state.chat, ref) || (state.page === "home" && sameChat(state.homeChat, ref));
    const status = chatSidebarStatus(chat);
    const at = chat.summary.updatedAt;
    const time = relativeChatTime(at, now, locale);
    const timeLabel = at && time !== null ? (time || t("dx.sidebar.justNow")) : null;
    const projectName = inRecents ? visibleProjects.find((project) => project.id === chat.folderId)?.name : undefined;
    const title = projectName ? `${chat.name} · ${projectName}` : chat.name;
    const label = sidebarChatLabel(chat, chatMeta[chat.id]);
    const duplicateInProject = inRecents && projectedIds.has(chat.folderId);
    const renderStatus = (current: SidebarChatStatus) => {
      const statusLabel = t(current.key);
      if (current.kind === "draft") {
        return <span className="dx-sidebar-status" data-status={current.kind}>{statusLabel}</span>;
      }
      const tooltip = current.kind !== "running" && timeLabel ? `${statusLabel} · ${timeLabel}` : statusLabel;
      const glyph =
        current.kind === "running" ? (
          <span className="dx-spinner" aria-hidden="true" />
        ) : current.kind === "failed" ? (
          <CircleAlert className="dx-icon" size={14} strokeWidth={1.5} aria-hidden="true" />
        ) : current.kind === "awaiting-review" ? (
          <Icon name="Clock3" size={14} />
        ) : (
          <Icon name="Pause" size={14} />
        );
      return (
        <span
          className="dx-sidebar-status dx-sidebar-status-icon"
          data-status={current.kind}
          data-tooltip={tooltip}
          title=""
          role="img"
          aria-label={statusLabel}
        >
          {glyph}
        </span>
      );
    };
    const movable = canMoveChat(chat);
    const dragging = draggingChatId === chat.id;
    return (
      <div
        key={chat.id}
        className={selected ? "dx-chat-tree dx-selected" : "dx-chat-tree"}
        role="treeitem"
        aria-selected={selected}
        draggable={movable || undefined}
        data-dragging={dragging || undefined}
        onDragStart={(event) => {
          if (!movable) {
            event.preventDefault();
            return;
          }
          draggedChatRef.current = chat;
          setDraggingChatId(chat.id);
          setDraggingFromProject(projectedIds.has(chat.folderId));
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData(CHAT_DRAG_MIME, chat.id);
            event.dataTransfer.setData("text/plain", chat.id);
          }
        }}
        onDragEnd={clearDragState}
      >
        <button type="button" data-act={duplicateInProject ? "open-recent-chat" : "open-chat"} data-id={chat.id} title={title} onClick={() => void entry.openChat(chat)}>
          <span className="dx-sidebar-chat-name" aria-label={title}>
            <span className="dx-ellipsis">{label.name}</span>
            {label.qualifier ? <span className="dx-ellipsis dx-sidebar-qualifier">{label.qualifier}</span> : null}
          </span>
          {chat.pinned ? <Icon name="Bookmark" size={12} /> : null}
          {status ? (
            renderStatus(status)
          ) : at && timeLabel !== null ? (
            <time className="dx-sidebar-status" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(locale)}>
              {locale === "en" ? timeLabel.replace(/\s+ago$/, "") : timeLabel}
            </time>
          ) : null}
        </button>
        <button
          type="button"
          className="dx-ib"
          aria-label={t("dx.chat.manage", { name: chat.name })}
          title={t("dx.chat.manage", { name: chat.name })}
          data-act={duplicateInProject ? "recent-chat-menu" : "chat-menu"}
          data-id={chat.id}
          onClick={(event) => menus.chatMenu(chat, event.currentTarget)}
        >
          <Icon name="MoreHorizontal" />
        </button>
      </div>
    );
  };

  /** The chat that has been started but not yet spoken in, under its project. */
  const pendingRow = (folderId: string) =>
    pendingChat && pendingChat.folderId === folderId ? (
      <div key="pending" className="dx-chat-tree dx-selected" role="treeitem" aria-selected="true">
        <button
          type="button"
          data-act="open-chat"
          data-id=""
          title={pendingName}
          // Already the open conversation; pressing it brings the conversation
          // and its Assets back if the content region had moved on to a file.
          onClick={() => dispatch({ type: "open-chat", chat: pendingChat, name: pendingName })}
        >
          <span className="dx-ellipsis">{pendingName}</span>
            <span className="dx-sidebar-status" data-status="draft">{t("dx.sidebar.draft")}</span>
        </button>
        <span className="dx-ib" aria-hidden="true" />
      </div>
    ) : null;

  const projectItem = (project: Project) => {
    const expanded = state.expandedFolderIds.includes(project.id);
    const rows = liveChats.filter((chat) => chat.folderId === project.id);
    const pending = pendingRow(project.id);
    return (
      <div
        key={project.id}
        role="treeitem"
        aria-expanded={expanded}
        aria-label={project.name}
        data-project={project.id}
        data-drop-target={dropTarget === project.id || undefined}
        onDragOver={(event) => {
          const dragged = resolveDraggedChat(event);
          if (!dragged || dragged.folderId === project.id) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
          if (dropTarget !== project.id) setDropTarget(project.id);
          if (!expanded && expandFolderRef.current !== project.id) {
            clearExpandTimer();
            expandFolderRef.current = project.id;
            expandTimerRef.current = window.setTimeout(() => {
              dispatch({ type: "reveal-folder", folderId: project.id });
              expandTimerRef.current = null;
              expandFolderRef.current = null;
            }, EXPAND_HOVER_MS);
          }
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          if (expandFolderRef.current === project.id) clearExpandTimer();
          setDropTarget((current) => (current === project.id ? null : current));
        }}
        onDrop={(event) => {
          const dragged = resolveDraggedChat(event);
          clearDragState();
          if (!dragged || dragged.folderId === project.id) return;
          event.preventDefault();
          void menus.moveChat(dragged, project.id);
        }}
      >
        <div className="dx-project-row">
          <button
            type="button"
            data-act="toggle-project"
            data-id={project.id}
            aria-expanded={expanded}
            aria-controls={`dx-project-children-${project.id}`}
            title={project.name}
            onClick={() => dispatch({ type: "toggle-folder", folderId: project.id })}
          >
            <span className="dx-sidebar-disclosure">
              {expanded ? <ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />}
            </span>
            <Icon name={expanded ? "FolderOpen" : "Folder"} />
            <span className="dx-ellipsis">{project.name}</span>
          </button>
          <button
            type="button"
            className="dx-ib"
            aria-label={t("dx.sidebar.newInProject", { name: project.name })}
            aria-keyshortcuts={newChatProjectId === project.id ? NEW_CHAT_SHORTCUT : undefined}
            title={t("dx.sidebar.newInProject", { name: project.name })}
            data-act="new-chat"
            data-id={project.id}
            onClick={() => menus.newChat(project.id)}
          >
            <SquarePen className="dx-icon" size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="dx-ib"
            aria-label={t("dx.project.manage", { name: project.name })}
            title={t("dx.project.manage", { name: project.name })}
            data-act="project-menu"
            data-id={project.id}
            onClick={(event) => menus.projectMenu(project, event.currentTarget)}
          >
            <Icon name="MoreHorizontal" />
          </button>
        </div>
        {expanded ? (
          <div role="group" id={`dx-project-children-${project.id}`}>
            {pending}
            {rows.map((chat) => chatRow(chat))}
          </div>
        ) : null}
      </div>
    );
  };

  const unfiledPending = pendingRow(defaultFolderId);
  const accountName =
    account.mode === "account" ? (account.label ?? t("dx.account.signedIn")) : t("dx.account.guest");

  return (
    <aside
      id="dx-sidebar"
      data-ui-scope="officedex"
      data-nav-motion={navMotion ?? undefined}
      inert={state.navCollapsed || undefined}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setNavMotion(null);
      }}
    >
      <div className="dx-sidebar-cap" />
      <div className="dx-sidebar-main">
        <button
          type="button"
          className="dx-nav-item"
          data-act="new-conversation"
          aria-keyshortcuts={newChatProjectId === null ? NEW_CHAT_SHORTCUT : undefined}
          title={t("dx.new.newChat")}
          onClick={() => entry.startChat(null)}
        >
          <SquarePen className="dx-icon" size={15} strokeWidth={1.5} aria-hidden="true" />
          <span>{t("dx.new.newChat")}</span>
        </button>
        <button
          type="button"
          className="dx-nav-item"
          data-act="search-conversations"
          aria-haspopup="dialog"
          aria-keyshortcuts="Meta+K Control+K"
          title={t("dx.sidebar.search")}
          onClick={openSearch}
        >
          <Icon name="Search" />
          <span>{t("dx.sidebar.search")}</span>
        </button>
        <button
          type="button"
          className={state.page === "local" ? "dx-nav-item dx-selected" : "dx-nav-item"}
          data-act="local"
          title={t("dx.nav.local")}
          aria-label={t("dx.nav.local")}
          aria-current={state.page === "local" ? "page" : undefined}
          onClick={() => dispatch({ type: "go", page: "local" })}
        >
          <Icon name="FolderOpen" />
          <span>{t("dx.nav.local")}</span>
        </button>
        {/* 1.0.12 UI-16: Skills, in private beta — the badge is a label, not a control. */}
        <button
          type="button"
          className={state.page === "skills" ? "dx-nav-item dx-selected" : "dx-nav-item"}
          data-act="skills"
          title={t("dx.nav.skills")}
          aria-label={t("dx.nav.skills")}
          aria-description={t("dx.nav.betaDescription")}
          aria-current={state.page === "skills" ? "page" : undefined}
          onClick={() => openSkills(state, dispatch)}
        >
          <Puzzle className="dx-icon" size={15} strokeWidth={1.5} aria-hidden="true" />
          <span>{t("dx.nav.skills")}</span>
          <span className="dx-nav-beta" title={t("dx.nav.betaDescription")} aria-hidden="true">
            {t("dx.nav.beta")}
          </span>
        </button>
        <button type="button" className={state.page === "mcps" ? "dx-nav-item dx-selected" : "dx-nav-item"}
          data-act="mcps" title={t("mcp.title")} aria-current={state.page === "mcps" ? "page" : undefined}
          onClick={() => dispatch({ type: "go", page: "mcps" })}>
          <Blocks className="dx-icon" size={15} strokeWidth={1.5} aria-hidden="true" /><span>{t("mcp.title")}</span>
        </button>
      </div>

      <div className="dx-sidebar-scroll">
        <div className="dx-expanded-content" id="dx-project-group">
          <div className="dx-group-heading dx-project-group-heading">
            <button
              type="button"
              className="dx-project-library-link"
              aria-current={state.page === "projects" ? "page" : undefined}
              title={t("dx.project.library")}
              data-act="project-library"
              onClick={() => dispatch({ type: "go", page: "projects" })}
            >
              {t("dx.nav.projects")}
            </button>
            <button
              type="button"
              className="dx-ib"
              aria-label={t("dx.project.new")}
              title={t("dx.project.new")}
              data-act="new-project"
              onClick={menus.newProject}
            >
              <Icon name="Plus" />
            </button>
          </div>
          <div role="tree" aria-label={t("dx.nav.treeAria")} onKeyDown={onTreeKeyDown}>
            {visibleProjects.length > 0 ? (
              visibleProjects.map(projectItem)
            ) : loaded ? (
              <p className="dx-metadata dx-project-empty-hint">{t("dx.project.emptyHint")}</p>
            ) : null}
          </div>
          {unfiled.length > 0 || unfiledPending ? (
            <div
              className="dx-unfiled-group"
              data-unfiled-drop-zone="true"
              data-drop-target={dropTarget === defaultFolderId || undefined}
              onDragOver={onUnfiledDragOver}
              onDragLeave={onUnfiledDragLeave}
              onDrop={onUnfiledDrop}
            >
              <div className="dx-group-heading">{t("dx.nav.unfiled")}</div>
              <div role="tree" aria-label={t("dx.nav.unfiled")} onKeyDown={onTreeKeyDown}>
                {unfiledPending}
                {unfiled.map((chat) => chatRow(chat))}
              </div>
            </div>
          ) : draggingFromProject ? (
            <div
              className="dx-unfile-drop-zone"
              data-unfiled-drop-zone="true"
              data-drop-target={dropTarget === defaultFolderId || undefined}
              onDragOver={onUnfiledDragOver}
              onDragLeave={onUnfiledDragLeave}
              onDrop={onUnfiledDrop}
            >
              {t("dx.sidebar.dropToUnfile")}
            </div>
          ) : null}
        </div>
        {recents.length > 0 ? (
          <div id="dx-recent-conversations">
            <div className="dx-group-heading">{t("dx.sidebar.recents")}</div>
            <div role="tree" aria-label={t("dx.sidebar.recents")} onKeyDown={onTreeKeyDown}>
              {recents.map((chat) => chatRow(chat, true))}
            </div>
          </div>
        ) : null}
        {children}
      </div>

      <div className="dx-sidebar-footer">
        <button
          type="button"
          className="dx-footer-item dx-account-row"
          data-act="account"
          aria-label={t("dx.account.label")}
          onClick={() => dispatch({ type: "go", page: "settings", section: "account" })}
        >
          <span className="dx-footer-leading">
            <img className="dx-avatar" src={avatarUrl(state.avatar)} alt="" />
          </span>
          <span className="dx-footer-label dx-ellipsis">{accountName}</span>
        </button>
        {state.featuresDocked ? (
          <button
            type="button"
            id="dx-features-toggle"
            className="dx-ib"
            data-act="toggle-features"
            aria-expanded={featuresExpanded}
            aria-controls="dx-feature-highlights"
            aria-label={t(featuresExpanded ? "dx.features.hide" : "dx.features.show")}
            title={t("dx.features.title")}
            onClick={onOpenFeatures}
          >
            <span
              className="dx-feature-gift"
              aria-hidden="true"
              // The prototype carries the glyph as an inline mask-image; the ported
              // rule has the mask's size and position but not the image, so the
              // span painted as a solid square until the URL came from here. Quoted:
              // Vite inlines the file as a data: URL that holds single quotes, which
              // an unquoted url() cannot, and the browser drops the declaration.
              style={{ maskImage: `url("${giftIcon}")`, WebkitMaskImage: `url("${giftIcon}")` }}
            />
          </button>
        ) : null}
        <button
          type="button"
          className={state.page === "settings" ? "dx-footer-item dx-selected" : "dx-footer-item"}
          data-act="settings"
          aria-keyshortcuts="Meta+, Control+,"
          aria-label={t("dx.nav.settings")}
          title={t("dx.nav.settings")}
          onClick={() => dispatch({ type: "go", page: "settings" })}
        >
          <span className="dx-footer-leading">
            <Settings className="dx-icon" size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
        </button>
      </div>
    </aside>
  );
}
