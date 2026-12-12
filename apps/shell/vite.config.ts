import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { sheetAssets } from "./build/sheet-assets.mjs";
import { dependencyNotices } from "./build/dependency-notices.mjs";

const aliases: Record<string, string> = {};
for (const name of ["contracts", "ui-shared"]) {
  const directory = new URL(`../../packages/${name}/`, import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", directory), "utf8"));
  for (const [subpath, file] of Object.entries<string>(manifest.exports).sort(([a], [b]) => b.length - a.length)) {
    aliases[manifest.name + subpath.slice(1)] = fileURLToPath(new URL(file, directory));
  }
}
export default defineConfig({
  base: "./",
  define: { __OFFICEDEX_LIVE_STAGE_TRACE__: JSON.stringify(process.env.OFFICEDEX_LIVE_STAGE_TRACE === "1") },
  plugins: [react(), sheetAssets(), dependencyNotices()],
  resolve: { alias: aliases, dedupe: ["react", "react-dom"] },
  test: { environment: "jsdom", setupFiles: ["../../packages/ui-shared/test/setup.ts"],
    include: ["src/{shell,canvas,renderer}/**/*.test.{ts,tsx}"], testTimeout: 15000, hookTimeout: 15000 },
});
