// Transport selection for the renderer. The choice used to be inline next to
// 1300 lines of transports; here it is a function of an explicit environment.

import type { DesktopAPI } from "../../shared/types";
import { createBrowserPreviewAPI } from "./browserPreview";
import { createRealE2EAPI } from "./realE2E";

/** What the factory reads to pick a transport; read from the page in production, given in tests. */
export interface BridgeEnvironment {
  dev: boolean;
  mode: string;
  realE2EEndpoint: string;
  injected?: DesktopAPI;
}

export interface BridgeFactories {
  realE2E: (endpoint: string) => DesktopAPI;
  browserPreview: () => DesktopAPI;
}

const defaultFactories: BridgeFactories = { realE2E: createRealE2EAPI, browserPreview: createBrowserPreviewAPI };

export function readBridgeEnvironment(): BridgeEnvironment {
  const endpoint = import.meta.env.VITE_OFFICEDEX_REAL_E2E_ENDPOINT;
  return {
    dev: Boolean(import.meta.env.DEV),
    mode: import.meta.env.MODE,
    realE2EEndpoint: typeof endpoint === "string" ? endpoint.trim() : "",
    injected: typeof window !== "undefined"
      ? ((window as unknown as Record<string, unknown>)["officecli"] as DesktopAPI | undefined)
      : undefined,
  };
}

/** The compatibility transport is available in managed development browser tests. */
export function hasDesktopBackend(env: BridgeEnvironment = readBridgeEnvironment()): boolean {
  return env.dev && Boolean(env.realE2EEndpoint);
}

export function createDesktopAPI(env: BridgeEnvironment, factories: BridgeFactories = defaultFactories): DesktopAPI {
  if (env.dev && env.realE2EEndpoint) {
    // Keep browser RPC/SSE on the Vite origin. Besides avoiding CORS, this
    // isolates new tabs from stale direct bridge connections left by older
    // dev pages and lets Vite proxy the managed bridge endpoint consistently.
    return factories.realE2E("/__officedex_bridge");
  }
  // Injection is restricted to unit tests.
  if (env.injected && env.mode === "test") {
    return env.injected;
  }
  return factories.browserPreview();
}
