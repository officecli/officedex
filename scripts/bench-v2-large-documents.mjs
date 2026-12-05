import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, list: { type: "boolean" }, help: { type: "boolean" } } });
if (values.help) {
  console.log(`Usage: node scripts/bench-v2-large-documents.mjs [--out <new-directory>] [--list]

Build the Shell before the benchmark with npm run build:shell.
Set OFFICEDEX_ELECTRON_BINARY (44.12.0), OFFICEDEX_KIT_BINARY and OFFICEDEX_EDITOR_DIST
to absolute local artifact paths. Optional OfficeCLI settings are inherited by the desktop test harness.
Run in a dedicated measurement window. The test launches one desktop at a time and profiles
only document open through save. Each test creates and cleans its own temporary profile.
Playwright JSON with the per-document measurements is retained in the output directory.`);
} else {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const require = createRequire(import.meta.url);
  const args = [require.resolve("@playwright/test/cli"), "test", "--config", "e2e/perf/large-documents.config.ts", "--forbid-only"];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (values.list) args.push("--list");
  else {
    for (const [key, directory] of [
      ["OFFICEDEX_ELECTRON_BINARY", false], ["OFFICEDEX_KIT_BINARY", false], ["OFFICEDEX_EDITOR_DIST", true],
    ]) {
      const file = env[key] ?? "";
      const stat = isAbsolute(file) && statSync(file, { throwIfNoEntry: false });
      if (!(directory ? stat?.isDirectory() : stat?.isFile())) throw new Error(`Set ${key} to a local artifact path.`);
      accessSync(file, directory ? constants.R_OK : constants.X_OK);
    }
    accessSync(join(root, "apps/shell/dist/index.html"), constants.R_OK);
    const out = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), "officedex-p308-large-documents-"));
    if (values.out) mkdirSync(out, { mode: 0o700 });
    env.OFFICEDEX_E2E_JSON_REPORT = join(out, "large-documents.json");
    env.OFFICEDEX_E2E_PLAYWRIGHT_OUTPUT = join(out, "artifacts");
    console.log(`Playwright report will be written to ${env.OFFICEDEX_E2E_JSON_REPORT}`);
  }
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
