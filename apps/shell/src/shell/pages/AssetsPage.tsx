import { useEffect, useMemo, useState, type KeyboardEvent } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import { useAgent } from "../agent/AgentContext";
import { statusKeyOf, useFileActions } from "../chrome/useFileActions";
import { formatDateTime } from "../kit/format";
import { FileIcon, Icon, extensionOf } from "../kit/Icon";
import { useLibraryActions } from "../nav/useLibraryActions";
import type { FileMeta } from "../../shared/uiPort";
import { useShell, type Chat } from "../state/ShellContext";
import { filesTouchedBy } from "./fileRows";
import { OfflineBanner } from "./OfflineBanner";

type Format = "all" | "office" | "text" | "pdf" | "images";
type StatusFilter = "all" | "review" | "working" | "saved" | "attention";

const TEXT_EXTENSIONS = ["txt", "md", "rtf", "html"];
const OFFICE_EXTENSIONS = ["docx", "xlsx", "pptx", "doc", "xls", "ppt"];

function matchesFormat(file: FileMeta, format: Format): boolean {
  const ext = extensionOf(file);
  switch (format) {
    case "all":
      return true;
    case "office":
      return OFFICE_EXTENSIONS.includes(ext);
    case "text":
      return TEXT_EXTENSIONS.includes(ext);
    case "pdf":
      return ext === "pdf";
    case "images":
      return file.type === "image";
  }
}
type Sort = "updated" | "opened" | "name";


/** The files a project's library holds: everything in its folder. */
export function useProjectAssets(): FileMeta[] {
  const { state, files, folders, chats, chatMeta } = useShell();
  const chat = state.chat;
  return useMemo(() => {
    if (!chat) return [];
    const shared = folders.some((folder) => folder.id === chat.folderId && !folder.isDefault);
    if (shared) return files.filter((file) => file.folderId === chat.folderId);
    if (!chat.conversationId) return [];
    const own = chatMeta[chat.conversationId];
    return files.filter((file) => !own?.excludedAssetIds?.includes(file.id)
      && (own?.assetIds?.includes(file.id) || originChatOf(file, chats)?.id === chat.conversationId
        || file.originConversationId === chat.conversationId));
  }, [files, folders, chats, chatMeta, chat]);
}

/**
 * A project's Assets, in the content region — OD-UI-1.2 §09, WORKSPACE-STANDARD §01.
 *
 * The library belongs to the project, not to the conversation: every chat in a
 * project sees the same files, and the heading names the project alone.
 *
 * Type, status, sort and list / thumbnail are the only controls. Add, groups,
 * the source tabs and search were taken off this page (§18 r7), and with them
 * goes any filter a hidden control could have left switched on.
 *
 * A row opens its file from anywhere that is not the checkbox or "More" — name,
 * format, source, time, status, icon, blank space — and keeps the conversation
 * beside it. Enter and Space do the same. The checkbox selects for the batch
 * actions; it never opens.
 */
export function AssetsPage({ scope = "project" }: { scope?: "project" | "local" }) {
  const t = useT();
  const { state, folders, chats, files } = useShell();
  const agent = useAgent();
  const library = useLibraryActions();
  const fileActions = useFileActions();
  const projectAssets = useProjectAssets();
  const assets = scope === "local" ? files : projectAssets;
  const openFile = scope === "local" ? library.openLocalFile : library.openFile;
  const [format, setFormat] = useState<Format>("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<Sort>("updated");
  const [layout, setLayout] = useState<"list" | "grid">("list");
  const [selection, setSelection] = useState<string[]>([]);

  const chatKey = `${scope}:${state.chat?.folderId ?? ""}:${state.chat?.conversationId ?? ""}`;
  // Entering a conversation starts from the whole library, as a list (§16).
  useEffect(() => {
    setFormat("all");
    setStatus("all");
    setSort("updated");
    setLayout("list");
    setSelection([]);
  }, [chatKey]);

  const touched = useMemo(() => filesTouchedBy(agent.task), [agent.task]);
  const statusOf = (file: FileMeta) => fileActions.statusOf(file, touched.working, touched.review);

  const list = useMemo(() => {
    const filtered = assets.filter(
      (file) =>
        matchesFormat(file, format) &&
        // "Needs attention" is a file that failed to save or open.
        (status === "all" || statusOf(file) === (status === "attention" ? "failed" : status)),
    );
    return filtered.sort(
      (a, b) =>
        (sort === "opened"
          ? (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0)
          : sort === "name"
            ? a.name.localeCompare(b.name)
            : b.updatedAt - a.updatedAt) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
    // `statusOf` reads `touched`, which is already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assets, format, status, sort, touched]);

  const project = folders.find((folder) => folder.id === state.chat?.folderId);
  const heading = scope === "local" ? t("dx.nav.local") : project && !project.isDefault ? project.name : t("dx.nav.unfiledShort");
  const selected = list.filter((file) => selection.includes(file.id));
  const filtered = format !== "all" || status !== "all";

  const originOf = (file: FileMeta) => originChatOf(file, chats)?.name ?? "—";

  const toggle = (id: string, on: boolean) =>
    setSelection((current) => (on ? [...new Set([...current, id])] : current.filter((entry) => entry !== id)));

  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>, file: FileMeta) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openFile(file.id);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const rows = [...document.querySelectorAll<HTMLElement>("#dx-file-results [data-row]")];
      const index = rows.indexOf(event.currentTarget);
      rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
    }
  };

  const more = (file: FileMeta) => (
    <button
      type="button"
      className="dx-ib"
      aria-label={t("dx.file.optionsFor", { name: file.name })}
      title={t("dx.file.optionsFor", { name: file.name })}
      data-act="file-menu"
      data-id={file.id}
      onClick={(event) => fileActions.fileMenu(file, event.currentTarget, { open: () => void openFile(file.id) })}
    >
      <Icon name="MoreHorizontal" />
    </button>
  );

  const sourceOf = (file: FileMeta) => t(file.artifactTaskId ? "dx.file.sourceGenerated" : "dx.file.sourceAdded");

  const results =
    list.length === 0 ? (
      <div className="dx-empty">
        <Icon name="Folder" />
        <h2>{t(filtered ? "dx.local.noMatch" : scope === "local" ? "dx.local.empty" : "dx.assets.empty")}</h2>
        <p>{t(filtered ? "dx.assets.noMatchHint" : scope === "local" ? "dx.local.emptyHint" : "dx.assets.emptyHint")}</p>
        {scope === "local" && !filtered && <button type="button" className="dx-btn" onClick={() => void library.openFromDisk()}>{t("dx.local.openFile")}</button>}
        {filtered ? (
          <div className="dx-actions">
            <button
              type="button"
              className="dx-btn"
              data-act="clear-filters"
              onClick={() => {
                setFormat("all");
                setStatus("all");
              }}
            >
              {t("dx.assets.clearFilters")}
            </button>
          </div>
        ) : null}
      </div>
    ) : layout === "grid" ? (
      <div className="dx-cards">
        {list.map((file) => (
          <article
            key={file.id}
            className={selection.includes(file.id) ? "dx-asset-card dx-selected" : "dx-asset-card"}
            tabIndex={0}
            data-row={file.id}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("input,button,a,label")) return;
              setSelection([file.id]);
            }}
            onDoubleClick={() => void openFile(file.id)}
            onKeyDown={(event) => onRowKeyDown(event, file)}
          >
            <label>
              <input
                type="checkbox"
                data-select={file.id}
                checked={selection.includes(file.id)}
                aria-label={t("dx.assets.select", { name: file.name })}
                onChange={(event) => toggle(file.id, event.target.checked)}
              />
            </label>
            <div className="dx-preview">
              <FileIcon ext={extensionOf(file)} size={48} />
            </div>
            <button type="button" className="dx-name-button" data-act="open-file" data-id={file.id} title={file.name} onClick={() => void openFile(file.id)}>
              <span className="dx-ellipsis">{file.name}</span>
            </button>
            <div className="dx-metadata">
              {sourceOf(file)} · {formatDateTime(file.updatedAt)}
            </div>
            <div className="dx-row">
              {t(statusKeyOf(statusOf(file), file, true))}
              {more(file)}
            </div>
          </article>
        ))}
      </div>
    ) : (
      <div className="dx-table-wrap">
        <table>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  data-select-all
                  aria-label={t("dx.assets.selectAll")}
                  checked={list.length > 0 && list.every((file) => selection.includes(file.id))}
                  onChange={(event) => setSelection(event.target.checked ? list.map((file) => file.id) : [])}
                />
              </th>
              <th aria-sort={sort === "name" ? "ascending" : undefined}>{t("dx.column.name")}{sort === "name" ? " ↑" : ""}</th>
              <th className="dx-format-col">{t("dx.column.format")}</th>
              {scope === "project" && <th className="dx-origin-col">{t("dx.column.fromChat")}</th>}
              <th className="dx-source-col">{t("dx.column.source")}</th>
              <th className="dx-time-col" aria-sort={sort === "name" ? undefined : "descending"}>
                {t(sort === "opened" ? "dx.column.lastOpened" : "dx.column.modified")}{sort === "name" ? "" : " ↓"}
              </th>
              <th>{t("dx.column.status")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((file) => {
              const isSelected = selection.includes(file.id);
              return (
                <tr
                  key={file.id}
                  className={isSelected ? "dx-file-row dx-open-row dx-selected" : "dx-file-row dx-open-row"}
                  tabIndex={0}
                  data-row={file.id}
                  data-open-file={file.id}
                  aria-label={t("dx.file.openAria", { name: file.name })}
                  aria-selected={isSelected}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("input,button,a,label,select,textarea")) return;
                    void openFile(file.id);
                  }}
                  onKeyDown={(event) => onRowKeyDown(event, file)}
                >
                  <td>
                    <input
                      type="checkbox"
                      data-select={file.id}
                      aria-label={t("dx.assets.select", { name: file.name })}
                      checked={isSelected}
                      onChange={(event) => toggle(file.id, event.target.checked)}
                    />
                  </td>
                  <td className="dx-name-col">
                    <button type="button" className="dx-name-button" data-act="open-file" data-id={file.id} title={file.name} onClick={() => void openFile(file.id)}>
                      <FileIcon ext={extensionOf(file)} />
                      <span className="dx-ellipsis">{file.name}</span>
                      {file.pinned ? <Icon name="Bookmark" /> : null}
                    </button>
                  </td>
                  <td className="dx-format-col dx-metadata">{extensionOf(file).toUpperCase()}</td>
                  {scope === "project" && <td className="dx-origin-col dx-metadata">{originOf(file)}</td>}
                  <td className="dx-source-col dx-metadata">{sourceOf(file)}</td>
                  <td className="dx-time-col dx-metadata">{formatDateTime(sort === "opened" ? file.lastOpenedAt : file.updatedAt)}</td>
                  <td className="dx-metadata">{t(statusKeyOf(statusOf(file), file, true))}</td>
                  <td>{more(file)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );

  return (
    <section className="dx-page-scroll" data-ui-scope="officedex">
      <header className="dx-page-header">
        <div>
          <h1>{t("dx.assets.title")}</h1>
          <p>{heading}</p>
        </div>
        {scope === "local" && <button type="button" className="dx-btn" onClick={() => void library.openFromDisk()}><Icon name="FolderOpen" />{t("dx.action.open")}</button>}
      </header>
      <OfflineBanner />
      <div className="dx-toolbar">
        <select aria-label={t("dx.assets.typeAria")} data-filter="format" value={format} onChange={(event) => setFormat(event.target.value as Format)}>
          <option value="all">{t("dx.assets.allTypes")}</option>
          <option value="office">{t("dx.assets.typeOffice")}</option>
          <option value="text">{t("dx.assets.typeText")}</option>
          <option value="pdf">{t("dx.type.pdf")}</option>
          <option value="images">{t("dx.assets.typeImages")}</option>
        </select>
        <select aria-label={t("dx.assets.statusAria")} data-filter="taskFilter" value={status} onChange={(event) => setStatus(event.target.value as StatusFilter)}>
          <option value="all">{t("dx.assets.allStatuses")}</option>
          <option value="review">{t("dx.status.review")}</option>
          <option value="working">{t("dx.assets.statusWorking")}</option>
          <option value="saved">{t("dx.status.saved")}</option>
          <option value="attention">{t("dx.status.attention")}</option>
        </select>
        <label className="dx-local-sort">
          <span>{t("dx.local.sortBy")}</span>
          <select aria-label={t(scope === "local" ? "dx.local.sortAria" : "dx.assets.sortAria")} data-filter="sort" value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
            <option value="updated">{t("dx.column.modified")}</option>
            <option value="opened">{t("dx.column.lastOpened")}</option>
            <option value="name">{t("dx.column.name")}</option>
          </select><Icon name="ChevronDown" size={14} />
        </label>
        <div className="dx-actions dx-end">
          {(["list", "grid"] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="dx-ib"
              aria-label={t(value === "list" ? "dx.view.list" : "dx.view.thumbnail")}
              title={t(value === "list" ? "dx.view.list" : "dx.view.thumbnail")}
              data-act="layout"
              data-id={value}
              aria-pressed={layout === value}
              onClick={() => setLayout(value)}
            >
              <Icon name={value === "list" ? "List" : "Table2"} />
            </button>
          ))}
        </div>
      </div>
      <div id="dx-file-results">
        {selected.length > 0 ? (
          <div className="dx-batch">
            <span>{t("dx.assets.selected", { count: selected.length })}</span>
            <button type="button" className="dx-btn" data-act="favorite-selected" onClick={() => selected.forEach((file) => void library.setFavorite(file.id, true))}>
              {t("dx.menu.favorite")}
            </button>
            <button type="button" className="dx-btn" data-act="remove-assets" onClick={() => fileActions.removeFromAssets(selected)}>
              {t("dx.menu.remove")}
            </button>
            <button type="button" className="dx-btn" data-act="clear-selection" onClick={() => setSelection([])}>
              {t("dx.assets.clearSelection")}
            </button>
          </div>
        ) : null}
        {results}
      </div>
    </section>
  );
}

/**
 * "From chat": the conversation that made the file, or undefined.
 *
 * By the recorded origin when the port wrote one; otherwise by the run that
 * produced it. A conversation's `summary.id` is its *first* run's id, so the
 * run list (`runTaskIds`) is what finds a file made by a later run — before
 * it existed, every follow-up's output showed as "—".
 */
export function originChatOf(
  file: Pick<FileMeta, "originConversationId" | "artifactTaskId">,
  chats: readonly Pick<Chat, "id" | "name" | "summary">[],
): Pick<Chat, "id" | "name" | "summary"> | undefined {
  const byOrigin = file.originConversationId ? chats.find((entry) => entry.id === file.originConversationId) : undefined;
  if (byOrigin) return byOrigin;
  const taskId = file.artifactTaskId;
  if (!taskId) return undefined;
  return chats.find(
    (entry) =>
      entry.summary.id === taskId
      || entry.summary.runTaskIds?.includes(taskId)
      || entry.summary.image?.runs.some((run) => run.taskId === taskId),
  );
}
