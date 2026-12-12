import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { MessageSquare, Search } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import { useChatEntry } from "../chrome/useChatEntry";
import { FileIcon, extensionOf } from "../kit/Icon";
import { modalIsOpen, openModal } from "../kit/layers";
import { usableChat, useShell } from "../state/ShellContext";
import { searchConversations, sidebarChatName } from "./conversationNav";
import { useLibraryActions } from "./useLibraryActions";

export function useConversationSearch() {
  const t = useT();
  return () => {
    if (modalIsOpen()) return;
    openModal({
      title: t("dx.sidebar.search"),
      className: "conversation-search",
      render: (close) => <ConversationSearch close={close} />,
    });
  };
}

function ConversationSearch({ close }: { close: () => void }) {
  const t = useT();
  const { chats, files, projects, defaultFolderId, chatMeta } = useShell();
  const { openChat } = useChatEntry();
  const { openLocalFile } = useLibraryActions();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const results = useMemo(
    () => searchConversations(chats.filter((chat) => usableChat(chat, projects, defaultFolderId)), files, chatMeta, query),
    [chats, files, projects, defaultFolderId, chatMeta, query],
  );
  const rows = [
    ...results.chats.map(({ chat, matchedFile }) => ({
      id: `dx-search-chat-${chat.id}`,
      title: chat.name,
      name: sidebarChatName(chat, chatMeta[chat.id]),
      detail: [projects.find((project) => project.id === chat.folderId)?.name, matchedFile?.name]
        .filter(Boolean).join(" · "),
      icon: <MessageSquare className="dx-icon" size={16} aria-hidden="true" />,
      open: () => void openChat(chat),
    })),
    ...results.files.map((file) => ({
      id: `dx-search-file-${file.id}`,
      title: file.name,
      name: file.name,
      detail: projects.find((project) => project.id === file.folderId)?.name ?? t("dx.nav.local"),
      icon: <FileIcon ext={extensionOf(file)} size={16} />,
      open: () => void openLocalFile(file.id),
    })),
  ];
  const active = rows.find((row) => row.id === selectedId) ?? rows[0];
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (active) document.getElementById(active.id)?.scrollIntoView?.({ block: "nearest" });
  }, [active?.id]);

  const activate = (row: (typeof rows)[number]) => {
    close();
    row.open();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (!active) return;
    if (event.key === "Enter") {
      event.preventDefault();
      activate(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = rows.indexOf(active);
      const nextIndex = (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      setSelectedId(rows[nextIndex].id);
    }
  };

  const renderRow = (row: (typeof rows)[number]) => (
    <div
      key={row.id}
      id={row.id}
      role="option"
      aria-label={row.detail ? `${row.title}, ${row.detail}` : row.title}
      aria-selected={active?.id === row.id}
      className="dx-conversation-search-result"
      title={row.title}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => activate(row)}
    >
      {row.icon}
      <span className="dx-conversation-search-text">
        <span className="dx-ellipsis">{row.name}</span>
        {row.detail ? <span className="dx-metadata dx-ellipsis">{row.detail}</span> : null}
      </span>
    </div>
  );

  return (
    <>
      <div className="dx-search dx-conversation-search-input">
        <Search className="dx-icon" size={16} aria-hidden="true" />
        <input
          role="combobox"
          aria-label={t("dx.sidebar.search")}
          aria-autocomplete="list"
          aria-controls="dx-conversation-search-results"
          aria-expanded="true"
          aria-activedescendant={active?.id}
          placeholder={t("dx.sidebar.searchPlaceholder")}
          value={query}
          onChange={(event) => {
            setSelectedId(null);
            list.current?.scrollTo?.(0, 0);
            setQuery(event.target.value);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div ref={list} id="dx-conversation-search-results" className="dx-conversation-search-results" role="listbox" aria-label={t("dx.sidebar.search")}>
        {results.chats.length ? (
          <div role="group" aria-label={t("dx.projects.chats")}>
            {rows.slice(0, results.chats.length).map(renderRow)}
          </div>
        ) : null}
        {results.files.length ? (
          <div role="group" aria-label={t("dx.sidebar.files")}>
            <div aria-hidden="true" className="dx-metadata dx-conversation-search-group">{t("dx.sidebar.files")}</div>
            {rows.slice(results.chats.length).map(renderRow)}
          </div>
        ) : null}
      </div>
      {!rows.length ? <p className="dx-metadata dx-conversation-search-empty" role="status">{t("dx.sidebar.searchEmpty")}</p> : null}
    </>
  );
}
