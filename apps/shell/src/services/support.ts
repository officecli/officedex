import type { SupportPort } from "@officedex/contracts/services";
import type { DesktopAPI } from "../shared/types";

type SupportBackend = Pick<DesktopAPI, "exportLogs" | "getReportCapability" | "peekReportContext" |
  "submitReport" | "getBridgeRuntimeSnapshot" | "listAgentRuns" | "cancelAgentRun" | "retryAgentRun">;

export function createSupportService(api: SupportBackend): SupportPort {
  return {
    async recentRuns(limit) {
      const runs = await api.listAgentRuns(limit);
      return runs.map(({ id, workflow, status, current_step }) => ({ id, workflow, status, current_step }));
    },
    cancelRun: id => api.cancelAgentRun(id),
    async retryRun(id) { await api.retryAgentRun(id); },
    async exportLogs() { return { path: (await api.exportLogs()).path }; },
    capability: () => api.getReportCapability(),
    canReport: async () => (await api.getReportCapability()).enabled,
    context: taskId => api.peekReportContext(taskId),
    async report({ taskId, message, contactEmail }) {
      const receipt = await api.submitReport({ taskId, description: message, contactEmail });
      return { ok: receipt.uploaded, ref: receipt.ticketId, requestId: receipt.requestId,
        reason: receipt.fallbackReason };
    },
    diagnostics: async () => ({ ...await api.getBridgeRuntimeSnapshot() }),
  };
}
