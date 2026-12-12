import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const legacy = args.includes("--legacy-gate");
const list = args.includes("--list");
if (!legacy && process.env.OFFICEDEX_E2E_AUDIT === "1" &&
    !args.some(arg => arg === "-c" || arg === "--config" || arg.startsWith("--config="))) {
  args.unshift("--config", "e2e/v2-audit.config.ts");
}
const legacyFiles = new Map(Object.entries({
  gates: 12, "slides-generating": 1,
  "fix-w1a": 10, "fix-w1b": 12, "fix-w1c": 5, "fix-w1d": 11,
  "fix-w2e": 10, "fix-w2f": 11, "fix-w2g": 4,
  "fix-w3h": 8, "fix-w3i": 11, "fix-w3j": 15, "fix-w5": 26,
  "shell-canvas-real": 2, "shell-core-matrix-real": 7, "shell-generation-real": 1,
  "shell-outline-gate-real": 1, "shell-pptx-generation-real": 1, "deck-edit-routing-real": 2,
  "editor-write-permission-real": 2, "large-image-pptx-real": 1, "pptx-template-real": 1,
  "qa24-render-real": 4, "qa26-rename-real": 3, "qa27-proposal-real": 1,
}).map(([name, count]) => [`${name}.spec.ts`, count]));
if (legacy) {
  if (args.some(arg => arg !== "--legacy-gate" && arg !== "--list")) {
    throw new Error("The migrated acceptance gate runs the complete suite. Only --list is supported.");
  }
  args.splice(0, args.length, ...(list ? ["--list"] : ["--forbid-only", "--retries=0"]),
    ...[...legacyFiles.keys()].map(name => `^.*[/\\\\]${name.replaceAll(".", "\\.")}$`));
}
const directory = path.join(root, "test-results", `desktop-${Date.now()}-${process.pid}`);
const report = path.join(directory, "report.json");

if (!list) {
  const packaged = process.env.OFFICEDEX_PACKAGED_EXECUTABLE ?? "";
  if (packaged) {
    const info = path.isAbsolute(packaged) && statSync(packaged, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new Error("Set OFFICEDEX_PACKAGED_EXECUTABLE to an absolute packaged executable path.");
  } else {
    for (const [key, isDirectory] of [
      ["OFFICEDEX_ELECTRON_BINARY", false], ["OFFICEDEX_KIT_BINARY", false], ["OFFICEDEX_EDITOR_DIST", true],
    ]) {
      const artifact = process.env[key] ?? "";
      const info = path.isAbsolute(artifact) && statSync(artifact, { throwIfNoEntry: false });
      if (!(isDirectory ? info?.isDirectory() : info?.isFile())) throw new Error(`Set ${key} to a local artifact path.`);
    }
    const vite = path.join(path.dirname(require.resolve("vite/package.json")), "bin", "vite.js");
    const build = spawnSync(process.execPath, [vite, "build", "apps/shell"], { cwd: root, stdio: "inherit" });
    if (build.error) throw build.error;
    if (build.status !== 0) process.exit(build.status ?? 1);
  }
  mkdirSync(directory, { recursive: true });
}
const run = spawnSync(process.execPath, [require.resolve("@playwright/test/cli"), "test", ...args], {
  cwd: root, stdio: "inherit",
  env: { ...process.env, ...(list ? {} : {
    OFFICEDEX_E2E_JSON_REPORT: report, OFFICEDEX_E2E_PLAYWRIGHT_OUTPUT: path.join(directory, "output"),
  }) },
});
if (run.error) throw run.error;
let passed = run.status === 0;
if (!list && statSync(report, { throwIfNoEntry: false })?.isFile()) {
  const data = JSON.parse(readFileSync(report, "utf8"));
  function tests(suite) {
    return [...(suite.specs ?? []).flatMap(spec => spec.tests), ...(suite.suites ?? []).flatMap(tests)];
  }
  const fileCounts = new Map();
  for (const file of data.suites) {
    const cases = tests(file);
    const counts = Object.fromEntries(["expected", "unexpected", "flaky", "skipped"]
      .map(status => [status, cases.filter(item => item.status === status).length]));
    console.log(`${file.file}: ${JSON.stringify(counts)}`);
    if (legacy) {
      const passing = cases.filter(item => item.status === "expected" && item.expectedStatus === "passed" &&
        item.results?.at(-1)?.status === "passed").length;
      fileCounts.set(file.file, passing);
      if (passing !== cases.length) passed = false;
    }
  }
  if (legacy) {
    for (const [name, minimum] of legacyFiles) {
      if ((fileCounts.get(name) ?? 0) < minimum) {
        console.error(`${name}: expected at least ${minimum} passing cases.`);
        passed = false;
      }
    }
    if (data.errors.length || data.stats.skipped || data.stats.flaky || data.stats.unexpected) passed = false;
  }
  console.log(`Playwright report: ${report}`);
} else if (!list && legacy) {
  console.error("The migrated acceptance gate did not write a Playwright JSON report.");
  passed = false;
}
process.exitCode = passed ? 0 : run.status || 1;
