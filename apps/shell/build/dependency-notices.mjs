import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundledModuleNotices } from "../../../scripts/dependency-licenses.mjs";

const require = createRequire(import.meta.url);

export function dependencyNotices() {
  return {
    name: "officedex-shell-dependency-notices",
    apply: "build",
    async generateBundle(_options, bundle) {
      const isDependency = path => /[\\/]node_modules[\\/]/.test(path) && !path.startsWith("\0");
      const modules = new Set([require.resolve("@shimo/sdk-sheet/package.json")]);
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "asset") {
          for (const file of chunk.originalFileNames ?? []) {
            const path = resolve(process.cwd(), file);
            if (isDependency(path)) modules.add(path);
          }
          continue;
        }
        for (const [id, module] of Object.entries(chunk.modules)) {
          if (module.renderedLength && isDependency(id)) modules.add(id);
        }
      }
      const notices = await bundledModuleNotices(modules);
      this.emitFile({ type: "asset", fileName: "BUNDLED_SHELL_LICENSES.json", source: JSON.stringify(notices, null, 2) + "\n" });
    },
  };
}
