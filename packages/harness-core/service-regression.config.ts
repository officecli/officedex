import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import shell from "../../apps/shell/vite.config";

const root = fileURLToPath(new URL("../../", import.meta.url));
const oldServices = path.join(root, "src", "services");
const shellServices = path.join(root, "apps", "shell", "src", "services");

export default defineConfig({
  root,
  resolve: shell.resolve,
  plugins: [
    {
      name: "ported-service-regressions",
      enforce: "pre",
      load(id) {
        if (id.startsWith(path.join(root, "src") + path.sep) && !id.endsWith(".test.ts")) {
          throw new Error(`A service regression loaded legacy production code: ${id}`);
        }
      },
      async resolveId(specifier, importer) {
        if (!importer?.startsWith(oldServices + path.sep) || !importer.endsWith(".test.ts") ||
            !specifier.startsWith(".")) return;
        const migrated = path.join(shellServices, path.relative(oldServices, path.dirname(importer)), specifier);
        const resolved = await this.resolve(migrated, importer, { skipSelf: true });
        if (!resolved) throw new Error(`Missing migrated service dependency: ${migrated}`);
        return resolved;
      },
    },
    ...(shell.plugins ?? []),
  ],
  test: {
    environment: "jsdom",
    setupFiles: ["packages/ui-shared/test/setup.ts"],
    include: ["src/services/**/*.test.ts"],
    testTimeout: 15000,
  },
});
