import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { extraScrubPatterns, parseArgs, scrubManifest, scrubSensitive, stopLaunch } from "./windows-smoke.mjs";

// Hosts and ids are assembled from parts so that this file does not itself
// carry what the scrubber exists to keep out of the public tree.
const host = (...parts) => parts.join(".");
const ticket = (key, n) => `${key}-${n}`;

test("scrubSensitive removes internal hosts, tokens, tickets, private IPs and user names from paths", () => {
  const input = [
    `registry https://${host("registry", "npm", "example", "shimo", "run")}/ and ${host("git", "shimo", "im")} and build-box-07`,
    "clone https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/org/repo.git",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    `fix(deps): ${ticket("TRACKERKEY", 3300)} restore lock`,
    "proxy 10.1.2.3 and 192.168.0.9 and 172.16.5.5, public 8.8.8.8 stays",
    "/Users/testuser/Workspace/x and /home/qa/src and C:\\Users\\testuser\\AppData\\Roaming\\officedex",
  ].join("\n");
  const out = scrubSensitive(input, { extra: [/\bbuild-box-\d+/g] });
  assert.doesNotMatch(out, /shimo/);
  assert.doesNotMatch(out, /build-box/);
  assert.doesNotMatch(out, /ghp_/);
  assert.doesNotMatch(out, /x-access-token:/);
  assert.doesNotMatch(out, /abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(out, /TRACKERKEY-/);
  assert.doesNotMatch(out, /10\.1\.2\.3|192\.168\.0\.9|172\.16\.5\.5/);
  assert.match(out, /8\.8\.8\.8 stays/);
  assert.doesNotMatch(out, /testuser|\bqa\b/);
  assert.match(out, /\/Users\/\[user\]\/Workspace\/x/);
  assert.match(out, /C:\\Users\\\[user\]\\AppData/);
});

test("extra patterns come from the environment, not from this tree", () => {
  const patterns = extraScrubPatterns({ OFFICEDEX_SCRUB_PATTERNS: "corp-vm-\\d+, \\bintranet\\b\n" });
  assert.equal(patterns.length, 2);
  assert.equal(scrubSensitive("corp-vm-12 on intranet", { extra: patterns }), "[redacted] on [redacted]");
  assert.deepEqual(extraScrubPatterns({}), []);
});

test("scrubManifest drops the presentation tree's source provenance and keeps what the tree is", () => {
  const scrubbed = scrubManifest("presentation", {
    name: "officedex-presentation-runtime",
    platform: "win32",
    arch: "x64",
    source: "/Users/testuser/Workspace/presentation",
    sourceRepository: `${host("git", "shimo", "im")}/x/presentation`,
    sourceRevision: "abc123",
    sourceDirty: false,
    converter: "tools/bin/mop-convert.exe",
  });
  assert.deepEqual(scrubbed, { name: "officedex-presentation-runtime", platform: "win32", arch: "x64", converter: "tools/bin/mop-convert.exe" });
  assert.deepEqual(scrubManifest("officecli", { version: "0.2.121" }), { version: "0.2.121" });
});

test("targets an explicit Electron package and bounds the launch duration", () => {
  const options = parseArgs(["launch", "--package", "win-unpacked", "--seconds", "10", "--arch", "x64"]);
  assert.equal(options.package, path.resolve("win-unpacked"));
  assert.equal(options.seconds, 10);
  assert.equal(options.arch, "x64");
  assert.throws(() => parseArgs(["verify-runtime"]), /--package/);
  assert.throws(() => parseArgs(["launch", "--package", "win-unpacked", "--seconds", "121"]), /--seconds/);
  assert.throws(() => parseArgs(["verify-runtime", "--package", "win-unpacked", "--arch", "ia32"]), /--arch/);
});

test("accepts an app exit that races with shutdown and never targets an already exited PID", async () => {
  const child = { pid: 42, exitCode: null, signalCode: null };
  const { promise, resolve } = Promise.withResolvers();
  await stopLaunch(child, promise, (command, args) => {
    assert.equal(command, "taskkill.exe");
    assert.deepEqual(args, ["/PID", "42", "/T", "/F"]);
    resolve({ code: 0 });
    return { status: 128 };
  });
  child.exitCode = 0;
  await stopLaunch(child, promise, () => assert.fail("an exited PID must not be targeted"));
});
