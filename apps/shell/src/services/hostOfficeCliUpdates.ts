import { hostResult, type HostRequest } from "./hostHttp";

export type OfficeCliUpdateStatus = { supported: false } | {
  supported: true;
  phase: "idle" | "checking" | "available" | "current" | "applying" | "updated" | "cancelled" | "failed";
  version?: string;
  commit?: string;
  source?: "bundled" | "managed";
  latestVersion?: string;
};

export function createHostOfficeCliUpdates(request: HostRequest) {
  const root = "/v1/runtime/officecli";
  return {
    status: () => hostResult(request<OfficeCliUpdateStatus>("GET", `${root}/status`)),
    check: () => hostResult(request<OfficeCliUpdateStatus>("POST", `${root}/check`)),
    apply: (version: string) => hostResult(request<OfficeCliUpdateStatus>("POST", `${root}/apply`, { version })),
    cancel: () => hostResult(request<OfficeCliUpdateStatus>("POST", `${root}/cancel`)),
  };
}

export type OfficeCliUpdatePort = ReturnType<typeof createHostOfficeCliUpdates>;
