import { describe, expect, it } from "vitest";
import type { FileMeta } from "../../shared/uiPort";
import type { Chat } from "../state/ShellContext";
import {
  chatSidebarStatus,
  chatStatusKey,
  recentChats,
  relativeChatTime,
  searchConversations,
  sidebarChatLabel,
  sidebarChatName,
} from "./conversationNav";

function chat(id: string, name: string, updatedAt?: number): Chat {
  return {
    id,
    folderId: "project",
    name,
    started: true,
    draft: false,
    pinned: false,
    archived: false,
    deleted: false,
    running: false,
    summary: { id, title: name, folderId: "project", status: "done", phase: "", updatedAt },
  };
}

describe("conversation navigation", () => {
  it("sorts across projects by activity, independent of pins and missing timestamps", () => {
    const older = { ...chat("older", "Older", 10), pinned: true };
    const newer = { ...chat("newer", "Newer", 20), folderId: "another-project" };
    const legacy = chat("legacy", "Legacy");
    expect(recentChats([older, legacy, newer])).toEqual([newer, older, legacy]);
  });

  it("searches names, associated files and artifacts from follow-up turns", () => {
    const first = chat("first", "Dota 2 overview", 10);
    const second = chat("second", "Dota 2 heroes", 20);
    const third = chat("third", "Dota 2 items", 30);
    third.summary.runTaskIds = ["follow-up"];
    const file: FileMeta = {
      id: "impact",
      name: "Impact report.docx",
      type: "doc",
      folderId: "project",
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: null,
      dirty: false,
      pinned: false,
      artifactTaskId: "follow-up",
    };
    const chats = [first, second, third];
    const files = [file];
    const meta = {
      first: { assetIds: [file.id] },
      second: { assetIds: [file.id], excludedAssetIds: [file.id] },
    };
    expect(searchConversations(chats, files, meta, "  DOTA ２  ").chats.map(({ chat }) => chat.id))
      .toEqual(["third", "second", "first"]);
    expect(searchConversations(chats, files, meta, "impact REPORT")).toEqual({
      chats: [{ chat: third, matchedFile: file }, { chat: first, matchedFile: file }],
      files: [file],
    });
    expect(searchConversations(chats, files, meta, "items impact").chats).toEqual([{ chat: third, matchedFile: file }]);
    expect(searchConversations(chats, files, meta, "unrelated")).toEqual({ chats: [], files: [] });
  });

  it("shortens generated names and preserves full manual titles", () => {
    const automated = chat("auto", "Dota 2 patch analysis: tournament");
    expect(sidebarChatLabel(automated)).toEqual({ name: "Dota 2 patch analysis:", qualifier: "tournament" });
    expect(sidebarChatLabel(automated, { name: automated.name })).toEqual({ name: automated.name });
    const long = chat("long", `${"Title ".repeat(18)}\nDetails`);
    expect(sidebarChatName(long).length).toBeLessThan(long.name.length);
    expect(sidebarChatName(long, { name: long.name })).toBe(long.name);
  });

  it("uses pending states and renders relative time in both locales", () => {
    const updatedAt = 60_000;
    expect(chatStatusKey({ ...chat("x", "X"), started: false })).toBe("dx.sidebar.draft");
    expect(chatSidebarStatus({ ...chat("x", "X"), started: false, running: true })).toEqual({
      kind: "draft",
      key: "dx.sidebar.draft",
    });

    const review = chat("review", "Review", updatedAt);
    review.summary.status = "awaiting-review";
    review.running = true;
    expect(chatStatusKey(review)).toBe("dx.sidebar.review");
    expect(chatSidebarStatus(review)).toEqual({ kind: "awaiting-review", key: "dx.sidebar.review" });

    const paused = chat("paused", "Paused", updatedAt);
    paused.summary.status = "paused";
    expect(chatSidebarStatus(paused)).toEqual({ kind: "paused", key: "dx.sidebar.paused" });

    const running = { ...chat("running", "Running", updatedAt), running: true };
    running.summary.status = "working";
    running.summary.outcome = "failed";
    expect(chatSidebarStatus(running)).toEqual({ kind: "running", key: "dx.sidebar.running" });

    const failed = chat("failed", "Failed", updatedAt);
    failed.summary.outcome = "failed";
    expect(chatSidebarStatus(failed)).toEqual({ kind: "failed", key: "dx.sidebar.failed" });

    expect(chatSidebarStatus(chat("done", "Done", updatedAt))).toBeUndefined();
    expect(relativeChatTime(updatedAt, 180_000, "en")).toBe("2m ago");
    expect(relativeChatTime(updatedAt, 180_000, "zh")).toBe("2分钟前");
    expect(relativeChatTime(undefined, 180_000, "en")).toBeNull();
  });
});
