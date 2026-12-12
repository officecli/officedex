import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { machoArchitectures } from "./macho-executable.mjs";
import { fakePortableExecutable } from "./pe-executable.mjs";
import { verifyRelocatableRuntime } from "./relocatable-runtime.mjs";

async function fixture(t, platform = "win32") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-runtime-input-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(root, "offline-kit"));
  await mkdir(path.join(root, "officecli"));
  const binary = platform === "win32" ? fakePortableExecutable() : Buffer.from("cffaedfe070000010000000000000000", "hex");
  const files = ["offline-kit/offline-kit-runtime", "offline-kit/compose-worker", "officecli/officecli"]
    .map(file => file + (platform === "win32" ? ".exe" : ""));
  for (const file of files) await writeFile(path.join(root, file), binary);
  await writeFile(path.join(root, "offline-kit/modoc.js"), "sidecar");
  return root;
}

const windows = { platform: "win32", arch: "x64", hostPlatform: "win32", hostArch: "x64" };
const kitVersion = "0.3.0-rc.22";

test("copies the v2 engine closure and probes the copied binaries using an isolated profile", async t => {
  const source = await fixture(t);
  const calls = [];
  const result = await verifyRelocatableRuntime(source, { ...windows, expectedKitVersion: kitVersion, expectedKitEdition: "community",
    async run(binary, args, options) {
      const cwd = options.cwd;
      assert.notEqual(cwd, source);
      assert.match(cwd, /officedex relocated runtime /);
      assert.equal(await readFile(path.join(cwd, "offline-kit/modoc.js"), "utf8"), "sidecar");
      await access(path.join(cwd, "offline-kit/compose-worker.exe"));
      await access(options.env.OFFICECLI_HOME);
      assert.equal(options.timeout, 10000);
      assert.equal(options.env.USERPROFILE, options.env.OFFICECLI_HOME);
      calls.push({ binary, args, cwd, home: options.env.OFFICECLI_HOME });
      return { stdout: args[0] === "--version"
        ? `OfficeSDK Core (Community) ${kitVersion} (protocol 5, offline)`
        : "officecli version 0.2.121" };
    },
  });
  assert.deepEqual(result, { probed: true, versions: { "offline-kit-runtime": kitVersion, officecli: "0.2.121" } });
  const [{ cwd, home }] = calls;
  assert.deepEqual(calls, [
    { binary: path.join(cwd, "offline-kit/offline-kit-runtime.exe"), args: ["--version"], cwd, home },
    { binary: path.join(cwd, "officecli/officecli.exe"), args: ["version"], cwd, home },
    { binary: path.join(cwd, "offline-kit/compose-worker.exe"), args: [], cwd, home },
  ]);
  await assert.rejects(access(cwd), { code: "ENOENT" });
  await assert.rejects(access(home), { code: "ENOENT" });
});

test("probes Commercial and rejects the wrong edition or version before packaging", async t => {
  const root = await fixture(t);
  const options = {
    ...windows, expectedKitEdition: "commercial", expectedKitVersion: kitVersion,
    async run(binary, args) {
      return { stdout: args[0] === "--version"
        ? `OfficeSDK Core (Commercial) ${kitVersion} (protocol 5, index 3, rc)`
        : "officecli version 0.2.121" };
    },
  };
  assert.equal((await verifyRelocatableRuntime(root, options)).versions["offline-kit-runtime"], kitVersion);
  await assert.rejects(verifyRelocatableRuntime(root, { ...options, expectedKitEdition: "community" }), /got Commercial/);
  await assert.rejects(verifyRelocatableRuntime(root, { ...options, expectedKitVersion: "0.3.0" }), /Expected relocated/);
});

test("only reports file checks for a cross-build and still rejects a wrong-architecture sidecar", async t => {
  const source = await fixture(t);
  const options = { ...windows, hostPlatform: "darwin", run: () => assert.fail("must not execute PE here") };
  const result = await verifyRelocatableRuntime(source, options);
  assert.equal(result.probed, false);
  assert.match(result.reason, /matching host/);
  await writeFile(path.join(source, "offline-kit/compose-worker.exe"), fakePortableExecutable({ machine: 0xaa64 }));
  await assert.rejects(verifyRelocatableRuntime(source, options), /compose-worker\.exe.*PE32\+ arm64/);
});

test("rejects linked payloads and a native process that cannot start", async t => {
  const root = await fixture(t);
  let relocated;
  let profile;
  await assert.rejects(verifyRelocatableRuntime(root, { ...windows, async run(binary, args, options) {
    relocated = options.cwd;
    profile = options.env.OFFICECLI_HOME;
    throw new Error("missing shared library");
  } }), /missing shared library/);
  await assert.rejects(access(relocated), { code: "ENOENT" });
  await assert.rejects(access(profile), { code: "ENOENT" });
  if (process.platform !== "win32") {
    const sidecar = path.join(root, "offline-kit/modoc.js");
    await rm(sidecar);
    await symlink(path.join(root, "officecli/officecli.exe"), sidecar);
    await assert.rejects(verifyRelocatableRuntime(root, windows), /regular runtime file.*modoc\.js/);
  }
});

test("rejects a Mach-O runtime depending on unbundled libraries", async t => {
  const root = await fixture(t, "darwin");
  const options = { ...windows, platform: "darwin", hostPlatform: "darwin", async run(binary, args) {
    assert.equal(binary, "/usr/bin/otool");
    return { stdout: `${args[1]}:\n\t/opt/local/lib/libfoo.dylib (compatibility version 1.0.0, current version 1.0.0)` };
  } };
  await assert.rejects(verifyRelocatableRuntime(root, options), /links a library outside the package and system/);
});

test("recognizes a 64-bit universal Mach-O header and rejects an incomplete slice table", () => {
  const fat = Buffer.alloc(48);
  fat.writeUInt32BE(0xcafebabe);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x01000007, 8);
  fat.writeUInt32BE(0x0100000c, 28);
  assert.deepEqual(machoArchitectures(fat), ["x64", "arm64"]);
  assert.deepEqual(machoArchitectures(fat.subarray(0, 30)), []);
});
