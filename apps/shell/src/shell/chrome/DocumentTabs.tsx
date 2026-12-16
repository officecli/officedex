import { useEffect, useMemo, useRef, type DragEvent, type KeyboardEvent } from "react";
import { Cloud, CloudCheck, Eye, Maximize, Minimize, Share } from "lucide-react";

import { useT } from "@officedex/ui-shared/i18n";
import moreIcon from "../assets/titlebar/more.svg";
import { useCanvas } from "../canvas/CanvasContext";
import { useCanvasFileFailures } from "../canvas/useCanvasFileFailures";
import { useCanvasContentSync } from "../canvas/useCanvasContentSync";
import { DexFace } from "../dex/DexFace";
import { FileIcon, Icon, extensionOf } from "../kit/Icon";
import { usePort } from "../port/PortContext";
import { fileFailureMessageKey } from "@officedex/contracts/fileFailure";
import type { FileMeta } from "../../shared/uiPort";
import { useShell } from "../state/ShellContext";
import { hasChat, showsFocusLauncher, showsTabStrip, tabIsChat } from "../state/shellReducer";
import { closeTabShortcutLabel, isCloseTabShortcut } from "./closeTabShortcut";
import { STAGE_TAB_ID, type LiveStageTab } from "./liveStageTab";
import { RestartUpdatePill } from "./RestartUpdatePill";
import { statusKeyOf, useFileActions } from "./useFileActions";
import { notice } from "../kit/layers";

const withoutExtension = (name: string) => name.replace(/\.[^.]+$/, "");

/** The tab row has no review state of its own; that is Assets' column. */
const NO_REVIEW: ReadonlySet<string> = new Set();

/**
 * The content region's top row — OD-UI-1.2 §08, §10, §17.
 *
 * On Home, Local, Projects and Settings it is a blank 40px band. Everywhere
 * else it is the document tabs: 32px tabs with a 10px radius in a 40px row,
 * one selection surface per tab (the whole tab, never the title button inside
 * it), and the save / share / editor actions at the right end when a document
 * is on screen.
 *
 * A tab remembers whether it was opened from a conversation or from Local
 * (`data-context`), per file, and activating it restores that context (§18).
 * Neither kind draws a Dex watermark any more (1.0.12 UI-13).
 *
 * `workingFileIds` are files an agent run is writing to right now: their icon
 * slot shows Dex instead of the file type, without the name or the width
 * moving. `unread` is the blue dot, cleared by opening the file.
 */
export function DocumentTabs({
  workingFileIds,
  stageTab,
  showUpdatePill = true,
}: {
  workingFileIds: ReadonlySet<string>;
  stageTab?: LiveStageTab | null;
  showUpdatePill?: boolean;
}) {
  const t = useT();
  const port = usePort();
  const { state, dispatch, files, chats, currentChat, activeFile, folders } = useShell();
  const fileActions = useFileActions();
  const canvas = useCanvas();
  const dragged = useRef<string | null>(null);
  const tablist = useRef<HTMLDivElement>(null);

  // The editor's own failures land here because this row is where they show:
  // the tab keeps its dot, the status reads "Save failed", Retry sits beside it.
  useCanvasFileFailures(canvas, fileActions.retry);
  // An applied or undone suggestion rewrote a file; the editor holding it reloads.
  useCanvasContentSync(canvas);

  const open = useMemo(
    () =>
      state.openFileIds
        .map((id) => files.find((file) => file.id === id))
        .filter((file): file is FileMeta => Boolean(file)),
    [state.openFileIds, files],
  );

  const selectedId = state.page === "editor" ? state.activeFileId : null;
  const activeStageTab = state.page === "editor" && state.stage && !selectedId && !state.demo ? (stageTab ?? null) : null;
  const activeTabId = selectedId ?? (activeStageTab ? STAGE_TAB_ID : null);
  // A tablist has exactly one tab stop; with nothing selected it is the first tab.
  const tabStopId =
    activeTabId === STAGE_TAB_ID
      ? STAGE_TAB_ID
      : open.some((file) => file.id === selectedId)
        ? selectedId
        : (open[0]?.id ?? null);
  const closeShortcut = useMemo(() => closeTabShortcutLabel(), []);

  /*
   * ⌘W closes the document on screen by the same path the X takes, so an
   * unsaved file still gets its question. Capture phase: the chord has to work
   * while focus is inside a mounted editor. With no document on screen the key
   * is left alone and keeps meaning "close the window".
   */
  useEffect(() => {
    const removeCloseTab = port.window.onCloseTabRequested?.(() => {
      if (document.getElementById("dx-workspace")?.inert) return;
      if (activeFile) fileActions.close(activeFile);
      else port.window.close();
    });
    if (!activeFile) return removeCloseTab;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (document.getElementById("dx-workspace")?.inert || !isCloseTabShortcut(event)) return;
      event.preventDefault();
      fileActions.close(activeFile);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      removeCloseTab?.();
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeFile, fileActions, port]);

  /*
   * The tab on screen is always in view (UX28-08). Opening or creating a file
   * with several tabs already open switched the document but left the strip
   * scrolled to its start, so the active tab — the only place the file's name
   * shows — sat out of sight. Only the strip scrolls; nothing around it moves.
   */
  useEffect(() => {
    if (!activeTabId) return;
    const frame = requestAnimationFrame(() => {
      const list = tablist.current;
      const tab = list?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(activeTabId)}"]`);
      if (!list || !tab) return;
      const bounds = list.getBoundingClientRect();
      const box = tab.getBoundingClientRect();
      if (box.left < bounds.left) list.scrollLeft -= bounds.left - box.left;
      else if (box.right > bounds.right) list.scrollLeft += box.right - bounds.right;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTabId, state.openFileIds.length]);

  if (!showsTabStrip(state)) {
    return (
      <div className="dx-home-top" data-ui-scope="officedex">
        {showUpdatePill && <RestartUpdatePill />}
      </div>
    );
  }

  const activeStatus = activeFile ? fileActions.statusOf(activeFile, workingFileIds, NO_REVIEW) : "saved";
  const statusLabel = activeFile ? t(statusKeyOf(activeStatus, activeFile)) : "";
  const saveHint = activeFile?.failure ? t(fileFailureMessageKey(activeFile.failure))
    : activeStatus === "unsaved" ? t("dx.status.unsavedSaveHint") : statusLabel;
  const maximized = showsFocusLauncher(state);
  const paneLabel = t(maximized ? "dx.focus.restorePane" : "dx.focus.maximizePane");
  const PaneIcon = maximized ? Minimize : Maximize;
  const paneButton = (hasChat(state) || maximized) && (
    <button
      type="button"
      className="dx-source-title-button"
      data-act="toggle-focus"
      aria-label={paneLabel}
      data-tooltip={paneLabel}
      aria-keyshortcuts="Meta+\ Control+\"
      onClick={() => dispatch({ type: "toggle-focus", narrow: window.innerWidth <= 960 })}
    >
      <PaneIcon size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const totalTabs = open.length + (activeStageTab ? 1 : 0);
    if (totalTabs === 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? totalTabs - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + totalTabs) % totalTabs;
    if (activeStageTab && next === open.length) {
      dispatch({ type: "enter-stage" });
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`.dx-tab-title[data-id="${CSS.escape(STAGE_TAB_ID)}"]`)?.focus(),
      );
      return;
    }
    const file = open[next];
    if (!file) return;
    dispatch({ type: "activate-file", fileId: file.id });
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`.dx-tab-title[data-id="${CSS.escape(file.id)}"]`)?.focus(),
    );
  };

  const onDrop = (event: DragEvent<HTMLDivElement>, target: FileMeta) => {
    const moving = dragged.current;
    dragged.current = null;
    if (!moving || moving === target.id) return;
    event.preventDefault();
    dispatch({ type: "move-tab", fileId: moving, toIndex: state.openFileIds.indexOf(target.id) });
  };

  const contextLabel = (file: FileMeta) => {
    const context = state.tabContexts[file.id];
    if (!context) return t("dx.tab.contextLocal");
    const chat = chats.find((entry) => entry.id === context.conversationId);
    return t("dx.tab.contextChat", { name: chat?.name ?? t("dx.chat.untitled") });
  };

  const stageContextLabel = state.chat
    ? t("dx.tab.contextChat", { name: currentChat?.name ?? state.pendingChatName ?? t("dx.chat.untitled") })
    : t("dx.tab.contextLocal");
  const stageFolder = state.chat ? folders.find((entry) => entry.id === state.chat!.folderId) : undefined;

  return (
    <div className="dx-tabs-strip" data-ui-scope="officedex">
      <div ref={tablist} className="dx-document-tabs" role="tablist" aria-label={t("dx.tab.listAria")}>
        {open.map((file, index) => {
          const active = file.id === selectedId;
          const chatTab = tabIsChat(state, file.id);
          const folder = folders.find((entry) => entry.id === file.folderId);
          return (
            <div
              key={file.id}
              className={active ? "dx-file-tab dx-active" : "dx-file-tab"}
              draggable
              data-tab={file.id}
              data-context={chatTab ? "chat" : "local"}
              data-failed={file.failure ? file.failure.kind : undefined}
              onDragStart={(event) => {
                dragged.current = file.id;
                event.dataTransfer.setData("text/plain", file.id);
              }}
              onDragOver={(event) => {
                if (dragged.current) event.preventDefault();
              }}
              onDrop={(event) => onDrop(event, file)}
            >
              <button
                type="button"
                className="dx-tab-title"
                role="tab"
                tabIndex={file.id === tabStopId ? 0 : -1}
                aria-selected={active}
                data-act="open-tab"
                data-id={file.id}
                title={`${file.name} — ${contextLabel(file)}${folder ? ` — ${folder.path || folder.name}` : ""}${
                  file.failure ? ` — ${t(fileFailureMessageKey(file.failure))}` : ""
                }`}
                onClick={() => dispatch({ type: "activate-file", fileId: file.id })}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {workingFileIds.has(file.id) ? (
                  <DexFace state="write" variant="tiny" />
                ) : (
                  <FileIcon ext={extensionOf(file)} size={16} />
                )}
                <span className="dx-ellipsis">{withoutExtension(file.name)}</span>
                {file.dirty || file.failure ? (
                  <i
                    className="dx-dirty-mark"
                    title={t(file.failure ? fileFailureMessageKey(file.failure) : "dx.status.unsavedChanges")}
                  >
                    •
                  </i>
                ) : null}
                {state.unreadFileIds.includes(file.id) ? <i className="dx-dot" title={t("dx.tab.unread")} /> : null}
              </button>
              <button
                type="button"
                className="dx-ib"
                aria-label={t("dx.tab.close", { name: file.name })}
                aria-keyshortcuts={active ? "Meta+W Control+W" : undefined}
                title={active ? `${t("dx.tab.close", { name: file.name })} (${closeShortcut})` : t("dx.tab.close", { name: file.name })}
                data-act="close-file"
                data-id={file.id}
                onClick={() => fileActions.close(file)}
                onContextMenu={(event) => {
                  event.preventDefault();
                }}
              >
                <Icon name="X" />
              </button>
            </div>
          );
        })}
        {activeStageTab ? (
          <div
            className="dx-file-tab dx-active"
            data-tab={STAGE_TAB_ID}
            data-stage-tab="true"
            data-context={state.chat ? "chat" : "local"}
          >
            <button
              type="button"
              className="dx-tab-title"
              role="tab"
              tabIndex={STAGE_TAB_ID === tabStopId ? 0 : -1}
              aria-selected={true}
              data-act="open-stage-tab"
              data-id={STAGE_TAB_ID}
              title={`${activeStageTab.title} — ${stageContextLabel}${stageFolder ? ` — ${stageFolder.path || stageFolder.name}` : ""}`}
              onClick={() => dispatch({ type: "enter-stage" })}
              onKeyDown={(event) => onTabKeyDown(event, open.length)}
            >
              {activeStageTab.ext ? (
                <FileIcon ext={activeStageTab.ext} size={16} />
              ) : (
                <DexFace state="write" variant="tiny" />
              )}
              <span className="dx-ellipsis">{activeStageTab.title}</span>
            </button>
          </div>
        ) : null}
      </div>

      {activeFile ? (
        <div className="dx-source-header-actions dx-source-action-icons">
          <button
            type="button"
            className={activeFile.failure ? "dx-save-failure" : "dx-source-title-button"}
            data-act="save"
            aria-keyshortcuts={activeFile.failure ? undefined : "Meta+S Control+S"}
            data-tooltip={saveHint}
            data-id={activeFile.id}
            data-status={activeStatus}
            aria-label={
              activeFile.failure
                ? t(fileFailureMessageKey(activeFile.failure))
                : t("dx.file.saveAria", { name: activeFile.name })
            }
            title={saveHint}
            onClick={() => void (activeFile.failure ? fileActions.retry(activeFile) : fileActions.save(activeFile))}
          >
            {activeFile.failure ? (
              <Icon name="CircleHelp" size={14} />
            ) : activeStatus === "working" ? (
              <span className="dx-spinner" aria-hidden="true" />
            ) : activeStatus === "unsaved" ? (
              <Cloud size={16} strokeWidth={1.5} aria-hidden="true"><circle cx="12" cy="14" r="2" fill="currentColor" stroke="none" /></Cloud>
            ) : (
              <CloudCheck size={16} strokeWidth={1.5} aria-hidden="true" />
            )}
            {activeFile.failure && <span>{statusLabel}</span>}
          </button>
          {activeFile.failure ? (
            <button
              type="button"
              className="dx-source-retry"
              data-act={activeFile.failure.kind === "open" ? "reopen" : "retry-save"}
              data-id={activeFile.id}
              aria-label={t(activeFile.failure.kind === "open" ? "dx.file.reopenAria" : "dx.file.retrySaveAria", {
                name: activeFile.name,
              })}
              onClick={() => void fileActions.retry(activeFile)}
            >
              {t(activeFile.failure.kind === "open" ? "dx.action.reopen" : "dx.action.retrySave")}
            </button>
          ) : null}
          <button
            type="button"
            className="dx-source-title-button"
            data-act="share"
            aria-label={t("dx.menu.share")}
            data-tooltip={t("dx.menu.share")}
            data-id={activeFile.id}
            onClick={() => fileActions.share(activeFile)}
          >
            <Share size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
            {activeFile.type !== "image" && canvas?.popOut ? <button
              type="button"
              className="dx-source-title-button"
              data-act="pop-out-document"
              aria-label={t("dx.document.popOut")}
              title={t("dx.document.popOut")}
              data-tooltip={activeFile.failure || activeFile.dirty ? `${t("dx.document.popOut")} · ${t(activeFile.failure ? fileFailureMessageKey(activeFile.failure) : "dx.status.unsavedChanges")}` : undefined}
              disabled={activeFile.dirty || Boolean(activeFile.failure)}
              onClick={() => void canvas.popOut!(activeFile.id).catch(() => notice(t("dx.document.popOutError")))}
            ><Eye size={16} strokeWidth={1.5} aria-hidden="true" /></button> : null}
            <button
              type="button"
              className="dx-source-title-button"
              data-act="file-menu"
              data-id={activeFile.id}
              aria-label={t("dx.file.options")}
              title={t("dx.file.options")}
              onClick={(event) =>
                fileActions.fileMenu(activeFile, event.currentTarget, {
                  omitOpen: true,
                })
              }
            >
              <img src={moreIcon} alt="" />
            </button>
            {paneButton}
        </div>
      ) : paneButton && (
        <div className="dx-source-header-actions">{paneButton}</div>
      )}
      {showUpdatePill && <RestartUpdatePill />}
    </div>
  );
}
