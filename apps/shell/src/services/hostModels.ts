import type { Model, ModelPort } from "@officedex/contracts/uiPort";
import type { PreferencesPort, ProviderTestResult } from "@officedex/contracts/services";
import { broadcastSettingsChanged } from "../renderer/useSettings";
import { hostResult, type HostRequest } from "./hostHttp";

export function createHostModels(request: HostRequest, preferences: PreferencesPort): ModelPort {
  async function changed() {
    broadcastSettingsChanged(await preferences.read());
  }
  return {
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
