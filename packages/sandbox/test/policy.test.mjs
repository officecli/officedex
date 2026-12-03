import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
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

test("Windows policies preserve argv and require the packaged native runner", () => {
  const policy = { workspace: "C:\\Project A", scratch: "D:\\private", runtime: "C:\\runtime",
    command: "C:\\runtime\\node.exe", args: ["-e", "process.exit(0)"] };
  for (const mode of ["read-only", "workspace-write", "danger-full-access"]) {
    const [helper, args] = invocation("win32", { ...policy, mode });
    assert.match(helper, /officedex-sandbox\.exe$/);
    assert.deepEqual(args, [mode, policy.workspace, policy.scratch, policy.runtime, policy.command, ...policy.args]);
  }
  assert.throws(() => invocation("win32", { ...policy, mode: "unknown" }));
  assert.throws(() => invocation("other", { ...policy, mode: "workspace-write" }));
});

if (process.platform === "darwin") {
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
    const pid = Number(await readFile(join(workspace, "child"), "utf8"));
    assert.ok(pid > 1);
    for (let i = 0; i < 40; i++) {
      try { process.kill(pid, 0); }
      catch (error) { assert.equal(error.code, "ESRCH"); return; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("child survived sandbox timeout");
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
