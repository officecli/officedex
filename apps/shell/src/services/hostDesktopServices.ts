import type {
  DefaultDocumentApp, DiagnosticRun, SetupPort, SetupState, SupportPort, SystemPort,
} from "@officedex/contracts/services";
import { hostResult, type HostRequest } from "./hostHttp";

export function createHostDesktopServices(request: HostRequest): {
  setup: SetupPort;
  support: SupportPort;
  system: SystemPort;
} {
  const system: SystemPort = {
    async openExternal(value) {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "mailto:") throw new Error("Unsupported external link");
      await request("POST", "/v1/system/open-external", { url: value });
    },
    async notify(input) { await request("POST", "/v1/system/notifications", input); },
  };
  const setup: SetupPort = {
    getSetupState: () => hostResult(request<SetupState | null>("GET", "/v1/setup")),
    async saveSetupState(state) { await request("PUT", "/v1/setup", state); },
    async setSetupWindow(stage) { await request("POST", "/v1/setup/window", { stage }); },
    getDefaultDocumentApps: () => hostResult(request<DefaultDocumentApp[]>("GET", "/v1/setup/default-apps")),
    setDefaultDocumentApps: extensions => hostResult(request<DefaultDocumentApp[]>("PUT", "/v1/setup/default-apps", { extensions })),
    takeNativeOpenFiles: () => hostResult(request<string[]>("POST", "/v1/setup/take-open-files")),
    openBilling: () => system.openExternal("https://platform.officecli.io/app/billing"),
  };
  const capability = () => hostResult(request<Awaited<ReturnType<SupportPort["capability"]>>>("GET", "/v1/support/capability"));
  const support: SupportPort = {
    async recentRuns(limit) {
      const rows = await hostResult(request<DiagnosticRun[]>("GET", `/v1/support/runs?limit=${encodeURIComponent(limit)}`));
      return rows.map(({ id, workflow, status, current_step }) => ({ id, workflow, status, current_step }));
    },
    async cancelRun(id) { await request("POST", "/v1/support/runs/cancel", { id }); },
    async retryRun(id) { await request("POST", "/v1/support/runs/retry", { id }); },
    exportLogs: () => hostResult(request<{ path: string }>("POST", "/v1/support/export-logs")),
    capability,
    canReport: async () => (await capability()).enabled,
    context: taskId => hostResult(request<Awaited<ReturnType<SupportPort["context"]>>>("GET",
      `/v1/support/context?${new URLSearchParams({ taskId })}`)),
    report: input => hostResult(request<Awaited<ReturnType<SupportPort["report"]>>>("POST", "/v1/support/reports", input)),
    diagnostics: () => hostResult(request<Record<string, unknown>>("GET", "/v1/support/diagnostics")),
  };
  return { system, setup, support };
}
