import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import base from "../playwright.config";

const port = Number(process.env.OFFICEDEX_AUDIT_FIXTURE_PORT ?? 43109);
const url = `http://127.0.0.1:${port}`;

export default defineConfig({
  ...base,
  testDir: ".",
  outputDir: process.env.OFFICEDEX_E2E_PLAYWRIGHT_OUTPUT ?? "../test-results/v2-audit",
  projects: [
    {
      name: "workspace",
      testMatch: ["**/v2-audit/ui-audit-*.spec.ts", "**/ui-audit.spec.ts"],
      testIgnore: ["**/v2-audit/ui-audit-s4.spec.ts"],
    },
    {
      name: "desktop",
      testMatch: ["**/v2-audit/ui-audit-s4.spec.ts", "**/v2-iframe-overlay-isolation.spec.ts"],
    },
    {
      name: "update",
      testMatch: /[\\/]e2e[\\/]ui-audit-s8\.spec\.ts$/,
      grep: /mandatory update page/,
    },
  ],
  use: { ...base.use, baseURL: url },
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../apps/shell/", import.meta.url)),
    url,
    reuseExistingServer: false,
  },
});
