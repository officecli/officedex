import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { stageApp } from "./pack-v2-app.mjs";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const remove = process.versions.electron ? require("original-fs").promises.rm : rm;
const script = fileURLToPath(new URL("./pack-v2-app.mjs", import.meta.url));
const rg = process.platform === "win32" ? "rg.exe" : "rg";
const workerPath = "packages/harness-tools/src/authorized-fs.mjs";

async function temporary(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "officedex-v2-app-")));
  t.after(() => remove(folder, { recursive: true, force: true }));
  return folder;
}

async function verifyHost(t, app, root) {
  const token = randomBytes(32).toString("hex");
  const data = join(root, "data");
  const child = fork(join(app, "apps/host/main.mjs"), [], {
    cwd: root, execArgv: ["--no-experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const ready = Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(6000) }),
    exited.then(([code]) => { throw new Error(`Staged Host exited early (${code})`); }),
  ]);
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData: data });
  const [response] = await ready;
  assert.equal(response.type, "host:ready");
  const files = `http://127.0.0.1:${response.port}/v1/files`;
  const file = await fetch(files, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "slides" }),
  });
  assert.equal(file.status, 201);
  assert.match((await file.json()).name, /\.pptx$/i);
  child.disconnect();
  assert.deepEqual(await exited, [0, null]);
}

async function verifySearch(app, root, confined = false) {
  const searchUrl = pathToFileURL(join(app, "packages/harness-tools/src/workspace-search.mjs")).href;
  const workerUrl = pathToFileURL(join(app, workerPath)).href;
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", npm_config_arch: "ignored-for-staged-target" };
  const { stdout } = await exec(process.execPath, ["--no-experimental-strip-types", "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { createWorkspaceSearch } from ${JSON.stringify(searchUrl)};
    import { createAuthorizedFs } from ${JSON.stringify(workerUrl)};
    const root = ${JSON.stringify(root)};
    const fs = ${confined} ? await createAuthorizedFs({ roots: [{ id: "project", path: root }] }) : {
      list: async () => ({ entries: [{ name: "example.txt", type: "file" }], truncated: false }),
      read: async () => ({ content: "staged ripgrep", bytes: 14 }),
    };
    const result = await createWorkspaceSearch({ fs, rootId: "project" })({ query: "ripgrep" });
    assert.deepEqual(result.matches, [{ path: "example.txt", line: 1, text: "staged ripgrep" }]);
    console.log("staged search works");
  `], { cwd: root, env, timeout: 15000 });
  assert.equal(stdout.trim(), "staged search works");
}

test("stages a relocatable app that boots the Host with TypeScript stripping disabled", { timeout: 30000 }, async t => {
  const root = await temporary(t);
  const app = await stageApp(join(root, "app stage"), { version: "2.0.0-rc.1" });
  const pkg = JSON.parse(await readFile(join(app, "package.json"), "utf8"));
  assert.equal(pkg.name, "officedex");
  assert.equal(pkg.productName, "OfficeDex");
  assert.equal(pkg.main, "apps/desktop/main.mjs");
  assert.equal(pkg.version, "2.0.0-rc.1");
  await Promise.all([
    pkg.main, "apps/desktop/preload.cjs", "apps/host/main.mjs",
    "apps/editor/index.html", "apps/editor/mount.mjs", "apps/editor/svg-slide-host.mjs", "apps/editor/print.css",
    "scripts/embedded-frame-clock.mjs", "apps/host/assets/blank.pptx",
    "apps/shell/dist/officedex-logo.png", "apps/shell/dist/sdk-sheet/index.js",
    "packages/contracts/src/editor-bridge.mjs",
    "packages/contracts/src/preview-image-validator.mjs",
    "packages/harness-tools/src/officecli-asset-reader.mjs",
    workerPath, `vendor/ripgrep/${rg}`,
  ].map(file => access(join(app, file))));
  const blank = await readFile(join(app, "apps/host/assets/blank.pptx"));
  assert.equal(createHash("sha256").update(blank).digest("hex"),
    "e71d4384c481aeb8fc7ff63cd81ba30fc31f0757dc50aed741ccf3763ff1b8a1");
  for (const browserModule of [
    "apps/editor/mount.mjs",
    "apps/editor/sheet-live-stage.mjs",
    "apps/editor/word-live-stage.mjs",
    "apps/editor/svg-slide-host.mjs",
    "apps/editor/sheet-workbook-executor.mjs",
    "apps/editor/print-pages.mjs",
    "apps/editor/frame-clock.mjs",
    "scripts/embedded-frame-clock.mjs",
    "packages/contracts/src/preview-image-validator.mjs",
  ]) {
    const content = await readFile(join(app, browserModule), "utf8");
    assert.doesNotMatch(
      content,
      /from\s*["']node:|__officedexCreateRequire/,
      `staged browser module ${browserModule} must not contain Node banners or node: imports`,
    );
  }
  const index = await readFile(join(app, "apps/shell/dist/index.html"), "utf8");
  const entry = /src="(\.\/assets\/[^"]+\.js)"/.exec(index)?.[1];
  assert.ok(entry);
  await access(join(app, "apps/shell/dist", entry));
  for (const path of ["node_modules", "skills", "build", "apps/desktop/test", "packages/contracts/src/editor-bridge.ts"]) {
    await assert.rejects(access(join(app, path)), { code: "ENOENT" });
  }
  const notices = await readFile(join(app, "BUNDLED_DEPENDENCY_LICENSES.txt"), "utf8");
  assert.match(notices, /ws@/);
  assert.match(notices, /@modelcontextprotocol\/client@/);
  assert.match(notices, /^react@.* \(MIT\)$/m);
  assert.match(notices, /^lucide-react@.* \(ISC\)$/m);
  const inventory = JSON.parse(await readFile(join(app, "BUNDLED_DEPENDENCY_LICENSES.json"), "utf8"));
  assert.ok(inventory.some(entry => entry.name === "@shimo/sdk-sheet"));

  await verifyHost(t, app, root);
  const workspace = join(root, "search");
  await mkdir(workspace);
  await writeFile(join(workspace, "example.txt"), "staged ripgrep");
  await verifySearch(app, workspace, process.platform === "darwin");

  if (process.versions.electron) {
    const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
    const { createPackageWithOptions } = packaging("@electron/asar");
    const archive = join(root, "app.asar");
    await createPackageWithOptions(app, archive, { unpack: `{**/${workerPath},**/vendor/ripgrep/**}` });
    await verifyHost(t, archive, root);
    await verifySearch(archive, workspace, process.platform === "darwin");
  }
});

test("CLI accepts an empty destination and refuses to replace a staged app", { timeout: 15000 }, async t => {
  const root = await temporary(t);
  const destination = join(root, "stage");
  await mkdir(destination);
  await assert.rejects(stageApp(destination, { version: "bad-version" }), /semantic version/);
  const run = () => exec(process.execPath, [script, destination, "--version", "2.0.0"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 10000,
  });
  assert.equal((await run()).stdout.trim(), destination);
  const before = await readdir(destination);
  await assert.rejects(run(), /destination must be absent or empty/);
  assert.deepEqual(await readdir(destination), before);
  assert.deepEqual(await readdir(root), ["stage"]);
});
