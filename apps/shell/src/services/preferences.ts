import type { PreferencesPort } from "@officedex/contracts/services";
import type { DesktopAPI, UserSettings } from "../shared/types";
import type { AppPreferences } from "@officedex/contracts/types";
import type { createHostHttp } from "./hostHttp";

export function visiblePreferences(settings: UserSettings) {
  const { version, updateChannel, defaults, workspaceDir, outputDir, llmProvider, onboardingCompletedAt,
    proxy, imageWatermark, waiting2048Enabled, usageAnalyticsEnabled } = settings;
  return { version, updateChannel, defaults, workspaceDir, outputDir, llmProvider, onboardingCompletedAt,
    proxy, imageWatermark, waiting2048Enabled, usageAnalyticsEnabled };
}

export function createPreferencesService(api: Pick<DesktopAPI, "getSettings" | "getDefaultWorkspaceDir" | "updateSettings">): PreferencesPort {
  return {
    read: async () => visiblePreferences(await api.getSettings()),
    defaultWorkspaceDir: () => api.getDefaultWorkspaceDir(),
    write: async patch => visiblePreferences(await api.updateSettings(patch)),
  };
}

export function createHostPreferences(request: ReturnType<typeof createHostHttp>): PreferencesPort {
  type SettingsResult = AppPreferences & { defaultWorkspaceDir: string };
  let reading: Promise<SettingsResult> | undefined;
  const fetchSnapshot = async () => {
    const snapshot = await request<SettingsResult>("GET", "/v1/settings");
    if (!snapshot) throw new Error("Local Host returned no settings");
    return snapshot;
  };
  const read = () => reading ??= fetchSnapshot().finally(() => { reading = undefined; });
  return {
    read: async () => visiblePreferences(await read()),
    defaultWorkspaceDir: async () => (await read()).defaultWorkspaceDir,
    async write(patch) {
      const saved = await request<SettingsResult>("PATCH", "/v1/settings", patch);
      return visiblePreferences(saved ?? await fetchSnapshot());
    },
  };
}
