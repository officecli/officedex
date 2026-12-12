import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSandbox } from "../../sandbox/src/run.mjs";
import { createScriptTools, scriptToolDefinitions } from "../src/script-tools.mjs";

const call = (runtime, script, callId = "call-1") => ({ name: "script_run", callId, args: { runtime, script } });
const receipt = result => JSON.parse(result.text);

async function project(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, "officedex-script-project-"));
  const external = await mkdtemp(join(base, "officedex-script-input-"));
  t.after(() => Promise.all([root, external].map(path => rm(path, { recursive: true, force: true }))));
  const stat = await lstat(root, { bigint: true });
  const excluded = join(root, "excluded.txt");
  const protectedFile = join(root, "protected.txt");
  const grant = {
    root, rootIdentity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
    excludedPaths: [excluded], protectedPaths: [protectedFile],
  };
  return { grant, root, external, excluded, protectedFile };
}

test("the model can select only one known interpreter and bounded inline source", async t => {
  const { grant } = await project(t);
  const tools = createScriptTools({ grant, run: () => assert.fail("Invalid calls cannot reach the runner") });
  const [definition] = scriptToolDefinitions;
  assert.equal(scriptToolDefinitions.length, 1);
  assert.equal(definition.name, "script_run");
  assert.deepEqual(definition.parameters.required, ["runtime", "script"]);
  assert.deepEqual(definition.parameters.properties.runtime.enum, ["shell", "node", "python"]);
  assert.match(definition.parameters.properties.runtime.description, /standard library only/i);
  assert.equal(definition.parameters.additionalProperties, false);
  const valid = call("node", "console.log(1)");
  const extraKeys = ["command", "args", "root", "cwd", "executable", "inputFile", "exception", "network", "timeoutMs", "mode"];
  for (const key of extraKeys) {
    await assert.rejects(tools.prepare({ ...valid, args: { ...valid.args, [key]: "unexpected" } }), /Invalid arguments/);
  }
  for (const request of [
    call("/usr/bin/python3", "print(1)"), call("node", " "), call("node", "\0"),
    call("node", "\uD800"), call("node", "a".repeat(8193)), call("node", "\u4e2d".repeat(2731)),
    { ...valid, args: ["node", "console.log(1)"] }, { ...valid, callId: "" },
    { ...valid, name: "script_publish" },
  ]) await assert.rejects(tools.prepare(request), /Invalid arguments/);
  for (const network of ["true", 1, null]) {
    assert.throws(() => createScriptTools({ grant, exception: { network } }), /Invalid trusted script exception/);
  }
  assert.throws(() => createScriptTools({ grant, exception: { network: false } }), /exception is empty/);
  assert.throws(() => createScriptTools({ grant, exception: Object.create({ network: true }) }), /exception is empty/);
  assert.throws(() => createScriptTools({ grant, exception: { writePaths: ["output.txt"] } }), /Invalid trusted script path/);
});

if (process.platform !== "darwin") {
  test("a platform without project sandbox support fails closed", async t => {
    const { grant } = await project(t);
    const tools = createScriptTools({ grant, run: () => assert.fail("No fallback interpreter") });
    await assert.rejects(tools.prepare(call("shell", "echo value")), /sandbox is unavailable/);
  });
} else {
  test("real Shell, Node 24 and Python sandbox process project data", async t => {
    const { grant, root, excluded, protectedFile } = await project(t);
    await Promise.all([
      writeFile(join(root, "input.txt"), "8\n"), writeFile(excluded, "private fixture"),
      writeFile(protectedFile, "original fixture"),
    ]);
    const dispatches = [];
    const tools = createScriptTools({ grant, run(options) {
      dispatches.push(options);
      return runSandbox(options);
    } });
    const requests = [
      ["shell", "read value < input.txt\nprintf '%s\\n' \"$((value + 1))\" > shell.txt"],
      ["node", "const fs = require('node:fs'); const value: number = Number(fs.readFileSync('input.txt')); fs.writeFileSync('node.txt', `${value + 2}\\n`)"],
      ["python", "from pathlib import Path\nPath('python.txt').write_text(f\"{int(Path('input.txt').read_text()) + 3}\\n\")"],
    ];
    // Runtime selection is independent of caller environment and every source is delivered as stdin.
    for (const [kind, source] of requests) {
      const action = await tools.prepare(call(kind, source, kind));
      const result = await tools.execute(action);
      assert.equal(result.failed, false, receipt(result).stderr);
      if (kind === "node") assert.ok(dispatches.at(-1).stdin.endsWith(`\n${source}`));
      else assert.equal(dispatches.at(-1).stdin, source);
      assert.equal(dispatches.at(-1).mode, "workspace-write");
      assert.equal(dispatches.at(-1).exception, undefined);
      assert.deepEqual(dispatches.at(-1).grant, grant);
    }
    assert.deepEqual(dispatches.map(item => item.args), [["-s"], ["--input-type=module-typescript", "-"], ["-IB", "-"]]);
    assert.equal(dispatches[0].command, await realpath("/bin/sh"));
    assert.equal(dispatches[1].command, await realpath(process.execPath));
    assert.equal(dispatches[1].electronNode, Boolean(process.versions.electron));
    assert.deepEqual(await Promise.all(["shell", "node", "python"].map(kind => readFile(join(root, `${kind}.txt`), "utf8"))),
      ["9\n", "10\n", "11\n"]);
    const deniedRead = receipt(await tools.execute(await tools.prepare(call("shell", "cat excluded.txt"))));
    const deniedWrite = receipt(await tools.execute(await tools.prepare(call("shell", "echo replacement > protected.txt"))));
    assert.notEqual(deniedRead.code, 0);
    assert.equal(deniedRead.stdout, "");
    assert.notEqual(deniedWrite.code, 0);
    assert.equal(await readFile(protectedFile, "utf8"), "original fixture");
  });

  test("Node 24 scripts support top-level await with both require and ESM import", async t => {
    const { grant, root } = await project(t);
    await writeFile(join(root, "data.json"), JSON.stringify({ patch: "7.41" }));
    const tools = createScriptTools({ grant });
    const cases = [
      [
        "hybrid-require-tla",
        "const fs = require('fs'); const data = require('./data.json'); const patch = await Promise.resolve(data.patch); fs.writeFileSync('hybrid.txt', `${patch}:${__dirname === process.cwd()}`);",
        "hybrid.txt",
        "7.41:true",
      ],
      [
        "esm-import-tla",
        "#!/usr/bin/env node\nimport fs from 'node:fs'; const raw: string = await Promise.resolve(fs.readFileSync('data.json', 'utf8')); fs.writeFileSync('esm.txt', JSON.parse(raw).patch);",
        "esm.txt",
        "7.41",
      ],
      [
        "shadow-require",
        "const require = () => 'custom'; process.stdout.write(await Promise.resolve(require()));",
        null,
        "custom",
      ],
    ];
    for (const [id, script, file, expected] of cases) {
      const action = await tools.prepare(call("node", script, id));
      const result = await tools.execute(action);
      assert.equal(result.failed, false, receipt(result).stderr);
      if (file) assert.equal(await readFile(join(root, file), "utf8"), expected);
      else assert.equal(receipt(result).stdout, expected);
    }
  });

  test("file exceptions require approval of exactly one prepared invocation", async t => {
    const { grant, external, excluded, protectedFile } = await project(t);
    const input = join(external, "input.txt");
    const output = join(external, "output.txt");
    await Promise.all([writeFile(input, "reviewed fixture"), writeFile(excluded, "excluded")]);
    const exception = { readPaths: [input], writePaths: [output] };
    const request = call("shell", `value=$(cat '${input}') && printf '%s' "$value" > '${output}'`);
    const tools = createScriptTools({ grant, exception });
    const action = await tools.prepare(request);
    assert.ok(Object.isFrozen(action.escalation.details));
    assert.ok(action.escalation.details.some(item => item.label === "Script source" && item.value === JSON.stringify(request.args.script)));
    assert.ok(action.escalation.details.some(item => item.label === "Project folder" && item.value === grant.root));
    assert.match(action.escalation.details.find(item => item.label === "Project access").value, /Read and write.*exclusions and write protections/);
    assert.match(action.escalation.details.find(item => item.label === "Runtime files").value, /Read-only access to "\/bin".*system files/);
    assert.ok(action.escalation.details.some(item => item.label === "Allow writing" && item.value === output));
    const recreated = await createScriptTools({ grant, exception }).prepare(request);
    assert.equal(recreated.escalation.identity, action.escalation.identity);
    const otherCall = await tools.prepare({ ...request, callId: "call-2" });
    assert.notEqual(otherCall.escalation.identity, action.escalation.identity);
    const otherScript = await tools.prepare(call("shell", `echo different > '${output}'`));
    assert.notEqual(otherScript.escalation.identity, action.escalation.identity);
    await assert.rejects(tools.execute(action, { approved: "yes" }), /Explicit approval/);
    await assert.rejects(tools.execute(recreated, { approved: true }), /unavailable or was already used/);
    await assert.rejects(readFile(output), { code: "ENOENT" });
    let validations = 0;
    const result = await tools.execute(action, { approved: true, validateGrant: () => { validations++; } });
    assert.equal(result.failed, false, receipt(result).stderr);
    assert.equal(validations, 2);
    assert.equal(await readFile(output, "utf8"), "reviewed fixture");
    await assert.rejects(tools.execute(action, { approved: true }), /unavailable or was already used/);
    await assert.rejects(tools.execute(otherCall), /Explicit approval/);
    await assert.rejects(createScriptTools({ grant, exception: { readPaths: [excluded] } }).prepare(request), /project file protections/);
    await assert.rejects(createScriptTools({ grant, exception: { writePaths: [protectedFile] } }).prepare(request), /project file protections/);
  });

  test("the trusted attachment binding preserves the 8192-byte source limit in each runtime", async t => {
    const { grant, external } = await project(t);
    const inputFile = join(external, "selected's input.txt");
    await writeFile(inputFile, "selected");
    const exception = { readPaths: [inputFile] };
    assert.throws(() => createScriptTools({ grant, inputFile, exception: { network: true } }), /must match a scoped file/);
    const tools = createScriptTools({ grant, exception, inputFile });
    for (const [runtime, script] of [
      ["shell", 'cat "$OFFICEDEX_INPUT_FILE"\n#'],
      ["node", 'process.stdout.write(require("node:fs").readFileSync(OFFICEDEX_INPUT_FILE));\n//'],
      ["python", 'from pathlib import Path\nprint(Path(OFFICEDEX_INPUT_FILE).read_text(), end="")\n#'],
    ]) {
      const source = script + "\u4e2d" + "x".repeat(8192 - Buffer.byteLength(script) - 3);
      assert.equal(Buffer.byteLength(source), 8192);
      await assert.rejects(tools.prepare(call(runtime, source + "x")), /Invalid arguments/);
      const action = await tools.prepare(call(runtime, source));
      assert.equal(action.escalation.details.find(item => item.label === "Script source").value, JSON.stringify(source));
      assert.match(action.escalation.details.find(item => item.label === "Input file binding").value, /OFFICEDEX_INPUT_FILE/);
      const result = await tools.execute(action, { approved: true });
      assert.equal(result.failed, false, receipt(result).stderr);
      assert.equal(receipt(result).stdout, "selected");
    }
  });

  test("an attachment approval whose serialized details exceed the cap fails closed", async t => {
    const { grant, external } = await project(t);
    const folder = join(external, "\u4e2d".repeat(72), "\u4e2d".repeat(72));
    await mkdir(folder, { recursive: true });
    const inputFile = join(folder, "input.txt");
    const paths = Array.from({ length: 16 }, (_, i) => join(folder, `output-${i}.txt`));
    await writeFile(inputFile, "selected");
    const tools = createScriptTools({ grant, inputFile, exception: { readPaths: [inputFile], writePaths: paths },
      run: () => assert.fail("Unreviewable source cannot reach the runner") });
    const source = "#" + "\u0001".repeat(8191);
    await assert.rejects(tools.prepare(call("shell", source)), /too large to review/);
  });

  test("outbound connections require explicit one-shot approval and preserve project protections", async t => {
    const { grant, excluded } = await project(t);
    await writeFile(excluded, "private fixture");
    let connections = 0;
    const server = createServer(socket => {
      connections++;
      socket.end("loopback fixture");
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const request = call("node", `
      const fs = require("node:fs");
      try {
        fs.readFileSync("excluded.txt");
        throw new Error("Excluded file was readable");
      } catch (error) {
        if (!["EPERM", "EACCES"].includes(error.code)) throw error;
      }
      const socket = require("node:net").createConnection(${server.address().port}, "127.0.0.1");
      socket.setTimeout(2000, () => socket.destroy(new Error("Connection timed out")));
      socket.on("data", chunk => process.stdout.write(chunk));
    `);
    const ordinary = createScriptTools({ grant });
    const plain = await ordinary.prepare(request);
    assert.equal(plain.escalation, undefined);
    assert.equal((await ordinary.execute(plain)).failed, true);
    const tools = createScriptTools({ grant, exception: { network: true } });
    const action = await tools.prepare(request);
    assert.match(action.escalation.text, /project write access.*outbound network connections once/);
    assert.match(action.escalation.details.find(detail => detail.label === "Project access").value, /Read and write/);
    assert.match(action.escalation.details.find(detail => detail.label === "Runtime files").value, /Read-only access/);
    assert.deepEqual(action.escalation.details.find(detail => detail.label === "Outbound network"), {
      label: "Outbound network", value: "Any reachable destination for this run. The script can send data it can read.",
    });
    await assert.rejects(tools.execute(action), /Explicit approval/);
    await assert.rejects(tools.execute(action, { approved: "true" }), /Explicit approval/);
    assert.equal(connections, 0);
    const result = await tools.execute(action, { approved: true });
    assert.equal(result.failed, false, receipt(result).stderr);
    assert.equal(receipt(result).stdout, "loopback fixture");
    await assert.rejects(tools.execute(action, { approved: true }), /already used/);
    await assert.rejects(tools.execute(await tools.prepare(request)), /Explicit approval/);
    assert.equal((await ordinary.execute(await ordinary.prepare(request))).failed, true);
    assert.equal(connections, 1);
  });

  test("review identity binds outbound scope and a runner cannot change it", async t => {
    const { grant, external } = await project(t);
    const path = join(external, "output.txt");
    const exception = { writePaths: [path] };
    const request = call("shell", `echo reviewed > '${path}'`);
    const fileOnly = await createScriptTools({ grant, exception }).prepare(request);
    const noNetwork = await createScriptTools({ grant, exception: { ...exception, network: false } }).prepare(request);
    const both = await createScriptTools({ grant, exception: { ...exception, network: true } }).prepare(request);
    assert.equal(noNetwork.escalation.identity, fileOnly.escalation.identity);
    assert.notEqual(both.escalation.identity, fileOnly.escalation.identity);
    assert.match(both.escalation.text, /project write access.*outbound network connections and access the listed files once/);
    assert.ok(both.escalation.details.some(detail => detail.label === "Allow writing" && detail.value === path));
    for (const network of [true, false]) {
      const tools = createScriptTools({ grant, exception: { ...exception, network }, run: options => runSandbox({
        ...options, exception: { ...options.exception, network: !network },
      }) });
      const action = await tools.prepare(request);
      await assert.rejects(tools.execute(action, { approved: true }), /invocation changed/);
      await assert.rejects(readFile(path), { code: "ENOENT" });
    }
  });

  test("an external file identity change invalidates approval", async t => {
    const { grant, external } = await project(t);
    const output = join(external, "output.txt");
    await writeFile(output, "reviewed");
    const tools = createScriptTools({ grant, exception: { writePaths: [output] } });
    const action = await tools.prepare(call("shell", `echo new > '${output}'`));
    await rename(output, join(external, "prior.txt"));
    await writeFile(output, "replacement");
    await assert.rejects(tools.execute(action, { approved: true }), /invocation changed/);
    assert.equal(await readFile(output, "utf8"), "replacement");
  });

  test("a change to the approved destination's parent invalidates approval", async t => {
    const { grant, external } = await project(t);
    const parent = join(external, "destination");
    const output = join(parent, "output.txt");
    await mkdir(parent);
    const tools = createScriptTools({ grant, exception: { writePaths: [output] } });
    const action = await tools.prepare(call("shell", `echo approved > '${output}'`));
    await rename(parent, join(external, "prior"));
    await mkdir(parent);
    await assert.rejects(tools.execute(action, { approved: true }), /invocation changed/);
    await assert.rejects(readFile(output), { code: "ENOENT" });
  });

  test("the sandbox must request the exact reviewed script and cannot consume approval twice", async t => {
    const { grant, external } = await project(t);
    const output = join(external, "output.txt");
    const request = call("shell", `echo reviewed > '${output}'`);
    for (const adjust of [
      options => ({ ...options, stdin: `echo different > '${output}'` }),
      options => ({ ...options, args: ["-s", "--"] }),
      options => ({ ...options, maxOutputBytes: 4096 }),
    ]) {
      const tools = createScriptTools({ grant, exception: { writePaths: [output] }, run: options => runSandbox(adjust(options)) });
      await assert.rejects(tools.execute(await tools.prepare(request), { approved: true }), /invocation changed/);
      await assert.rejects(readFile(output), { code: "ENOENT" });
    }
    const tools = createScriptTools({ grant, exception: { writePaths: [output] }, run: options => runSandbox({
      ...options, async approveOnce(action) {
        assert.equal(await options.approveOnce(action), true);
        assert.equal(await options.approveOnce(action), false);
        return true;
      },
    }) });
    const result = await tools.execute(await tools.prepare(request), { approved: true });
    assert.equal(result.failed, false, receipt(result).stderr);
  });

  test("changed grants and cancelled calls do not dispatch, and native output is bounded", async t => {
    const { grant } = await project(t);
    const tools = createScriptTools({ grant, run: () => assert.fail("Invalid calls cannot reach the runner") });
    const request = call("shell", "echo fixture");
    await assert.rejects(tools.execute(await tools.prepare(request), {
      validateGrant() { throw new Error("grant changed"); },
    }), /grant changed/);
    const action = await tools.prepare(request);
    const signal = AbortSignal.abort(new Error("cancelled"));
    await assert.rejects(tools.prepare(request, { signal }), /cancelled/);
    await assert.rejects(tools.execute(action, { signal }), /cancelled/);
    await assert.rejects(tools.execute(action), /already used/);
    const native = createScriptTools({ grant });
    const noisy = await native.prepare(call("node", "process.stdout.write('x'.repeat(40000)); process.stderr.write('y')"));
    const result = await native.execute(noisy);
    assert.equal(result.failed, true);
    const { stdout, stderr, interrupted } = receipt(result);
    assert.equal(interrupted, "output-limit");
    assert.equal(Buffer.byteLength(stdout) + Buffer.byteLength(stderr), 32_768);
    assert.match(stdout, /^x+$/);
  });

  test("a live script invocation observes cancellation", async t => {
    const { grant, root } = await project(t);
    const controller = new AbortController();
    const cancelled = new Error("script stopped");
    const started = join(root, "started.txt");
    const tools = createScriptTools({ grant, async run(options) {
      assert.equal(options.signal, controller.signal);
      const running = runSandbox(options);
      const outcome = running.then(result => ({ result }), error => ({ error }));
      const deadline = Date.now() + 3000;
      try {
        while (Date.now() < deadline) {
          const marker = await readFile(started, "utf8").catch(error => {
            if (error.code !== "ENOENT") throw error;
          });
          if (marker === "started") {
            controller.abort(cancelled);
            const { result, error } = await outcome;
            if (error) throw error;
            assert.equal(result.interrupted, "cancelled");
            return result;
          }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.fail("Script did not start");
      } finally {
        controller.abort(cancelled);
        await outcome;
      }
    } });
    const action = await tools.prepare(call("shell", "printf started > started.txt; /bin/sleep 15"));
    await assert.rejects(tools.execute(action, { signal: controller.signal }), error => error === cancelled);
  });
}
