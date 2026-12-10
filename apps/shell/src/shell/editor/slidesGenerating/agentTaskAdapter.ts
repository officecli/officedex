import type { AgentTask } from "../../../shared/uiPort";
import type { BridgeEvent, DesktopTask } from "../../../shared/types";
import type { GeneratingStageKind } from "./slidesGeneratingPreview";

function inferStepCode(task: AgentTask): string {
  const activeStep = [...task.steps].reverse().find(step => step.state === "active") ?? task.steps.at(-1);
  const text = `${activeStep?.label ?? ""} ${task.phase ?? ""}`.toLowerCase();
  if (/export|write\s+local|finaliz|publish|compil|assembl/.test(text)) return "finalize";
  if (/design\s+brief|svg|draw|slide|chart|formula|table|format/.test(text)) return "render";
  if (/research|search|web/.test(text)) return "plan.research";
  if (/outline|structure|plan|brief|blueprint/.test(text)) return "plan.outline";
  if (/content|llm|generat|expand|writ|draft|fill|sheet|row/.test(text)) return "generate_llm";
  if (task.outline && task.outline.length > 0) return "generate_llm";
  return "plan.outline";
}

function mapAgentStatus(task: AgentTask): DesktopTask["status"] | null {
  if (task.status === "working") return "running";
  if (task.status === "awaiting-review") {
    return task.question?.kind === "pptx_outline_gate" ? "plan_review" : "question";
  }
  return null;
}

export function generatingStageKindForDocumentType(
  documentType: AgentTask["documentType"] | DesktopTask["documentType"] | undefined,
): GeneratingStageKind | null {
  if (documentType === "pptx") return "slides";
  if (documentType === "docx") return "doc";
  if (documentType === "xlsx") return "sheet";
  return null;
}

/**
 * Adapts a live v2 PPTX / DOCX / XLSX `AgentTask` into the `DesktopTask`
 * snapshot consumed by `<GeneratingStage />` so the animated pre-stream stage
 * (OdMark mascot, attention outline, type-specific skeleton, and phase pill)
 * renders immediately before the first live content frame arrives.
 */
export function agentTaskToGeneratingTask(task: AgentTask | null | undefined): DesktopTask | null {
  if (!task || !generatingStageKindForDocumentType(task.documentType) || task.artifact || task.finishedAt !== undefined) {
    return null;
  }
  const status = mapAgentStatus(task);
  if (!status) return null;

  const createdAt = new Date(task.startedAt ?? Date.now()).toISOString();
  const step = inferStepCode(task);
  const events: BridgeEvent[] = [
    {
      ts: createdAt,
      type: "task.progress",
      payload: { step, phase: step, message: task.phase || task.title },
    },
  ];
  const outlineSlides = (task.outline ?? []).map(page => ({
    slide: page.slide,
    headline: page.title,
  }));

  return {
    id: task.id,
    conversationId: task.conversationId ?? task.id,
    documentType: task.documentType,
    topic: task.title,
    status,
    createdAt,
    events,
    ...(outlineSlides.length > 0 ? { vibeOutline: { slides: outlineSlides } } : {}),
  };
}

/** Backwards-compatible PPTX-only alias. */
export function agentTaskToSlidesGeneratingTask(task: AgentTask | null | undefined): DesktopTask | null {
  if (task?.documentType !== "pptx") return null;
  return agentTaskToGeneratingTask(task);
}
