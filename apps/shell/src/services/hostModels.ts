import type { Model, ModelPort } from "@officedex/contracts/uiPort";
import type { PreferencesPort, ProviderTestResult } from "@officedex/contracts/services";
import { broadcastSettingsChanged } from "../renderer/useSettings";
import { hostResult, type HostRequest } from "./hostHttp";

export function createHostModels(request: HostRequest, preferences: PreferencesPort): ModelPort {
  async function changed() {
    broadcastSettingsChanged(await preferences.read());
  }
  return {
    providers: {
      catalog: () => hostResult(request<Model[]>("GET", "/v1/models/catalog")),
      async save(input) {
        await request("PUT", "/v1/models/provider", input);
        await changed();
      },
      async remove(id) {
        await request("DELETE", "/v1/models/provider", { id });
        await changed();
      },
      discover: (input, signal) => hostResult(request<string[]>("POST", "/v1/models/discover", input, { signal })),
      check: (id, force) => hostResult(request<{ ok: boolean; checkedAt: number; status?: number; reason?: string }>(
        "POST", "/v1/models/check", { id, force })),
      async selectSession(sessionId, modelId) {
        await request("PUT", `/v1/sessions/${encodeURIComponent(sessionId)}/model`, { modelId });
      },
    },
    list: () => hostResult(request<Model[]>("GET", "/v1/models")),
    probe: target => hostResult(request<ProviderTestResult>("POST", "/v1/models/test", { target })),
    async select(id) {
      await request("PUT", "/v1/models/selection", { id });
      await changed();
    },
    async addCustom(input) {
      const model = await hostResult(request<Model>("PUT", "/v1/models", input));
      await changed();
      return model;
    },
    async updateCustom(id, input) {
      const model = await hostResult(request<Model>("PUT", "/v1/models", { ...input, id }));
      await changed();
      return model;
    },
    async removeCustom(id) {
      if (!id || id === "." || id === "..") throw new Error("Invalid model ID");
      await request("DELETE", `/v1/models/${encodeURIComponent(id)}`);
      await changed();
    },
  };
}
