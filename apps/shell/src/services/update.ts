import type { UpdatePort, UpdateStatus } from "@officedex/contracts/services";
import type { AppUpdateStatus, DesktopAPI } from "../shared/types";

export function projectUpdateStatus(status: AppUpdateStatus): UpdateStatus {
  return { ...status, available: status.updateAvailable,
    phase: status.downloading ? "downloading" : status.downloadedPath ? "ready" : status.lastError ? "failed" : "idle" };
}

export function createUpdateService(api: DesktopAPI): UpdatePort {
  return {
    version: () => api.getAppVersion(),
    status: async () => projectUpdateStatus(await api.getAppUpdateStatus()),
    async check() {
      const { status, release } = await api.checkAppUpdate();
      return { ...projectUpdateStatus(status), release };
    },
    async download() { await api.downloadAppUpdate(); },
    install: () => api.installAppUpdate(),
    cancel: () => api.cancelAppUpdate(),
    onEvent: listener => api.onAppUpdateEvent(listener),
    subscribe: listener => api.onAppUpdateEvent(event => {
      if (event.type === "status" && event.status) listener({ ...projectUpdateStatus(event.status), release: event.release });
    }),
  };
}
