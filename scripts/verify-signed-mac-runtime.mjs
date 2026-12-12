import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { _electron } from "playwright";
import { kitVersion } from "./stage-v2-resources.mjs";
import { verifyRunningEngine } from "./verify-running-engine.mjs";

const { values } = parseArgs({ options: {
  app: { type: "string" }, version: { type: "string" }, out: { type: "string" },
} });
assert.ok(process.platform === "darwin" && values.app && values.version && values.out,
  "Usage on macOS: node scripts/verify-signed-mac-runtime.mjs --app <bundle> --version <version> --out <report>");

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const bundle = await realpath(values.app);
const resources = path.join(bundle, "Contents/Resources");
const executable = path.join(bundle, "Contents/MacOS/OfficeDex");
const { officecliV2Version, officecliV2SourceRevision } =
  JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { timeout: 30_000, stdio: "pipe" });
const [officecliSHA256, kitSHA256, composeWorkerSHA256] = await Promise.all(
  ["officecli/officecli", "offline-kit/offline-kit-runtime", "offline-kit/compose-worker"]
    .map(file => sha256(path.join(resources, file))),
);
const work = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-signed-smoke-")));
const profile = path.join(work, "profile");
const isolatedHome = path.join(work, "home");
let app;
let stage = "launch packaged app";
try {
  await Promise.all([mkdir(profile), mkdir(isolatedHome)]);
  app = await _electron.launch({
    executablePath: executable, cwd: work, args: ["--use-mock-keychain"], timeout: 45_000,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
      HOME: isolatedHome, CFFIXED_USER_HOME: isolatedHome,
      OFFICEDEX_DEV_USER_DATA_DIR: profile,
      OFFICEDEX_UPDATE_MANIFEST_URL: "https://127.0.0.1:1/manifest.json",
    },
  });
  const appInfo = await app.evaluate(({ app }) => ({
    packaged: app.isPackaged, version: app.getVersion(), userData: app.getPath("userData"),
  }));
  assert.deepEqual(appInfo, { packaged: true, version: values.version, userData: profile });

  stage = "open the bundled demo with packaged Kit";
  const page = await app.firstWindow({ timeout: 30_000 });
  await page.waitForURL("https://workspace.officedex.local/", { timeout: 30_000 });
  const { origin, token } = await page.evaluate(() => window.documents.connection());
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(typeof token === "string" && token.length > 0, "Expected authenticated Host connection");
  const opened = await page.evaluate(() => window.documents.editor.openDemo());
  assert.equal(opened.suite, "presentation", "The packaged Kit must open the bundled demo");

  stage = "observe packaged Kit and OfficeCLI children";
  let status = null;
  let pollingDone = false;
  let pollController;
  let statusLoop;
  let report;
  try {
    report = await verifyRunningEngine({
      appPath: bundle, pid: app.process().pid, settingsPath: path.join(profile, "v2/settings.json"),
      expectedVersion: values.version, officecliVersion: officecliV2Version, officecliSHA256,
      kitVersion, kitEdition: "commercial", kitSHA256, composeWorkerSHA256, timeoutMs: 20_000, pollMs: 5,
      onPolling() {
        // Repeatedly trigger normal Host status checks until observeEngines captures the transient
        // `officecli --version` child process, avoiding false timeouts if a single run exits between
        // two 5 ms snapshots (R71 P2-5).
        pollController = new AbortController();
        statusLoop = (async () => {
          while (!pollingDone) {
            try {
              const response = await fetch(`${origin}/v1/runtime/officecli/status?refresh=1`, {
                headers: { authorization: `Bearer ${token}` },
                redirect: "error",
                signal: AbortSignal.timeout(10_000),
              });
              if (response.ok) {
                status = await response.json();
              }
            } catch {
              if (pollingDone) break;
            }
            if (pollingDone) break;
            await new Promise(resolve => {
              const timer = setTimeout(resolve, 25);
              pollController.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
          }
        })();
      },
    });
  } finally {
    pollingDone = true;
    pollController?.abort();
    await statusLoop;
  }
  const runtime = status;
  if (runtime?.source !== "bundled" || runtime.version !== officecliV2Version || runtime.commit !== officecliV2SourceRevision) {
    throw new Error("The packaged Host did not report the pinned bundled OfficeCLI");
  }
  function describeProcess({ pid, ppid, started, executable: file }) {
    return { pid, ppid, started, executable: path.relative(bundle, file) };
  }
  const evidence = {
    result: report.result, checkedAt: report.checkedAt, appVersion: report.appVersion, arch: process.arch,
    app: describeProcess(report.app), appSHA256: report.appSHA256,
    officecliSourceRevision: runtime.commit,
    runtimes: Object.fromEntries(Object.entries(report.runtimes).map(([name, engine]) => [name, {
      executable: path.relative(bundle, engine.executable), sha256: engine.sha256, version: engine.version,
      reportedVersion: engine.reportedVersion,
      processes: engine.processes.map(describeProcess),
    }])),
    composeWorker: { executable: path.relative(bundle, report.composeWorker.executable), sha256: report.composeWorker.sha256 },
  };
  await writeFile(values.out, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  console.log(`Verified packaged ${process.arch} Kit and OfficeCLI processes.`);
} catch (error) {
  console.error(`Signed macOS runtime smoke failed (${stage}): ${error.message}`);
  process.exitCode = 1;
} finally {
  try { await app?.close(); }
  finally { await rm(work, { recursive: true, force: true }); }
}
