import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveHostOfficeCli } from "../../host/src/hosted-model.mjs";
import { connectHost } from "../host-channel.mjs";
import { HostSupervisor } from "../host-supervisor.mjs";
import { attachOfficeCliUpdateChannel, createOfficeCliUpdater } from "../officecli-update.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const officialUpdate = "Update available for officecli: current 1.2.3, latest stable v1.2.4.\n";
const candidateVersion = "officecli version 1.2.4 (bbbbbbb, 2026-12-01T05:00:00Z)";
const compatibility = {
  server_name: "officecli-agent-bridge",
  server_version: "1.2.4",
  protocol_version: "2026-09-04",
  capabilities: { methods: ["session/open", "task/invoke", "task/respond", "task/cancel", "pptx/analyze-template"],
    pptx_presentation_runtime: { ssr_bundle_v1: true, vite_free: true },
    pptx_svg_design: { v1: true, backend: "svg-design", contract: "svg-design/v1" } },
};

async function fixture(t, { platform = "darwin", ...override } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-cli-update-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = platform === "win32" ? path.join(root, "install") : path.join(root, "OfficeDex.app", "Contents");
  const resourcesPath = path.join(installed, platform === "win32" ? "resources" : "Resources");
  const userData = path.join(root, "user-data");
  const name = platform === "win32" ? "officecli.exe" : "officecli";
  const bundled = path.join(resourcesPath, "officecli", name);
  const execPath = path.join(installed, platform === "win32" ? "officedex.exe" : path.join("MacOS", "OfficeDex"));
  await mkdir(userData);
  await mkdir(path.dirname(bundled), { recursive: true });
  await writeFile(bundled, "bundled", { mode: 0o755 });
  const pointer = path.join(userData, "v2", "officecli", "current.json");
  const commands = [];
  const updater = createOfficeCliUpdater({
    userData, resourcesPath, platform, arch: "x64",
    async runCommand(binary, args, options) {
      commands.push({ binary, args, options });
      if (args[0] === "upgrade") return officialUpdate;
      assert.deepEqual(args, ["--version"]);
      return binary === bundled ? "officecli version 1.2.3 (aaaaaaa, 2026-11-01T05:00:00Z)" : candidateVersion;
    },
    async upgrade(binary, { env, cwd }) {
      assert.notEqual(binary, bundled);
      assert.equal(path.dirname(path.dirname(binary)), cwd);
      assert.equal(env.OFFICECLI_INSTALL_METHOD, "script");
      assert.equal(env.OFFICE_CLI_CONFIG, path.join(cwd, "config.json"));
      assert.equal(env.OFFICECLI_DIST_REPO, undefined);
      assert.equal(await readFile(binary, "utf8"), "bundled");
      await writeFile(binary, "verified update");
    },
    async probe() { return compatibility; },
    ...override,
  });
  const resolve = (env = updater.hostEnv) => resolveHostOfficeCli(env, { platform, arch: "x64", execPath });
  return { updater, bundled, commands, pointer, resolve, userData, root };
}

test("stages a private self-update, records its identity, and switches the packaged Host", async t => {
  const { updater, bundled, commands, pointer, resolve } = await fixture(t);
  const before = resolve();
  assert.equal(before.binary, bundled);
  assert.equal((await updater.check()).latestVersion, "1.2.4");
  assert.deepEqual(commands.slice(0, 2).map(call => call.args), [["--version"], ["upgrade"]]);
  const updated = await updater.apply();
  assert.equal(updated.updated, true);
  assert.equal(updated.commit, "bbbbbbb");
  assert.equal(updated.sha256, digest("verified update"));
  assert.equal(updated.binary, path.join(path.dirname(pointer), updated.sha256, "officecli"));
  assert.equal(await readFile(bundled, "utf8"), "bundled");
  assert.equal(await readFile(updated.binary, "utf8"), "verified update");
  const after = resolve();
  assert.equal(after.binary, updated.binary);
  for (const key of ["bundle", "configPath", "licenseStatePath", "baseUrl", "cliEnv"]) {
    assert.deepEqual(after[key], before[key]);
  }
  assert.equal((await updater.status()).source, "managed");
  await writeFile(bundled, "new desktop release");
  assert.equal(resolve().binary, bundled);
  assert.equal((await updater.status()).source, "bundled");
});

test("a bridge regression cannot replace the active binary", async t => {
  const { updater, bundled, pointer, resolve } = await fixture(t, {
    async probe() { return { ...compatibility, capabilities: { methods: compatibility.capabilities.methods } }; },
  });
  await assert.rejects(updater.apply(), /bridge and SVG contract/);
  await assert.rejects(readFile(pointer), { code: "ENOENT" });
  assert.equal(resolve().binary, bundled);
  assert.equal(await readFile(bundled, "utf8"), "bundled");
});

test("an SVG-capable update must explicitly support the Vite-free SSR bundle", async t => {
  for (const runtime of [undefined, { ssr_bundle_v1: true }, { vite_free: true }, { ssr_bundle_v1: true, vite_free: "true" }]) {
    const { updater, bundled, pointer, resolve } = await fixture(t, {
      async probe() {
        return { ...compatibility, capabilities: { ...compatibility.capabilities, pptx_presentation_runtime: runtime } };
      },
    });
    await assert.rejects(updater.apply(), /Vite-free/);
    await assert.rejects(readFile(pointer), { code: "ENOENT" });
    assert.equal(resolve().binary, bundled);
  }
});

test("validates the real subprocess handshake before activating a temporary copy", { skip: process.platform === "win32" }, async t => {
  const { updater, bundled, resolve } = await fixture(t, {
    runCommand: undefined,
    upgrade: undefined,
    probe: undefined,
  });
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "event", params: { display: "\u662f" } });
  const response = JSON.stringify({ jsonrpc: "2.0", id: 1, result: compatibility });
  const framed = `${Buffer.byteLength(notification)}\r\n\r\n${notification}` +
    `Content-Length: ${Buffer.byteLength(response)}\r\n\r\n${response}`;
  const shim = `#!/bin/sh
case "$1" in
  --version)
    case "$(head -n 1 "$0")" in
      *updated*) printf '%s\\n' '${candidateVersion}' ;;
      *) printf '%s\\n' 'officecli version 1.2.3 (aaaaaaa, 2026-11-01T05:00:00Z)' ;;
    esac ;;
  upgrade)
    if [ "$2" = "--apply" ]; then
      { printf '%s\\n' '#!/bin/sh # updated'; tail -n +2 "$0"; } > "$0.tmp"
      chmod 700 "$0.tmp"
      mv "$0.tmp" "$0"
    else
      printf '%s\\n' '${officialUpdate.trim()}'
    fi ;;
  agent-bridge)
    input=$(cat)
    case "$input" in
      *initialize*) printf '%s' 'Content-Length: ${framed}' ;;
      *) exit 1 ;;
    esac ;;
esac
`;
  await writeFile(bundled, shim);
  const update = await updater.apply();
  assert.equal(update.version, "1.2.4");
  assert.equal(await readFile(bundled, "utf8"), shim);
  assert.equal(resolve().binary, update.binary);
});

test("serializes applies and cancellation leaves the selected runtime available", async t => {
  let running;
  const entered = new Promise(resolve => { running = resolve; });
  const { updater, bundled, resolve } = await fixture(t, {
    async upgrade(_binary, { signal }) {
      running();
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const controller = new AbortController();
  const apply = updater.apply({ signal: controller.signal });
  await entered;
  await assert.rejects(updater.apply(), /already running/);
  controller.abort();
  await assert.rejects(apply, { name: "AbortError" });
  assert.equal(resolve().binary, bundled);
});

test("a damaged or redirected runtime never displaces the signed bundle", async t => {
  const { updater, bundled, pointer, resolve, root } = await fixture(t);
  const updated = await updater.apply();
  await writeFile(updated.binary, "modified");
  assert.equal(resolve().binary, bundled);
  assert.equal((await updater.status()).source, "bundled");
  await rm(pointer);
  const source = path.join(root, "untrusted-pointer.json");
  await writeFile(source, "{}");
  if (process.platform !== "win32") {
    await symlink(source, pointer);
    assert.equal(resolve().binary, bundled);
  }
});

test("Windows checks the official target archive and activates its validated PE32+ binary", async t => {
  const archive = Buffer.from("synthetic gzip archive");
  let target = "1.2.4";
  const asset = () => `officecli_${target}_windows_amd64.tar.gz`;
  let checksum = digest(archive);
  const bytes = Buffer.alloc(128);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(0x20b, 88);
  const requested = [];
  const { updater, bundled, resolve } = await fixture(t, {
    platform: "win32",
    async upgrade() { assert.fail("The shell installer is unsupported on Windows"); },
    async runCommand(binary, args) {
      if (args[0] === "upgrade") return officialUpdate.replace("1.2.4", target);
      if (path.basename(path.dirname(binary)) === "bin") return candidateVersion.replace("1.2.4", target);
      return binary.includes("resources") ? candidateVersion.replace("1.2.4", "1.2.3") : candidateVersion;
    },
    async probe() { return { ...compatibility, server_version: target }; },
    async fetch(url, options) {
      requested.push(url.href);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "manual");
      return new Response(url.pathname.endsWith("checksums.txt") ? `${checksum}  ${asset()}\n` : archive);
    },
    async extractWindows(filename) {
      assert.equal(path.basename(filename), asset());
      assert.deepEqual(await readFile(filename), archive);
      return bytes;
    },
  });
  assert.equal(resolve().binary, bundled);
  bytes.writeUInt16LE(0xaa64, 68);
  await assert.rejects(updater.apply(), /wrong Windows executable architecture/);
  bytes.writeUInt16LE(0x8664, 68);
  checksum = "a".repeat(64);
  await assert.rejects(updater.apply(), /checksum mismatch/);
  checksum = digest(archive);
  const updated = await updater.apply();
  assert.equal(updated.updated, true);
  assert.equal(resolve().binary, updated.binary);
  assert.deepEqual(await readFile(updated.binary), bytes);
  target = "1.2.5";
  bytes[100] = 1;
  const next = await updater.apply();
  assert.equal(next.version, "1.2.5");
  assert.notEqual(updated.binary, next.binary);
  assert.equal((await readFile(updated.binary))[100], 0);
  assert.equal(resolve().binary, next.binary);
  assert.ok(requested.every(url => /^https:\/\/github\.com\/officecli\/officecli-dist\/releases\/download\/v1\.2\.[45]\//.test(url)));
});

test("refuses to create runtime files through a symbolic user-data subdirectory", async t => {
  const { updater, userData, root } = await fixture(t);
  if (process.platform === "win32") return;
  const outside = path.join(root, "elsewhere");
  await mkdir(outside);
  await symlink(outside, path.join(userData, "v2"));
  await assert.rejects(updater.apply(), /Invalid OfficeCLI runtime directory/);
});

test("RC version checks use the stable feed without downgrading the bundled engine", async t => {
  const rc = "0.2.122-officedex.rc.1";
  let stable = "0.2.121";
  const { updater, bundled, resolve } = await fixture(t, {
    async runCommand(binary, args) {
      assert.deepEqual(args, ["--version"]);
      const version = path.basename(path.dirname(binary)) === "bin" ? stable : rc;
      return `officecli version ${version} (bbbbbbb, 2026-12-05)`;
    },
    async fetch(url) {
      if (url.origin === "https://api.github.com") return Response.json({ tag_name: `v${stable}` });
      const asset = `officecli_${stable}_darwin_amd64.tar.gz`;
      return new Response(url.pathname.endsWith("checksums.txt") ? `${digest("archive")}  ${asset}\n` : "archive");
    },
    async upgrade() { assert.fail("Do not let an RC select its own update target"); },
    async extractMac(archive) {
      assert.equal(await readFile(archive, "utf8"), "archive");
      return Buffer.from("verified stable");
    },
    async probe() { return { ...compatibility, server_version: stable }; },
  });
  assert.equal((await updater.status()).version, rc);
  assert.equal((await updater.check()).available, false);
  assert.equal((await updater.apply()).updated, false);
  assert.equal(resolve().binary, bundled);
  stable = "0.2.122";
  assert.equal((await updater.check()).available, true);
  await assert.rejects(updater.apply({ expectedVersion: "0.2.123" }), /release changed/);
  const installed = await updater.apply({ expectedVersion: stable });
  assert.equal(installed.version, stable);
  assert.equal(resolve().binary, installed.binary);
});

test("the authenticated production Host routes drive the independent Desktop update channel", async t => {
  const { updater, userData, pointer } = await fixture(t);
  const supervisor = new HostSupervisor();
  const entry = fileURLToPath(new URL("../../host/main.mjs", import.meta.url));
  let cancelNext = false;
  let applying;
  let closeChannel;
  const service = {
    ...updater,
    async apply(options) {
      if (cancelNext) {
        applying();
        await new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
      }
      return updater.apply(options);
    },
  };
  t.after(async () => {
    await closeChannel?.();
    await supervisor.close();
  });
  const connection = await connectHost({
    launchHost(entry, boot) {
      const launched = supervisor.launchHost(entry, boot, process.execPath, { officeCliUserData: userData });
      closeChannel = attachOfficeCliUpdateChannel(launched.child, service);
      return launched;
    },
  }, entry, userData, {}, undefined, { currentVersion: "dev" });
  const request = (action, { authorized = true, method = action === "status" ? "GET" : "POST", body } = {}) =>
    fetch(`${connection.origin}/v1/runtime/officecli/${action}`, {
      method,
      headers: { ...(authorized && { Authorization: `Bearer ${connection.token}` }),
        ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
  assert.equal((await request("status", { authorized: false })).status, 401);
  assert.equal((await request("check", { method: "GET" })).status, 405);
  assert.deepEqual(await (await request("status")).json(), {
    supported: true, phase: "idle", version: "1.2.3", commit: "aaaaaaa", source: "bundled",
  });
  assert.equal((await request("apply", { body: { version: "invalid" } })).status, 400);
  assert.equal((await request("apply", { body: { version: "1.2.4" } })).status, 503);
  assert.equal((await (await request("check")).json()).latestVersion, "1.2.4");
  assert.equal((await request("apply", { body: { version: "1.2.5" } })).status, 503);
  cancelNext = true;
  const started = new Promise(resolve => { applying = resolve; });
  const active = request("apply", { body: { version: "1.2.4" } });
  await started;
  assert.equal((await (await request("status")).json()).phase, "applying");
  assert.equal((await (await request("cancel")).json()).phase, "cancelled");
  assert.equal((await (await active).json()).phase, "cancelled");
  await assert.rejects(readFile(pointer), { code: "ENOENT" });
  cancelNext = false;
  await request("check");
  assert.deepEqual(await (await request("apply", { body: { version: "1.2.4" } })).json(), {
    supported: true, phase: "updated", version: "1.2.4", commit: "bbbbbbb", source: "managed",
  });
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).version, "1.2.4");
});

test("a replacement Host waits for the previous updater operation to stop", async t => {
  class Channel extends EventEmitter {
    connected = true;
    send(message) { this.emit("reply", message); }
    request(action) {
      const reply = once(this, "reply");
      this.emit("message", { type: "host:officecli-update", id: action, action });
      return reply;
    }
  }
  const first = new Channel();
  const next = new Channel();
  const events = [];
  let entered;
  let cleanup;
  const started = new Promise(resolve => { entered = resolve; });
  const release = new Promise(resolve => { cleanup = resolve; });
  const updater = {
    async status() {
      events.push("status");
      return { version: "1.2.3", source: "bundled" };
    },
    async check({ signal }) {
      entered();
      await once(signal, "abort");
      await release;
      events.push("cleanup");
      signal.throwIfAborted();
    },
  };
  const closeFirst = attachOfficeCliUpdateChannel(first, updater);
  t.after(async () => { cleanup(); await closeFirst(); });
  void first.request("check");
  await started;
  first.connected = false;
  first.emit("disconnect");
  const closeNext = attachOfficeCliUpdateChannel(next, updater, closeFirst());
  t.after(closeNext);
  const status = next.request("status");
  assert.deepEqual(events, []);
  cleanup();
  assert.equal((await status)[0].value.phase, "idle");
  assert.deepEqual(events, ["cleanup", "status"]);
});

test("status refresh=1 bypasses cached snapshot when idle so signed runtime probes re-trigger OfficeCLI (R72 P2-5)", async t => {
  class Channel extends EventEmitter {
    connected = true;
    send(message) { this.emit("reply", message); }
    request(action, extra = {}) {
      const reply = once(this, "reply");
      this.emit("message", { type: "host:officecli-update", id: `${action}-${Math.random()}`, action, ...extra });
      return reply;
    }
  }
  const channel = new Channel();
  let statusCalls = 0;
  const updater = {
    async status() {
      statusCalls += 1;
      return { version: "1.2.3", commit: "aaaaaaa", source: "bundled" };
    },
  };
  const close = attachOfficeCliUpdateChannel(channel, updater);
  t.after(close);

  assert.equal((await channel.request("status"))[0].value.version, "1.2.3");
  assert.equal((await channel.request("status"))[0].value.version, "1.2.3");
  assert.equal(statusCalls, 1, "Plain status remains cached");

  assert.equal((await channel.request("status", { refresh: true }))[0].value.version, "1.2.3");
  assert.equal((await channel.request("status", { refresh: true }))[0].value.version, "1.2.3");
  assert.equal(statusCalls, 3, "refresh=1 re-executes updater.status() on every idle request");
});

test("status refresh=1 preserves available update snapshot so subsequent apply succeeds (R73 P2-1)", async t => {
  class Channel extends EventEmitter {
    connected = true;
    send(message) { this.emit("reply", message); }
    request(action, extra = {}) {
      const reply = once(this, "reply");
      this.emit("message", { type: "host:officecli-update", id: `${action}-${Math.random()}`, action, ...extra });
      return reply;
    }
  }
  const channel = new Channel();
  let statusCalls = 0;
  let applyCalls = 0;
  const updater = {
    async status() {
      statusCalls += 1;
      return { version: "1.2.3", commit: "aaaaaaa", source: "bundled" };
    },
    async check() {
      return { version: "1.2.3", commit: "aaaaaaa", source: "bundled", available: true, latestVersion: "1.2.4" };
    },
    async apply({ expectedVersion }) {
      applyCalls += 1;
      return { version: expectedVersion, commit: "bbbbbbb", source: "managed", updated: true };
    },
  };
  const close = attachOfficeCliUpdateChannel(channel, updater);
  t.after(close);

  const checked = (await channel.request("check"))[0];
  assert.equal(checked.ok, true);
  assert.equal(checked.value.phase, "available");
  assert.equal(checked.value.latestVersion, "1.2.4");

  const refreshed = (await channel.request("status", { refresh: true }))[0];
  assert.equal(refreshed.ok, true);
  assert.equal(statusCalls, 1);
  assert.equal(refreshed.value.phase, "available");
  assert.equal(refreshed.value.latestVersion, "1.2.4");

  const applied = (await channel.request("apply", { version: "1.2.4" }))[0];
  assert.equal(applied.ok, true);
  assert.equal(applyCalls, 1);
  assert.equal(applied.value.phase, "updated");
  assert.equal(applied.value.version, "1.2.4");
});

test("a slow status refresh=1 finishing after apply never overwrites updated snapshot with stale version (R74 P2-1)", async t => {
  class Channel extends EventEmitter {
    connected = true;
    send(message) { this.emit("reply", message); }
    request(action, extra = {}) {
      const id = `${action}-${Math.random()}`;
      const reply = new Promise(resolve => {
        const onReply = msg => {
          if (msg.id === id) {
            this.off("reply", onReply);
            resolve(msg);
          }
        };
        this.on("reply", onReply);
      });
      this.emit("message", { type: "host:officecli-update", id, action, ...extra });
      return reply;
    }
  }
  const channel = new Channel();
  let releaseSlowStatus;
  let slowStatusEnteredResolve;
  const entered = new Promise(resolve => { slowStatusEnteredResolve = resolve; });
  const slowGate = new Promise(resolve => { releaseSlowStatus = resolve; });
  const updater = {
    async status() {
      slowStatusEnteredResolve();
      await slowGate;
      return { version: "1.2.3", commit: "aaaaaaa", source: "bundled" };
    },
    async check() {
      return { version: "1.2.3", commit: "aaaaaaa", source: "bundled", available: true, latestVersion: "1.2.4" };
    },
    async apply({ expectedVersion }) {
      return { version: expectedVersion, commit: "bbbbbbb", source: "managed", updated: true };
    },
  };
  const close = attachOfficeCliUpdateChannel(channel, updater);
  t.after(close);

  const checked = await channel.request("check");
  assert.equal(checked.value.phase, "available");

  // Start a slow refresh=1 that reads old 1.2.3, then complete apply -> 1.2.4 BEFORE slow refresh resolves.
  const slowRefreshPromise = channel.request("status", { refresh: true });
  await entered;
  const applied = await channel.request("apply", { version: "1.2.4" });
  assert.equal(applied.value.phase, "updated");
  assert.equal(applied.value.version, "1.2.4");

  releaseSlowStatus();
  const slowRefresh = await slowRefreshPromise;
  assert.equal(slowRefresh.value.phase, "updated");
  assert.equal(slowRefresh.value.version, "1.2.4");

  const afterStatus = await channel.request("status");
  assert.equal(afterStatus.value.phase, "updated");
  assert.equal(afterStatus.value.version, "1.2.4");
});
