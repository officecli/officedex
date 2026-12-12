import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { windowsBuildArgs } from "./dist-win.mjs";

const script = fileURLToPath(new URL("./dist-win.mjs", import.meta.url));

test("Windows release delegates architecture and compiled artifact inputs to the Electron builder", () => {
  const args = ["--arch", "arm64", "--version", "2.0.0", "--output", "windows releases",
    "--kit", "kit", "--editor", "editor", "--officecli", "officecli", "--presentation", "compiled slides"];
  const [builder, ...passed] = windowsBuildArgs([...args, "--installer"], "win32");
  assert.match(builder, /build-v2-desktop\.mjs$/);
  assert.deepEqual(passed, args);
  assert.deepEqual(windowsBuildArgs([...args, "--dir"], "win32").slice(1), [...args, "--dir"]);
});

test("refuses to build a different platform or accept obsolete staging flags", () => {
  assert.throws(() => windowsBuildArgs([], "darwin"), /on Windows/);
  assert.throws(() => windowsBuildArgs(["--installer", "--dir"], "win32"), /Choose/);
  assert.throws(() => windowsBuildArgs(["--inputs", "old tree"], "win32"), /explicit release artifacts/);
  assert.throws(() => windowsBuildArgs(["--zip"], "win32"), /NSIS or --dir/);
});

test("the named script is executable and advertises v2 release artifact inputs", () => {
  const result = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--presentation <compiled-dir>/);
  const failure = spawnSync(process.execPath, [script, "--zip"], { encoding: "utf8" });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Windows v2 uses NSIS/);
});
