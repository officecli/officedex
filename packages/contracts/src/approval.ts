import type { AgentQuestion } from "./uiPort";

export function approvalNodeKind(question: Pick<AgentQuestion, "kind" | "allowFreeform" | "options">) {
  if (question.allowFreeform) return undefined;
  if (question.kind === "sandbox_escalation") return "sandboxApproval";
  if (question.kind === "mcp_approval") return "mcpApproval";
  if (question.kind === "edit_review") {
    if (question.options.some(option => option.id === "draft-reviewed")) return undefined;
    return question.options.some(option => option.id.startsWith("run-script-once-")) ? "scriptApproval" : "editApproval";
  }
}

export function canDeclineWithText(question: AgentQuestion) {
  return Boolean(approvalNodeKind(question) && question.options.some(option => option.id === "reject"));
}
