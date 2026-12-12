import type { Locale } from "@officedex/ui-shared/i18n";
import type { FileMeta } from "../../shared/uiPort";
import type { ChatMeta } from "../state/libraryMeta";
import type { Chat } from "../state/ShellContext";

export const RECENT_CHATS_LIMIT = 8;

/** Pinning is an ordering preference within a project, not an activity timestamp. */
export function recentChats(chats: readonly Chat[]): Chat[] {
  return [...chats].sort((a, b) => (b.summary.updatedAt ?? 0) - (a.summary.updatedAt ?? 0));
}

export function sidebarChatName(chat: Chat, meta?: ChatMeta): string {
  if (meta?.name?.trim()) return chat.name;
  const firstLine = chat.name.split(/\r?\n/).find((line) => line.trim())?.trim() ?? chat.name;
  const chars = Array.from(firstLine.replace(/\s+/g, " "));
  if (chars.length <= 56) return chars.join("");
  const excerpt = chars.slice(0, 56).join("");
  const wordEnd = excerpt.lastIndexOf(" ");
  return `${wordEnd >= 40 ? excerpt.slice(0, wordEnd) : excerpt}\u2026`;
}

/** Preserve a short qualifier when the shared prefix overflows the row. */
export function sidebarChatLabel(chat: Chat, meta?: ChatMeta): { name: string; qualifier?: string } {
  const name = sidebarChatName(chat, meta);
  const split = name.match(/^(.+?[:\uFF1A])\s*([^:\uFF1A]+)$/u);
  if (meta?.name?.trim() || !split || name.length < 24 || Array.from(split[2]).length > 16) {
    return { name };
  }
  return { name: split[1], qualifier: split[2] };
}

export type SidebarChatStatusKind = "draft" | "awaiting-review" | "paused" | "running" | "failed";

export interface SidebarChatStatus {
  kind: SidebarChatStatusKind;
  key: "dx.sidebar.draft" | "dx.sidebar.review" | "dx.sidebar.paused" | "dx.sidebar.running" | "dx.sidebar.failed";
}

export function chatSidebarStatus(chat: Chat): SidebarChatStatus | undefined {
  if (!chat.started) return { kind: "draft", key: "dx.sidebar.draft" };
  if (chat.summary.status === "awaiting-review") return { kind: "awaiting-review", key: "dx.sidebar.review" };
  if (chat.summary.status === "paused") return { kind: "paused", key: "dx.sidebar.paused" };
  if (chat.running) return { kind: "running", key: "dx.sidebar.running" };
  if (chat.summary.outcome === "failed") return { kind: "failed", key: "dx.sidebar.failed" };
  return undefined;
}

export function chatStatusKey(chat: Chat) {
  return chatSidebarStatus(chat)?.key;
}

export function relativeChatTime(at: number | undefined, now: number, locale: Locale): string | null {
  if (!at || !Number.isFinite(at)) return null;
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "";
  const formatter = new Intl.RelativeTimeFormat(locale, { style: "narrow", numeric: "always" });
  if (minutes < 60) return formatter.format(-minutes, "minute");
  if (minutes < 1440) return formatter.format(-Math.floor(minutes / 60), "hour");
  if (minutes < 10080) return formatter.format(-Math.floor(minutes / 1440), "day");
  if (minutes < 43200) return formatter.format(-Math.floor(minutes / 10080), "week");
  if (minutes < 525600) return formatter.format(-Math.floor(minutes / 43200), "month");
  return formatter.format(-Math.floor(minutes / 525600), "year");
}

function searchText(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

export function searchConversations(
  chats: readonly Chat[],
  files: readonly FileMeta[],
  meta: Readonly<Record<string, ChatMeta>>,
  query: string,
) {
  const terms = searchText(query).split(" ").filter(Boolean);
  const results: { chat: Chat; matchedFile?: FileMeta }[] = [];
  if (!terms.length) {
    return { chats: recentChats(chats).slice(0, RECENT_CHATS_LIMIT).map((chat) => ({ chat, matchedFile: undefined })), files: [] };
  }

  const matches = (text: string) => {
    const haystack = searchText(text);
    return terms.every((term) => haystack.includes(term));
  };
  const matchedFiles = files.filter((file) => matches(file.name));
  for (const chat of recentChats(chats)) {
    const own = meta[chat.id];
    const taskIds = new Set([
      chat.summary.id,
      ...(chat.summary.runTaskIds ?? []),
      ...(chat.summary.image?.runs.map((run) => run.taskId) ?? []),
    ]);
    const matchedFile = files.find((file) => {
      const linked =
        file.id === own?.fileId || file.id === own?.workspace?.fileId ||
        own?.assetIds?.includes(file.id) || file.originConversationId === chat.id ||
        (file.artifactTaskId && taskIds.has(file.artifactTaskId));
      return linked && !own?.excludedAssetIds?.includes(file.id) && matches(`${chat.name} ${file.name}`);
    });
    if (matches(chat.name) || matchedFile) results.push({ chat, matchedFile });
  }
  return { chats: results, files: matchedFiles.sort((a, b) => b.updatedAt - a.updatedAt) };
}
