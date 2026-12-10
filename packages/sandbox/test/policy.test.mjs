import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { invocation, runSandbox } from "../src/run.mjs";
import { seatbeltArgs } from "../src/seatbelt.mjs";

test("workspace grants are SBPL parameters and read-only grants no directory writes", () => {
  const options = { workspace: '/tmp/a"b', scratch: "/tmp/private", runtime: "/bin", command: "/bin/sh", args: [] };
  const argv = seatbeltArgs({ ...options, mode: "read-only" });
  const profile = argv[argv.indexOf("-p") + 1];
  assert.ok(argv.includes(`workspace=${options.workspace}`));
  assert.ok(!profile.includes(options.workspace));
  assert.ok(!profile.includes("(allow file-write*"));
  assert.throws(() => seatbeltArgs({ ...options, mode: "danger-full-access" }));
});

const expandedUtilities = [
  "/bin/[", "/bin/cp", "/bin/date", "/bin/mkdir", "/bin/mv", "/bin/rm", "/bin/test",
  "/usr/bin/awk", "/usr/bin/basename", "/usr/bin/comm", "/usr/bin/diff", "/usr/bin/dirname",
  "/usr/bin/env", "/usr/bin/find", "/usr/bin/join", "/usr/bin/mktemp", "/usr/bin/nl",
  "/usr/bin/stat", "/usr/bin/touch", "/usr/bin/uname", "/usr/bin/which", "/usr/bin/xargs",
];

test("only shell profiles get the expanded utilities (except stat for the directory identity check)", () => {
  const options = { mode: "workspace-write", workspace: "/project", scratch: "/tmp/private", runtime: "/runtime", args: [] };
  const profileFor = (command, cwdIdentity) => {
    const argv = seatbeltArgs({ ...options, command, cwdIdentity });
    return argv[argv.indexOf("-p") + 1];
  };
  for (const utility of expandedUtilities) assert.ok(profileFor("/bin/sh").includes(`(literal "${utility}")`), utility);
  for (const command of ["/runtime/node", "/runtime/python3"]) {
    const profile = profileFor(command, "1:2:3");
    assert.ok(profile.includes('(literal "/bin/dash")'));
    assert.ok(profile.includes('(literal "/usr/bin/stat")'));
    assert.ok(!profileFor(command).includes('(literal "/usr/bin/stat")'));
    for (const unrelated of ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/grep", "/usr/bin/sed",
      ...expandedUtilities.filter(utility => utility !== "/usr/bin/stat")]) {
      assert.ok(!profile.includes(`(literal "${unrelated}")`), `${command} unexpectedly permits ${unrelated}`);
    }
  }
});

test("Windows policies preserve argv and require the packaged native runner", () => {
  const policy = { workspace: "C:\\Project A", scratch: "D:\\private", runtime: "C:\\runtime",
    command: "C:\\runtime\\node.exe", args: ["-e", "process.exit(0)"] };
  for (const mode of ["read-only", "workspace-write", "danger-full-access"]) {
    const [helper, args] = invocation("win32", { ...policy, mode });
    assert.match(helper, /officedex-sandbox\.exe$/);
    assert.deepEqual(args, [mode, policy.workspace, policy.scratch, policy.runtime, policy.command, ...policy.args]);
  }
  assert.throws(() => invocation("win32", { ...policy, mode: "unknown" }));
  assert.throws(() => invocation("win32", { ...policy, mode: "workspace-write", excludedPaths: ["C:\\private"] }),
    /cannot enforce/);
  assert.throws(() => invocation("other", { ...policy, mode: "workspace-write" }));
});

if (process.platform === "darwin") {
  test("native spawn errors reject promptly and clean up scratch without a fallback", { timeout: 2000 }, async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-launch-failure-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const launchError = Object.assign(new Error("native launcher unavailable"), { code: "ENOENT" });
    for (const synchronous of [true, false]) {
      let scratch;
      const launch = t.mock.method(childProcess, "spawn", (program, _args, options) => {
        assert.equal(program, "/usr/bin/sandbox-exec");
        scratch = options.env.TMPDIR;
        if (synchronous) throw launchError;
        const child = Object.assign(new EventEmitter(), { stdin: null, stdout: null, stderr: null });
        queueMicrotask(() => child.emit("error", launchError));
        return child;
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(runSandbox({ workspace, runtime: "/bin", command: "/bin/sh", stdin: "echo test",
          onEscalation: () => assert.fail("A launch failure cannot request escalation") }), {
          message: "The native sandbox could not start",
          cause: launchError,
        });
        assert.equal(launch.mock.callCount(), 1);
        assert.ok(scratch);
        await assert.rejects(lstat(scratch), { code: "ENOENT" });
      } finally {
        launch.mock.restore();
        syncBuiltinESMExports();
      }
    }
  });

  async function assertGone(pid) {
    assert.ok(pid > 1);
    for (let attempt = 0; attempt < 40; attempt++) {
      try { process.kill(pid, 0); }
      catch (error) { assert.equal(error.code, "ESRCH"); return; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("child survived sandbox cleanup");
  }

  test("full access approval is requested separately for each invocation", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-approval-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const options = { mode: "danger-full-access", workspace, runtime: "/bin", command: "/bin/sh",
      args: ["-c", "echo approved"] };
    assert.equal((await runSandbox({ ...options, approveOnce: async () => true })).stdout.trim(), "approved");
    await assert.rejects(runSandbox(options), /Explicit approval/);
    await assert.rejects(runSandbox({ ...options, approveOnce: () => "yes" }), /Explicit approval/);
    await assert.rejects(runSandbox({ ...options, runtime: workspace }), /outside the trusted runtime/);
    await assert.rejects(runSandbox({ ...options, workspace: "/" }), /Invalid grant root/);
    await assert.rejects(runSandbox({ ...options, timeoutMs: 0 }), /Invalid sandbox timeout/);
  });

  test("read-only scratch refuses file creation and workspace-write permits it", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-scratch-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const options = { workspace, runtime: "/bin", command: "/bin/sh", args: ["-c", 'echo probe > "$TMPDIR/value"'] };
    assert.notEqual((await runSandbox({ ...options, mode: "read-only" })).code, 0);
    assert.equal((await runSandbox(options)).code, 0);
  });

  test("Seatbelt denies a Desktop write and requests one escalation", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-native-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const destination = join(homedir(), "Desktop", `officedex-probe-${randomUUID()}`);
    t.after(() => rm(destination, { force: true }));
    const events = [];
    const options = { workspace, runtime: "/bin", command: "/bin/sh" };
    const result = await runSandbox({ ...options, args: ["-c", 'echo result > "$1"', "probe", destination],
      onEscalation: event => events.push(event.kind) });
    assert.notEqual(result.code, 0);
    assert.deepEqual(events, ["sandbox_escalation"]);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
    const denied = await runSandbox({ ...options, mode: "read-only", args: ["-c", "echo result > local"] });
    assert.notEqual(denied.code, 0);
    await assert.rejects(readFile(join(workspace, "local")), { code: "ENOENT" });
  });

  for (const reason of ["timeout", "cancelled"]) test(`${reason} removes a spawned shell and its child`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-tree-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const controller = new AbortController();
    const timer = reason === "cancelled" ? setTimeout(() => controller.abort(), 800) : undefined;
    t.after(() => clearTimeout(timer));
    const result = await runSandbox({ workspace, runtime: "/bin", command: "/bin/sh",
      args: ["-c", "/bin/sleep 30 & echo $! > child; wait"], signal: controller.signal,
      timeoutMs: reason === "timeout" ? 800 : 5000 });
    assert.equal(result.interrupted, reason);
    await assertGone(Number(await readFile(join(workspace, "child"), "utf8")));
  });

  test("normal exit also reaps background work from the same run", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-tree-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const result = await runSandbox({ workspace, runtime: "/bin", command: "/bin/sh",
      args: ["-c", "/bin/sleep 30 & echo $! > child"], timeoutMs: 3000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.interrupted, undefined);
    await assertGone(Number(await readFile(join(workspace, "child"), "utf8")));
  });

  test("Node and Python read the marked XLSX and save a result in the workspace", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "officedex-sheet-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    await copyFile(new URL("../../../e2e/fixtures/qa26/original.xlsx", import.meta.url), join(workspace, "input.xlsx"));
    const pythonRoot = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework";
    const python = await runSandbox({ workspace, runtime: pythonRoot, command: `${pythonRoot}/Versions/Current/bin/python3`,
      args: ["-IB", "-c", `import zipfile,xml.etree.ElementTree as ET
with zipfile.ZipFile('input.xlsx') as z:
    cells=ET.fromstring(z.read('xl/worksheets/sheet1.xml')).findall('.//{*}c')
with open('python.txt','w') as f:
    f.write(str(len(cells)))`] });
    assert.equal(python.code, 0, python.stderr);
    const count = Number(await readFile(join(workspace, "python.txt"), "utf8"));
    assert.ok(count > 0);
    const node = process.env.OFFICEDEX_ELECTRON_BINARY || process.execPath;
    const isElectron = Boolean(process.env.OFFICEDEX_ELECTRON_BINARY);
    const result = await runSandbox({ workspace, runtime: isElectron ? dirname(dirname(dirname(node))) : dirname(node),
      command: node, electronNode: isElectron, args: ["-e", `
const xml = require('node:child_process').execFileSync('/usr/bin/unzip',['-p','input.xlsx','xl/worksheets/sheet1.xml'],{encoding:'utf8'});
require('node:fs').writeFileSync('node.txt',String((xml.match(/<c\\s/g)||[]).length));`] });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(Number(await readFile(join(workspace, "node.txt"), "utf8")), count);
  });
}

if (process.platform === "darwin") {
  async function project(t) {
    const base = await mkdtemp(join(await realpath(tmpdir()), "officedex-sandbox-policy-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "project");
    await mkdir(root);
    const entry = await lstat(root, { bigint: true });
    const grant = { root, rootIdentity: `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`, excludedPaths: [], protectedPaths: [] };
    return { base, root, grant };
  }

  const shell = { runtime: "/bin", command: "/bin/sh" };
  const pythonRuntime = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework";
  const python = { runtime: pythonRuntime, command: `${pythonRuntime}/Versions/Current/bin/python3` };

  test("expanded Seatbelt shell utilities preserve all write boundaries", async t => {
    const { root, base, grant } = await project(t);
    const excluded = join(root, "excluded");
    const protectedDir = join(root, "protected");
    const outside = join(base, "outside");
    await Promise.all([excluded, protectedDir, outside].map(dir => mkdir(dir)));
    grant.excludedPaths.push(excluded);
    grant.protectedPaths.push(protectedDir);
    const run = (script, operands = [], mode = "workspace-write") =>
      runSandbox({ ...shell, mode, grant, args: ["-c", script, "probe", ...operands] });
    const allowed = await run(`/bin/date +%Y-%m-%d &&
      /usr/bin/awk 'BEGIN {print 6 * 7}' &&
      /bin/mkdir output && /usr/bin/touch output/local &&
      /bin/cp output/local output/copied && /bin/mv output/copied output/moved &&
      /bin/rm output/moved && /usr/bin/mktemp "$TMPDIR/probe.XXXXXX"`);
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.match(allowed.stdout, /^\d{4}-\d{2}-\d{2}\n42\n/);
    assert.ok((await lstat(join(root, "output", "local"))).isFile());
    await writeFile(join(root, "source"), "workspace");
    for (const [dir, mode] of [
      [outside, "workspace-write"], [excluded, "workspace-write"], [protectedDir, "workspace-write"],
      [join(root, "output"), "read-only"],
    ]) {
      const target = join(dir, "sentinel");
      await writeFile(target, "keep me");
      for (const operation of ['/bin/rm "$1"', '/bin/mv source "$1"', '/bin/cp source "$1"']) {
        const denied = await run(operation, [target], mode);
        assert.notEqual(denied.code, 0, `${operation} unexpectedly succeeded for ${dir} (${mode})`);
        assert.equal(await readFile(target, "utf8"), "keep me");
        assert.equal(await readFile(join(root, "source"), "utf8"), "workspace");
      }
    }
  });

  test("workspace shell grants permit analysis while excluding private entries and protecting managed files", async t => {
    const { root, grant } = await project(t);
    const excluded = join(root, "private");
    const managed = join(root, "managed.txt");
    grant.excludedPaths.push(excluded);
    grant.protectedPaths.push(managed);
    await mkdir(excluded);
    await Promise.all([
      writeFile(join(excluded, "memo.txt"), "private"),
      writeFile(managed, "managed\n"),
      writeFile(join(root, "input.txt"), "Alpha\nBeta\n"),
    ]);

    const result = await runSandbox({ ...shell, grant, args: ["-c", "cat input.txt | wc -l > count.txt"] });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await readFile(join(root, "count.txt"), "utf8")).trim(), "2");
    assert.equal((await runSandbox({ ...shell, grant, args: ["-c", "cat managed.txt"] })).stdout, "managed\n");

    const events = [];
    const failed = await runSandbox({ ...shell, grant, args: ["-c", "cat private/memo.txt"],
      onEscalation: event => events.push(event) });
    assert.notEqual(failed.code, 0);
    assert.equal(failed.stdout, "");
    assert.deepEqual(events[0].grant.excludedPaths, [excluded]);
    assert.deepEqual(events[0].args, ["-c", "cat private/memo.txt"]);
    assert.notEqual((await runSandbox({ ...shell, grant, args: ["-c", "printf update > managed.txt"] })).code, 0);
    assert.equal(await readFile(managed, "utf8"), "managed\n");

    const input = join(root, "input.txt");
    await chmod(input, 0o600);
    const permissions = await runSandbox({ ...python, grant,
      args: ["-IB", "-c", "import os\nos.chmod('input.txt', 0o644)"] });
    assert.notEqual(permissions.code, 0);
    assert.equal((await lstat(input)).mode & 0o777, 0o600);
  });

  test("one-time file approval binds the exact action and keeps project protections", async t => {
    const { base, root, grant } = await project(t);
    const external = join(base, "export.txt");
    const managed = join(root, "managed.txt");
    grant.protectedPaths.push(managed);
    await writeFile(managed, "managed");
    const args = ["-c", 'printf export > "$1" && { printf update > managed.txt || :; }', "export", external];
    const options = { ...shell, grant, args, exception: { writePaths: [external, managed] } };
    await assert.rejects(runSandbox(options), /Explicit approval/);
    await assert.rejects(readFile(external), { code: "ENOENT" });

    let review;
    const result = await runSandbox({ ...options, approveOnce(action) {
      review = action;
      assert.ok(Object.isFrozen(action.args));
      assert.ok(Object.isFrozen(action.exception.writePaths[0]));
      assert.deepEqual(action.args, args);
      assert.equal(action.grant.rootIdentity, grant.rootIdentity);
      assert.deepEqual(action.exception.writePaths.map(entry => entry.path).sort(), [external, managed].sort());
      return true;
    } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(external, "utf8"), "export");
    assert.equal(await readFile(managed, "utf8"), "managed");
    assert.equal(review.command, "/bin/sh");
    assert.notEqual((await runSandbox({ ...shell, grant, args })).code, 0);
    assert.equal(await readFile(external, "utf8"), "export");
  });

  test("loopback outbound access requires one explicit approval per invocation", async t => {
    const { grant } = await project(t);
    let received = 0;
    const server = createServer(socket => {
      received++;
      socket.end("analysis");
    });
    t.after(() => server.close());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const args = ["-IB", "-c", `import socket
with socket.create_connection(('127.0.0.1', ${server.address().port}), timeout=2) as connection:
    print(connection.makefile('r').read())`];
    const options = { ...python, grant, args };
    assert.notEqual((await runSandbox(options)).code, 0);
    assert.equal(received, 0);
    const allowed = await runSandbox({ ...options, exception: { network: true }, approveOnce(action) {
      assert.equal(action.exception.network, true);
      assert.deepEqual(action.args, args);
      return true;
    } });
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.stdout.trim(), "analysis");
    assert.notEqual((await runSandbox(options)).code, 0);
    assert.equal(received, 1);
  });

  test("a cancelled approval and a changed project directory never launch the approved action", async t => {
    const { root, base, grant } = await project(t);
    const destination = join(base, "export.txt");
    const controller = new AbortController();
    const options = { ...shell, grant, exception: { writePaths: [destination] },
      args: ["-c", 'printf exported > "$1"', "export", destination] };
    await assert.rejects(runSandbox({ ...options, signal: controller.signal, approveOnce() {
      controller.abort();
      return new Promise(() => {});
    } }), { name: "AbortError" });

    await assert.rejects(runSandbox({ ...options, async approveOnce() {
      await rename(root, join(base, "previous-project"));
      await mkdir(root);
      return true;
    } }), /project directory changed/);
    await assert.rejects(runSandbox({ ...shell, grant, args: ["-c", "printf unexpected"] }), /project directory changed/);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
  });

  test("accepts bounded stdin and stops stdout and stderr at their combined byte limit", async t => {
    const { grant } = await project(t);
    const input = await runSandbox({ ...shell, grant, stdin: "input\n", args: ["-c", "cat"] });
    assert.equal(input.code, 0, input.stderr);
    assert.equal(input.stdout, "input\n");
    await assert.rejects(runSandbox({ ...shell, grant, stdin: "x".repeat(1024 * 1024 + 1) }), /Invalid sandbox input/);
    const result = await runSandbox({ ...python, grant, maxOutputBytes: 73,
      args: ["-IB", "-c", "import os\nos.write(1, b'a' * 40)\nos.write(2, b'b' * 40)"] });
    assert.equal(result.interrupted, "output-limit");
    assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), 73);
  });

  test("decoded subprocess output also respects the combined byte limit", async t => {
    const { grant } = await project(t);
    const result = await runSandbox({ ...python, grant, maxOutputBytes: 7,
      args: ["-IB", "-c", "import os\nos.write(1, b'ok')\nos.write(2, b'\\xff' * 3)"] });
    assert.equal(result.interrupted, "output-limit");
    assert.equal(result.stdout, "ok");
    assert.equal(result.stderr, "\ufffd");
    assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 7);
  });

  test("Seatbelt permits /usr/bin/sed in shell scripts while keeping writes confined to the workspace", async t => {
    const { root, base, grant } = await project(t);
    const inside = join(root, "notes.txt");
    const outside = join(base, "outside.txt");
    await writeFile(inside, "line1\nline2\nline3\n");
    await writeFile(outside, "original\n");

    const sliced = await runSandbox({ ...shell, grant, args: ["-c", "sed -n '1,2p' notes.txt"] });
    assert.equal(sliced.code, 0, sliced.stderr);
    assert.equal(sliced.stdout, "line1\nline2\n");

    const escaped = await runSandbox({ ...shell, grant, args: ["-c", 'sed -i "" "s/original/tampered/" "$1"', "probe", outside] });
    assert.notEqual(escaped.code, 0);
    assert.equal(await readFile(outside, "utf8"), "original\n");
  });
}
