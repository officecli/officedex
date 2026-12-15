import { describe, expect, it } from "vitest";
import { resolveLiveStageTab } from "./liveStageTab";

const labels: Record<string, string> = {
  "dx.chat.untitled": "Untitled",
  "shell.liveStage.frame.presentation": "Live presentation",
  "shell.liveStage.frame.workbook": "Live workbook",
  "shell.liveStage.frame.document": "Live document",
  "shell.imageWs.title": "Generated image",
  "home.liveStageTitle": "In production",
};

const t = (key: string) => labels[key] ?? key;

describe("resolveLiveStageTab", () => {
  it("uses the cover slide title for a generating presentation and preserves version dots", () => {
    const tab = resolveLiveStageTab({
      task: {
        documentType: "pptx",
        title: "Dota2最新更新八页PPT",
        outline: [
          { slide: 1, title: "Dota 2 7.42a 游戏性补丁全面解析", state: "ready" },
          { slide: 2, title: "核心机制改动", state: "generating" },
        ],
      },
      chatName: "Dota2最新更新八页PPT",
      t,
    });

    expect(tab).toEqual({
      title: "Dota 2 7.42a 游戏性补丁全面解析",
      ext: "pptx",
    });
  });

  it("falls back to the chat name before a presentation outline arrives", () => {
    const tab = resolveLiveStageTab({
      task: {
        documentType: "pptx",
        title: "创建一个 8 页的关于 Dota2 最新更新的 PPT",
      },
      chatName: "Dota2最新更新八页PPT",
      t,
    });

    expect(tab).toEqual({
      title: "Dota2最新更新八页PPT",
      ext: "pptx",
    });
  });

  it("prefers the artifact name without its extension during final handoff", () => {
    const tab = resolveLiveStageTab({
      task: {
        documentType: "pptx",
        title: "Dota2最新更新八页PPT",
        outline: [{ slide: 1, title: "Dota 2 7.42a 游戏性补丁全面解析", state: "ready" }],
        artifact: { path: "/tmp/Dota 2 7.42a 更新解读.pptx", name: "Dota 2 7.42a 更新解读.pptx" },
      },
      chatName: "Dota2最新更新八页PPT",
      t,
    });

    expect(tab).toEqual({
      title: "Dota 2 7.42a 更新解读",
      ext: "pptx",
    });
  });

  it("resolves workbook and document titles from their latest post-reset stream metadata", () => {
    const workbookTab = resolveLiveStageTab({
      task: { documentType: "xlsx", title: "销售业绩示例表格demo" },
      workbookRegions: [
        { region: { kind: "workbook_meta", title: "Old Title", sheetNames: ["Sheet1"] } },
        { region: { kind: "reset", reason: "rewrite" } },
        { region: { kind: "workbook_meta", title: "可编辑业务分析工作簿", sheetNames: ["概览"] } },
      ],
      t,
    });
    expect(workbookTab).toEqual({ title: "可编辑业务分析工作簿", ext: "xlsx" });

    const docTab = resolveLiveStageTab({
      task: { documentType: "docx", title: "俄乌战争最新进展" },
      documentBlocks: [
        { op: { kind: "meta", title: "俄乌战争最新进展纪要" } },
      ],
      t,
    });
    expect(docTab).toEqual({ title: "俄乌战争最新进展纪要", ext: "docx" });
  });

  it("skips the generic Untitled chat name in favor of the task title or localized fallback", () => {
    expect(
      resolveLiveStageTab({
        task: { documentType: "pptx", title: "Q3 Board Deck" },
        chatName: "Untitled",
        t,
      }),
    ).toEqual({ title: "Q3 Board Deck", ext: "pptx" });

    expect(
      resolveLiveStageTab({
        task: { documentType: "pptx", title: "" },
        chatName: "Untitled",
        t,
      }),
    ).toEqual({ title: "Live presentation", ext: "pptx" });
  });
});
