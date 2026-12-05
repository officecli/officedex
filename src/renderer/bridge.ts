// The browser baseline's handle on its services. This instantiates the API
// chosen by the shared browser transport selector at import time,
// which is what every `vi.mock("./bridge")` in the tests replaces.

import type { DesktopAPI } from "../shared/types";
import { createDesktopAPI, readBridgeEnvironment } from "./bridge/select";

export { createRealE2EAPI } from "./bridge/realE2E";
export { normaliseRecentFiles } from "./bridge/codec";

export const officecli: DesktopAPI = createDesktopAPI(readBridgeEnvironment());
