import type { SessionEvent, SessionOutcome } from "../../contracts/src/session-events";
import type { AgentOutlinePage, AgentQuestion } from "../../contracts/src/uiPort";

export function outlineAnswer(pages?: readonly Pick<AgentOutlinePage, "slide" | "title">[]) {
  if (!pages?.length) return "";
  const ids = new Set<number>();
  for (const page of pages) {
    if (!Number.isSafeInteger(page.slide) || page.slide < 1 || ids.has(page.slide) || !page.title.trim()) {
      throw new Error("Expected distinct slide numbers and non-empty outline titles");
    }
    ids.add(page.slide);
  }
  return JSON.stringify({ sections: pages.map(({ slide, title }, index) => ({
    id: String(slide), slide: index + 1, title,
  })) });
}

export function approvedPages(answer: string): AgentOutlinePage[] | undefined {
  if (!answer) return;
  let body;
  try { body = JSON.parse(answer); } catch { return; }
  if (!body || !Array.isArray(body.sections) || !body.sections.length) return;
  const pages: AgentOutlinePage[] = [];
  for (const section of body.sections) {
    if (!section || typeof section.title !== "string" || !section.title.trim()) return;
    pages.push({ slide: pages.length + 1, title: section.title, state: "queued" });
  }
  return pages;
}

export function outlineForRetry(events: readonly SessionEvent[], sessionId: string, prompt: string) {
  const messages = new Map<string, string>();
  const turns = new Map<string, string>();
  const gates = new Map<string, string>();
  let pages;
  for (const e of events) {
    if (e.sessionId !== sessionId) continue;
    switch (e.type) {
      case "user.message":
        if (!messages.has(e.payload.messageId)) messages.set(e.payload.messageId, e.payload.text);
        break;
      case "turn.start": turns.set(e.payload.turnId, e.payload.messageId); break;
      case "gate.requested":
        if (e.payload.kind === "pptx_outline_gate") gates.set(e.payload.turnId, e.payload.gateId);
        else gates.delete(e.payload.turnId);
        break;
      case "gate.resolved":
        if (gates.get(e.payload.turnId) === e.payload.gateId) {
          if (messages.get(turns.get(e.payload.turnId) ?? "") === prompt) pages = approvedPages(e.payload.answer) ?? pages;
          gates.delete(e.payload.turnId);
        }
        break;
      case "turn.end": gates.delete(e.payload.turnId); break;
    }
  }
  return pages;
}

export function settleOutline(pages: readonly AgentOutlinePage[], outcome: SessionOutcome): AgentOutlinePage[] {
  return pages.map(page => {
    if (outcome === "completed") return { ...page, state: "ready" };
    if (page.state === "ready" || page.state === "failed" || page.state === "canceled") return { ...page };
    const wasDrawing = page.state === "generating" || page.state === "repairing";
    return { ...page, state: outcome === "failed" && wasDrawing ? "failed" : "canceled" };
  });
}

export function outlineReviewQuestion(planId: string, labels: { text: string; approve: string }): AgentQuestion {
  return { id: planId, kind: "pptx_outline_gate", text: labels.text, allowFreeform: false,
    options: [{ id: "approve", label: labels.approve, recommended: true }] };
}

export function hasDrawingContent(operations: readonly { op: string }[]) {
  return operations.some(({ op }) => op === "shape.add" || op === "diagram.add" || op === "slide.svg");
}
