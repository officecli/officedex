import { useCallback } from "react";
import { Archive, Pencil, Pin, PinOff, RotateCcw, SquarePen, Trash2 } from "lucide-react";

import { useT } from "@officedex/ui-shared/i18n";
import { openConfirmDialog, openNameDialog } from "../kit/dialogs";
import { notice, openMenu } from "../kit/layers";
import { usePort } from "../port/PortContext";
import { attempt } from "../port/reportPortFailure";
import { activeProject, useShell, type Chat, type Project } from "../state/ShellContext";
import type { AgentStatus } from "../../shared/uiPort";
import { useChatEntry } from "./useChatEntry";

/**
 * The project and conversation menus, and the dialogs behind them.
 *
 * Short verbs, because the row already says what they act on (§18 r7): New
 * Chat / Rename / Archive / Delete for a project, Rename / Pin / Archive /
 * Delete for a conversation (moving between projects is done by dragging in
 * the sidebar). The confirmation keeps the object and the consequence in full
 * — a short menu label is not a licence to make the dialog vague.
 *
 * Archive and Delete are both recoverable, from Projects & conversations.
 * Neither touches a file.
 */
/** What Delete stops: a run under way, or one held paused. Review waits on the user and stays. */
const STOPPABLE = new Set<AgentStatus>(["reading", "writing", "working", "paused"]);
/** Conversations with an active, paused, or pending-review turn cannot switch projects mid-run. */
const UNMOVABLE = new Set<AgentStatus>(["reading", "writing", "working", "paused", "awaiting-review"]);

export function canMoveChat(chat: Pick<Chat, "summary">): boolean {
  return !UNMOVABLE.has(chat.summary.status);
}

export function useWorkspaceMenus() {
  const t = useT();
  const port = usePort();
  const { state, dispatch, chats, projects, reload, setChatMeta, setProjectMeta } = useShell();

  const entry = useChatEntry();

  /*
   * A project needs only its name (1.0.12 §一). Once it exists, Home's composer
   * is focused with the project chosen — no empty three columns, no Assets.
   */
  const newProject = useCallback(() => {
    openNameDialog({
      title: t("dx.project.new"),
      label: t("dx.project.nameLabel"),
      action: t("dx.action.create"),
      pendingLabel: t("dx.form.creating"),
      form: "new-project",
      onSubmit: async (name) => {
        if (projects.some((project) => project.name === name && !project.deleted)) {
          return t("dx.project.nameTaken");
        }
        const folder = await port.folders.create(name);
        await reload();
        entry.startChat(folder.id);
      },
    });
  }, [t, port, projects, reload, entry]);

  /*
   * A chat is not named up front any more (1.0.12 §一, §四): New chat puts
   * Home's composer on a draft chat in the project, and the first accepted
   * message names it. The draft has an id from the start and a row in the
   * tree, so it survives Home, another project and a relaunch, and its first
   * message is sent under the same id. Rename stays in the chat's menu.
   */
  const newChat = useCallback((folderId: string) => entry.startChat(folderId), [entry]);

  const leaveChatIfOpen = useCallback(
    (matches: (chat: { folderId: string; conversationId: string | null }) => boolean) => {
      if (state.chat && matches(state.chat)) dispatch({ type: "go", page: "projects" });
    },
    [state.chat, dispatch],
  );

  /*
   * Deleting stops what is running, waiting or paused in the conversations it
   * takes away (1.0.12 §五); archiving only hides them and leaves runs going.
   * Restoring brings the rows back and never starts anything again.
   */
  const stopRuns = useCallback(
    async (affected: readonly Chat[]) => {
      for (const chat of affected) {
        if (STOPPABLE.has(chat.summary.status)) await attempt(() => port.agent.finish(chat.summary.id));
      }
    },
    [port],
  );

  const renameProject = useCallback(
    (project: Project) =>
      openNameDialog({
        title: t("dx.menu.rename"),
        label: t("dx.project.nameLabel"),
        initial: project.name,
        action: t("dx.menu.rename"),
        form: "rename-project",
        onSubmit: async (name) => {
          if (projects.some((other) => other.id !== project.id && other.name === name && !other.deleted)) {
            return t("dx.project.nameTaken");
          }
          await port.folders.rename(project.id, name);
          await reload();
        },
      }),
    [t, port, projects, reload],
  );

  const restoreProject = useCallback(
    (project: Project) => {
      setProjectMeta(project.id, { archived: false, deleted: false, deletedAt: undefined });
      dispatch({ type: "reveal-folder", folderId: project.id });
      notice(t("dx.project.restored"));
    },
    [t, setProjectMeta, dispatch],
  );

  const deleteProject = useCallback(
    (project: Project) => {
      const affected = chats.filter((chat) => chat.folderId === project.id && !chat.deleted);
      const running = affected.filter((chat) => STOPPABLE.has(chat.summary.status)).length;
      openConfirmDialog({
        title: t("dx.project.deleteTitle", { name: project.name }),
        danger: true,
        body: (
          <>
            <p>{t("dx.project.deleteBody", { name: project.name, count: affected.length })}</p>
            <p>{t(running ? "dx.delete.stopsTasks" : "dx.delete.keepsFiles", { count: running })}</p>
          </>
        ),
        action: t("dx.project.deleteAction"),
        onConfirm: async () => {
          await stopRuns(affected);
          setProjectMeta(project.id, { deleted: true, deletedAt: Date.now() });
          leaveChatIfOpen((chat) => chat.folderId === project.id);
          notice(t("dx.project.deleted"));
        },
      });
    },
    [t, chats, stopRuns, setProjectMeta, leaveChatIfOpen],
  );

  const projectMenu = useCallback(
    (project: Project, anchor: HTMLElement) => {
      const restore = { label: t("dx.menu.restore"), leading: <RotateCcw size={15} strokeWidth={1.5} />, onSelect: () => restoreProject(project) };
      if (project.deleted) {
        openMenu(anchor, [restore]);
        return;
      }
      openMenu(anchor, [
        project.archived ? restore : { label: t("dx.menu.newChat"), leading: <SquarePen size={15} strokeWidth={1.5} />, onSelect: () => newChat(project.id) },
        { label: t("dx.menu.rename"), leading: <Pencil size={15} strokeWidth={1.5} />, onSelect: () => renameProject(project) },
        "-",
        ...(project.archived
          ? []
          : [
              {
                label: t("dx.menu.archive"),
                leading: <Archive size={15} strokeWidth={1.5} />,
                onSelect: () => {
                  setProjectMeta(project.id, { archived: true });
                  leaveChatIfOpen((chat) => chat.folderId === project.id);
                  notice(t("dx.project.archived"), {
                    key: `archive-project:${project.id}`,
                    label: t("dx.action.undo"),
                    onClick: () => setProjectMeta(project.id, { archived: false }),
                  });
                },
              },
            ]),
        { label: t("dx.menu.delete"), leading: <Trash2 size={15} strokeWidth={1.5} />, onSelect: () => deleteProject(project) },
      ]);
    },
    [t, newChat, renameProject, restoreProject, deleteProject, setProjectMeta, leaveChatIfOpen],
  );

  const restoreChat = useCallback(
    (chat: Chat) => {
      const project = projects.find((entry) => entry.id === chat.folderId);
      if (project && !activeProject(project)) {
        notice(t("dx.chat.restoreProjectFirst"));
        return;
      }
      setChatMeta(chat.id, { archived: false, deleted: false, deletedAt: undefined });
      if (project) dispatch({ type: "reveal-folder", folderId: project.id });
      notice(t("dx.chat.restored"));
    },
    [t, projects, setChatMeta, dispatch],
  );

  const moveChat = useCallback(
    async (chat: Chat, targetFolderId: string, options: { announce?: boolean } = {}): Promise<boolean> => {
      if (chat.folderId === targetFolderId) return false;
      if (!canMoveChat(chat)) {
        notice(t("dx.chat.moveBusy"));
        return false;
      }
      const previousFolderId = chat.folderId;
      const targetProject = projects.find((entry) => entry.id === targetFolderId && activeProject(entry));
      let moved = false;
      await attempt(async () => {
        if (chat.started) {
          if (!port.agent.moveConversation) throw new Error(t("dx.menu.moveDesktopOnly"));
          await port.agent.moveConversation(chat.id, targetFolderId);
        }
        setChatMeta(chat.id, { folderId: targetFolderId });
        dispatch({ type: "move-chat", conversationId: chat.id, folderId: targetFolderId, reveal: Boolean(targetProject) });
        if (chat.started) await reload();
        moved = true;
      });
      if (moved && options.announce !== false) {
        const message = targetProject
          ? t("dx.chat.movedToProject", { name: targetProject.name })
          : t("dx.chat.movedToUnfiled");
        notice(message, {
          key: `move-chat:${chat.id}`,
          label: t("dx.action.undo"),
          onClick: () => void moveChat({ ...chat, folderId: targetFolderId }, previousFolderId, { announce: false }),
        });
      }
      return moved;
    },
    [t, projects, port, setChatMeta, dispatch, reload],
  );

  const chatMenu = useCallback(
    (chat: Chat, anchor: HTMLElement) => {
      const isOpen = (ref: { conversationId: string | null }) => ref.conversationId === chat.id;
      const restore = { label: t("dx.menu.restore"), leading: <RotateCcw size={15} strokeWidth={1.5} />, onSelect: () => restoreChat(chat) };
      const rename = {
        label: t("dx.menu.rename"),
        leading: <Pencil size={15} strokeWidth={1.5} />,
        onSelect: () =>
          openNameDialog({
            title: t("dx.menu.rename"),
            label: t("dx.chat.nameLabel"),
            initial: chat.name,
            action: t("dx.menu.rename"),
            onSubmit: (name) => setChatMeta(chat.id, { name }),
          }),
      };
      const remove = {
        label: t("dx.menu.delete"),
        leading: <Trash2 size={15} strokeWidth={1.5} />,
        onSelect: () => {
          const running = STOPPABLE.has(chat.summary.status) ? 1 : 0;
          openConfirmDialog({
            title: t("dx.chat.deleteTitle", { name: chat.name }),
            danger: true,
            body: (
              <>
                <p>{t("dx.chat.deleteBody", { name: chat.name })}</p>
                <p>{t(running ? "dx.delete.stopsTasks" : "dx.delete.keepsFiles", { count: running })}</p>
              </>
            ),
            action: t("dx.chat.deleteAction"),
            onConfirm: async () => {
              await stopRuns([chat]);
              setChatMeta(chat.id, { deleted: true, deletedAt: Date.now() });
              leaveChatIfOpen(isOpen);
              notice(t("dx.chat.deleted"));
            },
          });
        },
      };
      if (chat.deleted) {
        openMenu(anchor, [restore]);
        return;
      }
      if (chat.archived) {
        openMenu(anchor, [restore, rename, "-", remove]);
        return;
      }
      openMenu(anchor, [
        rename,
        {
          label: t(chat.pinned ? "dx.menu.unpin" : "dx.menu.pin"),
          leading: chat.pinned ? <PinOff size={15} strokeWidth={1.5} /> : <Pin size={15} strokeWidth={1.5} />,
          onSelect: () => setChatMeta(chat.id, { pinned: !chat.pinned }),
        },
        "-",
        {
          label: t("dx.menu.archive"),
          leading: <Archive size={15} strokeWidth={1.5} />,
          onSelect: () => {
            setChatMeta(chat.id, { archived: true });
            leaveChatIfOpen(isOpen);
            notice(t("dx.chat.archived"), {
              key: `archive-chat:${chat.id}`,
              label: t("dx.action.undo"),
              onClick: () => setChatMeta(chat.id, { archived: false }),
            });
          },
        },
        remove,
      ]);
    },
    [t, setChatMeta, leaveChatIfOpen, stopRuns, restoreChat],
  );

  return { newProject, newChat, projectMenu, chatMenu, restoreProject, restoreChat, moveChat, chats };
}
