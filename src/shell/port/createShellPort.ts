import type { UiPort } from "../../shared/uiPort";
import { createDesktopUiPort } from "../../services/createDesktopUiPort";
import { createDesktopAPI, readBridgeEnvironment } from "../../renderer/bridge/select";
import { createNativeWindowControls } from "../../../apps/shell/src/shell/port/nativeWindow";

/**
 * Picks the `UiPort` implementation for this page.
 *
 * The browser baseline uses the preview or a configured compatibility test
 * bridge. The packaged desktop composes its Host services in apps/shell.
 */
export function createShellPort(): UiPort {
  // `createDesktopAPI` selects the browser preview API when no bridge exists.
  // It deliberately exposes no documents, folders, models or generation
  // runtime, so the standalone prototype can never masquerade as user data.
  return createDesktopUiPort({
    api: createDesktopAPI(readBridgeEnvironment()),
    // No-ops outside the desktop app, which is what a browser should get:
    // there is no window to close from a tab.
    window: createNativeWindowControls(),
  });
}
