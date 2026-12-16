import type { AgentQuestion } from "./uiPort";

export const approveSessionOption = "approve-session";
export type SessionGrantScope = "routine_edits" | "local_scripts" | "mcp";

export interface SessionApprovalGrant {
  key: string;
  scope: SessionGrantScope;
  label: string;
  serverId?: string;
  serverName?: string;
  serverRevision?: string;
  toolName?: string;
  binding?: string;
  grantedAt: number;
}

export interface SessionGrantMetadata {
  scope?: SessionGrantScope;
  grantKey?: string;
  grantBinding?: string;
  serverId?: string;
  serverName?: string;
  serverRevision?: string;
}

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
