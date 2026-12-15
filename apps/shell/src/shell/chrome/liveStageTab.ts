import type { DocStreamBlock, SheetRegionV2 } from "@officedex/contracts/stream-protocol";
import type { AgentTask } from "../../shared/uiPort";

export const STAGE_TAB_ID = "__live-stage__";

export type LiveStageTabExt = "pptx" | "docx" | "xlsx" | "image" | null;

export interface LiveStageTab {
  title: string;
  ext: LiveStageTabExt;
}

const KNOWN_EXTENSION = /\.(?:docx|xlsx|pptx|png|jpe?g|webp|gif)$/i;

const clean = (value?: string | null): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const stripKnownExtension = (name?: string | null): string | null => {
  const trimmed = clean(name);
  return trimmed ? clean(trimmed.replace(KNOWN_EXTENSION, "")) ?? trimmed : null;
};

export function resolveLiveStageTab(input: {
  task: Pick<AgentTask, "documentType" | "title" | "outline" | "artifact" | "wordStage" | "wordDraft"> | null;
  chatName?: string | null;
  pendingChatName?: string | null;
  hasPresentationStage?: boolean;
  workbookRegions?: ReadonlyArray<{ region: SheetRegionV2 }>;
  documentBlocks?: ReadonlyArray<{ op: DocStreamBlock }>;
  t: (key: string) => string;
}): LiveStageTab {
  const { task, chatName, pendingChatName, hasPresentationStage, workbookRegions, documentBlocks, t } = input;

  const ext: LiveStageTabExt =
    task?.documentType === "pptx" || hasPresentationStage
      ? "pptx"
      : task?.documentType === "xlsx" || (workbookRegions && workbookRegions.length > 0)
        ? "xlsx"
        : task?.documentType === "docx" || (documentBlocks && documentBlocks.length > 0) || task?.wordStage || task?.wordDraft
          ? "docx"
          : task?.documentType === "img"
            ? "image"
            : null;

  let streamTitle: string | null = null;
  if (ext === "pptx") {
    const coverSlide = task?.outline?.find((page) => page.slide === 1) ?? task?.outline?.[0];
    streamTitle = clean(coverSlide?.title);
  } else if (ext === "xlsx") {
    for (const entry of workbookRegions ?? []) {
      if (entry.region.kind === "reset") streamTitle = null;
      else if (entry.region.kind === "workbook_meta") streamTitle = clean(entry.region.title);
    }
  } else if (ext === "docx") {
    for (const entry of documentBlocks ?? []) {
      if (entry.op.kind === "reset") streamTitle = null;
      else if (entry.op.kind === "meta") streamTitle = clean(entry.op.title);
    }
    streamTitle ??= clean(task?.wordDraft?.title);
  }

  const untitled = t("dx.chat.untitled");
  const normalizedChatName = clean(chatName);
  const fallback =
    ext === "pptx"
      ? t("shell.liveStage.frame.presentation")
      : ext === "xlsx"
        ? t("shell.liveStage.frame.workbook")
        : ext === "docx"
          ? t("shell.liveStage.frame.document")
          : ext === "image"
            ? t("shell.imageWs.title")
            : t("home.liveStageTitle");

  const title =
    stripKnownExtension(task?.artifact?.name) ??
    streamTitle ??
    (normalizedChatName && normalizedChatName !== untitled ? normalizedChatName : null) ??
    clean(pendingChatName) ??
    clean(task?.title) ??
    fallback;

  return { title, ext };
}
