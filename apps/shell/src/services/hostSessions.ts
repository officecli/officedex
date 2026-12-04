import type { AgentPort, AgentTask, AgentTaskSummary } from "../shared/uiPort";
import { hostResult, type HostRequest } from "./hostHttp";

export function createHostSessionReader(request: HostRequest): Pick<AgentPort, "list" | "current" | "openConversation"> {
  function list(query: URLSearchParams) {
    const suffix = query.size ? `?${query}` : "";
    return hostResult(request<AgentTaskSummary[]>("GET", `/v1/sessions${suffix}`));
  }
  async function openConversation(folderId: string, sessionId: string) {
    if (!sessionId || sessionId === "." || sessionId === "..") throw new Error("Invalid session ID");
    const task = await hostResult(request<AgentTask | null>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/projection`));
    if (task && (task.folderId !== folderId || (task.conversationId ?? task.id) !== sessionId)) {
      throw new Error("Host returned a task from another conversation");
    }
    return task;
  }
  return {
    openConversation,
    list(options) {
      const query = new URLSearchParams();
      if (options?.limit !== undefined) query.set("limit", String(options.limit));
      if (options?.individualRuns) query.set("individualRuns", "true");
      return list(query);
    },
    async current(folderId) {
      const [latest] = await list(new URLSearchParams({ folderId, limit: "1" }));
      return latest ? openConversation(folderId, latest.conversationId ?? latest.id) : null;
    },
  };
}
