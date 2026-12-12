import type { SetupPort } from "@officedex/contracts/services";
import type { DesktopAPI } from "../shared/types";

export function createSetupService(api: DesktopAPI): SetupPort {
  return {
    getSetupState: () => api.getSetupState(),
    saveSetupState: state => api.saveSetupState(state),
    setSetupWindow: stage => api.setSetupWindow(stage),
    getDefaultDocumentApps: () => api.getDefaultDocumentApps(),
    setDefaultDocumentApps: extensions => api.setDefaultDocumentApps(extensions),
    takeNativeOpenFiles: () => api.takeNativeOpenFiles(),
    openBilling: () => api.openExternal("https://platform.officecli.io/app/billing"),
  };
}
