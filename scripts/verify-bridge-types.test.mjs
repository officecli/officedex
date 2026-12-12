import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./verify-bridge-types.mjs", import.meta.url));

test("the G1.1 entry typechecks bridge consumers and runs the v2 contract suites", async () => {
  const { stdout } = await run(process.execPath, [script, "--json"]);
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.ok(report.projects.includes("packages/contracts"));
  assert.ok(report.projects.includes("apps/desktop"));
  assert.equal(report.checks.length, 3);
});
