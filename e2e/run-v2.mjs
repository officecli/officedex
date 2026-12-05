import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const args = process.argv.slice(2).filter(arg => arg !== "--");
const legacy = args[0] === "--legacy-gate";
const legacyFiles = [
  "gates", "slides-generating", "fix-w1a", "fix-w1b", "fix-w1c", "fix-w1d",
  "fix-w2e", "fix-w2f", "fix-w2g", "fix-w3h", "fix-w3i", "fix-w3j", "fix-w5",
  "shell-canvas-real", "shell-core-matrix-real", "shell-generation-real",
  "shell-outline-gate-real", "shell-pptx-generation-real", "deck-edit-routing-real",
  "editor-write-permission-real", "large-image-pptx-real", "pptx-template-real",
  "qa24-render-real", "qa26-rename-real", "qa27-proposal-real",
].map(name => `${name}.spec.ts`);
if (legacy) {
  if (args.length !== 1) throw new Error("The legacy acceptance gate runs the complete suite.");
  args.splice(0, 1, ...legacyFiles.map(name => `^.*[/\\\\]${name.replaceAll(".", "\\.")}$`));
}
const list = args.includes("--list");
const directory = path.join(root, "test-results", `desktop-${Date.now()}-${process.pid}`);
const report = path.join(directory, "report.json");

if (!list) {
  for (const key of ["OFFICEDEX_ELECTRON_BINARY", "OFFICEDEX_KIT_BINARY", "OFFICEDEX_EDITOR_DIST"]) {
    if (!path.isAbsolute(process.env[key] ?? "")) throw new Error(`Set ${key} to a local artifact path.`);
  }
  const build = spawnSync("pnpm", ["--filter", "@officedex/shell", "build"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
  mkdirSync(directory, { recursive: true });
}
const run = spawnSync(process.execPath, [require.resolve("@playwright/test/cli"), "test", ...args], {
  cwd: root, stdio: "inherit",
  env: { ...process.env, ...(list ? {} : {
    OFFICEDEX_E2E_JSON_REPORT: report, OFFICEDEX_E2E_PLAYWRIGHT_OUTPUT: path.join(directory, "output"),
  }) },
});
let passed = run.status === 0;
if (!list && run.status !== null) {
  const data = JSON.parse(readFileSync(report, "utf8"));
  function tests(suite) {
    return [...(suite.specs ?? []).flatMap(spec => spec.tests), ...(suite.suites ?? []).flatMap(tests)];
  }
  for (const file of data.suites) {
    const cases = tests(file);
    const counts = Object.fromEntries(["expected", "unexpected", "flaky", "skipped"]
      .map(status => [status, cases.filter(item => item.status === status).length]));
    console.log(`${file.file}: ${JSON.stringify(counts)}`);
    if (legacy && (!cases.length || counts.expected !== cases.length)) passed = false;
  }
  if (legacy && (legacyFiles.some(name => !data.suites.some(file => file.file === name)) ||
      data.stats.expected < 133 || data.errors.length)) passed = false;
  console.log(`Playwright report: ${report}`);
}
process.exitCode = passed ? 0 : run.status || 1;
