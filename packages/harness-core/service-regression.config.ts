import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import shell from "../../apps/shell/vite.config";

const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  root,
  resolve: shell.resolve,
  plugins: [...(shell.plugins ?? [])],
  test: {
    environment: "jsdom",
    setupFiles: ["packages/ui-shared/test/setup.ts"],
    include: ["apps/shell/src/services/**/*.test.ts"],
    testTimeout: 15000,
  },
});
