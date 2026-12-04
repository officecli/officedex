import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import audit from "../v2-audit.config";

export default defineConfig({
  ...audit,
  testDir: ".",
  projects: [{ name: "baseline", testMatch: "**/shell-baseline.audit.ts" }],
  outputDir: "../../test-results/v2-layout-baseline",
  webServer: [
    ...[audit.webServer!].flat(),
    {
      command: "pnpm exec vite --config e2e/v2-audit/baseline-vite.config.ts --host 127.0.0.1 --port 43111 --strictPort",
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      url: "http://127.0.0.1:43111/",
      reuseExistingServer: false,
    },
  ],
});
