import type { SystemPort } from "@officedex/contracts/services";
import type { DesktopAPI } from "../shared/types";

export function createSystemService(api: Pick<DesktopAPI, "openExternal" | "sendDesktopNotification">): SystemPort {
  return {
    openExternal: url => api.openExternal(url),
    notify: api.sendDesktopNotification?.bind(api),
  };
}
