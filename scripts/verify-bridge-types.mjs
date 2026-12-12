#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const projects = ["packages/contracts", "packages/kit-host", "apps/shell", "apps/editor", "apps/host", "apps/desktop"];
const wireTests = [
  "apps/editor/test/bridge.test.mjs",
  "apps/host/test/editor-agent.test.mjs",
  "apps/host/test/gateway.test.mjs",
  "apps/desktop/test/lifecycle.test.mjs",
  "packages/kit-host/test/client.test.mjs",
  "packages/kit-host/test/document-port.test.mjs",
];

function assertRetiredBridgeAbsent() {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z",
    "--", "apps", "packages", "src", "scripts", "e2e", "dev-desktop.mjs"],
    { cwd: root, encoding: "utf8", timeout: 10000 }).split("\0").filter(Boolean);
  const issues = [];
  for (const file of new Set(files)) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    let text;
    try { text = readFileSync(path.join(root, file), "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (/\bwailsjs\b|--wails-[\w-]+/i.test(file) || /\bwailsjs\b|--wails-[\w-]+/i.test(text)) issues.push(file);
  }
  if (issues.length) throw new Error(`Retired bridge references:\n${issues.join("\n")}`);
}

function verify() {
  const args = process.argv.slice(2);
  const json = args.length === 1 && args[0] === "--json";
  if (args.length && !json) throw new Error("Usage: node scripts/verify-bridge-types.mjs [--json]");
  assertRetiredBridgeAbsent();
  const typescript = require.resolve("typescript/bin/tsc");
  const vitest = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  const checks = [
    ["TypeScript bridge consumers", [typescript, "-b", ...projects]],
    ["Shared contract tests", [vitest, "run", "--root", "packages/contracts"]],
    ["Protocol 5, MessagePort, Host and editor bridge tests", ["--test", ...wireTests]],
  ];
  for (const [name, command] of checks) {
    const result = spawnSync(process.execPath, command, {
      cwd: root, encoding: "utf8", stdio: json ? ["ignore", "pipe", "pipe"] : "inherit",
      timeout: 120000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      if (json) process.stderr.write(`${result.stdout}${result.stderr}`);
      throw new Error(`${name} failed (${result.status ?? result.signal})`);
    }
  }
  if (json) console.log(JSON.stringify({ ok: true, projects, checks: checks.map(([name]) => name) }));
  else console.log("Verified v2 bridge types and wire contracts.");
}

try { verify(); }
catch (error) {
  console.error(`verify-bridge-types: ${error.message}`);
  process.exitCode = 1;
}
