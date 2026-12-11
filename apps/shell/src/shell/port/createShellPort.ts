import type { UiPort } from "../../shared/uiPort";
import { createDesktopUiPort } from "../../services/createDesktopUiPort";
import { createDesktopAPI, readBridgeEnvironment } from "../../renderer/bridge/select";
import { createNativeWindowControls, desktopPreload } from "./nativeWindow";
import { createHostHttp } from "../../services/hostHttp";
import { createHostPreferences } from "../../services/preferences";
import { createHostLibrary } from "../../services/hostLibrary";
import { createHostAssets } from "../../services/hostAssets";
import { createHostModels } from "../../services/hostModels";
import { createHostMcp } from "../../services/hostMcp";
import { createSettingsService } from "../../services/settings";
import { createHostDesktopServices } from "../../services/hostDesktopServices";
import { createHostAccount } from "../../services/hostAccount";
import { createHostUpdate } from "../../services/hostUpdate";
import { createHostOfficeCliUpdates } from "../../services/hostOfficeCliUpdates";
import { withHostSessions } from "../../services/hostSessions";

/**
 * Picks the `UiPort` implementation for this page.
 *
 * Wherever a real Go backend is reachable the shell talks to the real services.
 * A plain browser gets the bridge's explicit preview implementation, which is
 * an empty read-only workspace; test fixtures opt into the in-memory fake
 * directly. The shell itself never knows which: `main.tsx` is the only caller,
 * and every component reaches the port through `usePort`.
 *
 * "Reachable" is `hasDesktopBackend`, not `window.go`. The narrower test was
 * true only inside the desktop app, which meant the browser E2E harness — a
 * real bridge over HTTP, the thing `npm run test:e2e` exists to drive — got the
 * fake port instead, and no end-to-end test of this shell could have tested
 * anything real.
 *
 * The bridge factory still lives under `src/renderer/` because that is where it
 * was when the old UI owned it. It is transport, not renderer, and moves out
 * when the old entry point is retired.
 */
export function createShellPort(): UiPort {
  // `createDesktopAPI` selects the browser preview API when no bridge exists.
  // It deliberately exposes no documents, folders, models or generation
  // runtime, so the standalone prototype can never masquerade as user data.
  const port = createDesktopUiPort({
    api: createDesktopAPI(readBridgeEnvironment()),
    // No-ops outside the desktop app, which is what a browser should get:
    // there is no window to close from a tab.
    window: createNativeWindowControls(),
  });
  const host = desktopPreload();
  if (host) {
    const request = createHostHttp(() => host.connection());
    const library = createHostLibrary(request, file => host.droppedPath(file));
    const preferences = createHostPreferences(request);
    const desktop = createHostDesktopServices(request, host.notify);
    const assets = createHostAssets(request, host);
    return {
      ...port, ...library, ...desktop, ...assets, preferences,
      agent: withHostSessions(request, port.agent),
      files: { ...library.files, listDrafts: host.listDrafts ?? library.files.listDrafts,
        restoreDraftCopy: host.restoreDraft ? async id => (await library.files.openDropped(await host.restoreDraft!(id))).id
          : library.files.restoreDraftCopy },
      setup: { ...desktop.setup, takeNativeOpenFiles: host.takeOpenFiles ?? desktop.setup.takeNativeOpenFiles },
      account: createHostAccount(request, desktop.system),
      update: createHostUpdate(request, () => host.prepareUpdate()),
      officeCliUpdates: createHostOfficeCliUpdates(request),
      models: createHostModels(request, preferences),
      mcp: createHostMcp(request),
      settings: createSettingsService({ getSettings: preferences.read }),
    };
  }
  return port;
}
