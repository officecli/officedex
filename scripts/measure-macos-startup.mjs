import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { arch, release, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { createMacProcessProbe } from "./verify-running-engine.mjs";

const samplesRequired = 5;
const startupDeadlineMs = 15_000;
const shellUrl = "https://workspace.officedex.local/";
const nowEpochMs = () => performance.timeOrigin + performance.now();
const epochOf = row => Number(row.started) * 1000;
const timingNames = new Set(["desktop:entry", "desktop:ready", "host:spawn", "host:ready", "host:health",
  "host:health-error", "shell:load-start", "shell:dom-ready", "shell:load-finish"]);

export function summarize(values, thresholdMs) {
  const sorted = values.filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  const p95Ms = values.length === samplesRequired && sorted.length === samplesRequired
    ? sorted[Math.ceil(0.95 * sorted.length) - 1] : null;
  return {
    samples: sorted.length,
    thresholdMs,
    p95Ms,
    status: p95Ms === null ? "unmeasurable" : p95Ms < thresholdMs ? "pass" : "fail",
  };
}

function findDevTools(child, signal) {
  return new Promise((resolve, reject) => {
    let text = "";
    const finish = (error, endpoint) => {
      child.stderr.off("data", read);
      child.off("exit", exit).off("error", onError);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(endpoint);
    };
    const read = chunk => {
      text = (text + chunk.toString()).slice(-4096);
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\da-f-]+)\r?\n/.exec(text);
      if (match) finish(null, match[1]);
    };
    const exit = () => finish(new Error("OfficeDex quit before publishing its DevTools endpoint"));
    const onError = () => finish(new Error("Could not spawn the signed OfficeDex executable"));
    const abort = () => finish(new Error("OfficeDex did not publish its DevTools endpoint within the startup deadline"));
    child.stderr.on("data", read);
    child.once("exit", exit).once("error", onError);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function collectDesktopMarks(stdout, marks) {
  let pending = "";
  stdout.setEncoding("utf8").on("data", chunk => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop().slice(-4096);
    for (const line of lines) {
      if (!line.startsWith("officedex-startup ") || line.length > 4096) continue;
      try {
        const { name, epochMs, pid, status, requestedEpochMs } = JSON.parse(line.slice("officedex-startup ".length));
        if (!timingNames.has(name) || !Number.isFinite(epochMs) || marks[name]) continue;
        marks[name] = { epochMs,
          ...(Number.isInteger(pid) && pid > 0 && { pid }),
          ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }),
          ...(Number.isFinite(requestedEpochMs) && { requestedEpochMs }) };
      } catch {
        // Ignore other process output and malformed timing lines.
      }
    }
  });
}

async function shellPage(browser, timeout) {
  const deadline = performance.now() + timeout;
  // CDP can attach while an existing BrowserWindow still has an empty URL.
  do {
    const page = browser.contexts().flatMap(context => context.pages()).find(page => page.url() === shellUrl);
    if (page) return page;
    await delay(10);
  } while (browser.isConnected() && performance.now() < deadline);
  throw new Error("The OfficeDex window did not navigate to the Shell within the startup deadline");
}

async function interact(page, timeout) {
  const handle = await page.waitForFunction(() => {
    const mark = performance.getEntriesByName("officedex:shell-interactive", "mark")[0];
    return mark && { surface: mark.detail?.surface, markedEpochMs: performance.timeOrigin + mark.startTime };
  }, undefined, { timeout: timeout() });
  const { surface, markedEpochMs } = await handle.jsonValue();
  await handle.dispose();
  if (surface === "welcome") {
    const control = page.locator(".setup-overlay .setup-language select");
    const heading = page.locator(".setup-overlay h1");
    const before = await heading.textContent({ timeout: timeout() });
    const value = await control.inputValue({ timeout: timeout() });
    await control.selectOption(value === "en" ? "zh" : "en", { timeout: timeout() });
    await page.waitForFunction(previous => {
      const heading = document.querySelector(".setup-overlay h1");
      return heading?.textContent && heading.textContent !== previous;
    }, before, { timeout: timeout() });
  } else if (surface === "workspace") {
    await page.locator("#dx-sidebar [data-act=new-conversation]").click({ timeout: timeout() });
    await page.locator(".dx-home-composer [data-draft]:focus").waitFor({ state: "visible", timeout: timeout() });
  } else throw new Error("Unexpected startup surface");
  return { surface, markedEpochMs, confirmedEpochMs: nowEpochMs() };
}

async function collectRendererMarks(page) {
  return page.evaluate(() => performance.getEntriesByType("mark").filter(mark => [
    "officedex:shell-entry", "officedex:update-status-start", "officedex:update-status-finish",
    "officedex:update-status-error", "officedex:workspace-load-start", "officedex:workspace-load-finish",
    "officedex:shell-interactive",
  ].includes(mark.name)).map(mark => ({
    name: mark.name, epochMs: performance.timeOrigin + mark.startTime,
  })));
}

function captureTree(child, probe, executable, sample) {
  if (!child.pid) return [];
  const tree = probe.snapshot(child.pid);
  const app = tree?.find(row => row.pid === child.pid && row.executable === executable);
  if (!app) return [];
  sample.desktop = { pid: app.pid, started: app.started };
  // Desktop runs its Host as a direct child of the same signed executable.
  const hosts = tree.filter(row => row.ppid === app.pid && row.executable === executable);
  if (hosts.length === 1) sample.host = { pid: hosts[0].pid, started: hosts[0].started };
  return tree.filter(row => row.pid !== app.pid);
}

async function quit(child, exited, page, tree, probe, sample) {
  const waitForExit = async ms => await Promise.race([exited.then(() => true), delay(ms, false, { ref: false })]);
  if (page && !page.isClosed() && page.url() === shellUrl) {
    await Promise.race([page.evaluate(() => window.documents.window.close()).catch(() => {}), delay(500, undefined, { ref: false })]);
  }
  if (!await waitForExit(2_000)) {
    sample.forcedShutdown = true;
    child.kill("SIGTERM");
    if (!await waitForExit(1_000)) child.kill("SIGKILL");
  }
  await exited;
  for (const row of tree) {
    const current = probe.snapshot(row.pid)?.find(item => item.pid === row.pid);
    if (!current || current.started !== row.started || current.executable !== row.executable) continue;
    sample.forcedShutdown = true;
    try { process.kill(row.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

async function runSample(executable, probe, sample) {
  const profile = await mkdtemp(path.join(tmpdir(), "officedex-startup-"));
  const officeCliHome = path.join(profile, "officecli");
  await mkdir(officeCliHome, { mode: 0o700 });
  const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "TMPDIR"].flatMap(key =>
    process.env[key] ? [[key, process.env[key]]] : []));
  Object.assign(env, { OFFICEDEX_DEV_USER_DATA_DIR: profile, OFFICEDEX_DEV_OFFICECLI_HOME: officeCliHome,
    OFFICECLI_HOME: officeCliHome, OFFICEDEX_MEASURE_STARTUP: "1" });
  const deadline = performance.now() + startupDeadlineMs;
  const timeout = () => Math.max(1, deadline - performance.now());
  const signal = AbortSignal.timeout(startupDeadlineMs);
  let child, exited, browser, page, tree = [];
  sample.desktopMarks = {};
  try {
    sample.spawnCallEpochMs = nowEpochMs();
    child = spawn(executable, ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
      "--use-mock-keychain", `--user-data-dir=${profile}`], {
      cwd: profile, env, stdio: ["ignore", "pipe", "pipe"],
    });
    collectDesktopMarks(child.stdout, sample.desktopMarks);
    exited = new Promise(resolve => {
      child.once("exit", (code, signal) => { sample.exit = { code, signal }; resolve(); });
      child.once("error", () => resolve());
    });
    child.stderr.resume();
    const wsEndpoint = await findDevTools(child, signal);
    sample.devToolsEpochMs = nowEpochMs();
    browser = await chromium.connectOverCDP(wsEndpoint, { timeout: timeout() });
    page = await shellPage(browser, timeout());
    await page.waitForURL(shellUrl, { waitUntil: "commit", timeout: timeout() });
    sample.shellNavigationEpochMs = nowEpochMs();
    sample.interaction = await interact(page, timeout).catch(error => { sample.interactionError = error.name; });
  } catch (error) {
    sample.startupError = error.message.split("\n")[0];
  } finally {
    if (page?.url() === shellUrl && !page.isClosed()) {
      sample.rendererMarks = await Promise.race([
        collectRendererMarks(page).catch(() => undefined),
        delay(500, undefined, { ref: false }),
      ]);
    }
    // A fast shell must not close the Host before its in-process probe settles.
    while (sample.desktopMarks["host:ready"] && !sample.desktopMarks["host:health"] &&
           !sample.desktopMarks["host:health-error"] && !signal.aborted) await delay(10);
    if (child?.pid) {
      try { tree = captureTree(child, probe, executable, sample); }
      catch { sample.processProbeError = "Could not read the signed app process tree"; }
    }
    try {
      if (child) await quit(child, exited, page, tree, probe, sample);
    } finally {
      child?.stdout.destroy();
      child?.stderr.destroy();
      try { await browser?.close(); }
      finally { await rm(profile, { recursive: true, force: true }); }
    }
  }
  if (sample.desktop && sample.interaction) {
    sample.shellMs = sample.interaction.markedEpochMs - epochOf(sample.desktop);
    sample.shellConfirmedMs = sample.interaction.confirmedEpochMs - epochOf(sample.desktop);
  }
  const health = sample.desktopMarks["host:health"];
  if (sample.host && sample.desktopMarks["host:spawn"]?.pid === sample.host.pid && health) {
    sample.hostHealthResponseMs = health.epochMs - epochOf(sample.host);
    if (health.status === 200) sample.hostReadyMs = sample.hostHealthResponseMs;
  }
}

async function main() {
  const { values } = parseArgs({ options: { app: { type: "string" }, out: { type: "string" } } });
  if (!values.app || !values.out || path.extname(values.app) !== ".app") {
    throw new Error("Usage: node scripts/measure-macos-startup.mjs --app /path/OfficeDex.app --out /path/report.json");
  }
  if (process.platform !== "darwin" || arch() !== "arm64") throw new Error("Run this gate with native arm64 Node on macOS");
  const app = await realpath(values.app);
  const executable = await realpath(path.join(app, "Contents/MacOS/OfficeDex"));
  const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 30_000 }).trim();
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  if (run("/usr/bin/lipo", ["-archs", executable]) !== "arm64") throw new Error("Expected an arm64 release executable");
  const signature = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", app], { encoding: "utf8", timeout: 30_000 });
  const team = /^TeamIdentifier=(.+)$/m.exec(signature.stderr)?.[1];
  const cdHash = /^CDHash=([0-9a-f]+)$/m.exec(signature.stderr)?.[1];
  if (signature.status !== 0 || !team || team === "not set" || !cdHash ||
      !/^Authority=Developer ID Application:/m.test(signature.stderr)) throw new Error("Expected a Developer ID signature");
  const report = {
    artifact: { app, team, cdHash,
      version: run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(app, "Contents/Info.plist")]) },
    machine: { model: run("/usr/sbin/sysctl", ["-n", "hw.model"]), arch: arch(), kernel: release(), node: process.version },
    method: {
      runs: samplesRequired, startupDeadlineMs,
      cold: "Five sequential new processes and fresh temporary profiles. macOS disk caches left in their natural state.",
      clock: "Kernel process start (proc_pidinfo) to local monotonic clock projected onto epoch milliseconds.",
      shell: "Native signed app and Chromium mock keychain. The Shell records the mark after a real control passes hit testing over two animation frames. A later input over loopback CDP must open the New popover or change the welcome heading; input confirmation is recorded separately.",
      host: "Actual direct child process start to receipt of authenticated GET /v1/health response headers in the Desktop process. The probe starts on Host ready IPC, independently of Shell navigation.",
      percentile: "Nearest rank ceil(0.95 * 5), the slowest sample. Each metric requires five valid samples.",
    },
    samples: [],
  };
  await writeFile(values.out, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const probe = createMacProcessProbe();
  try {
    for (let i = 1; i <= samplesRequired; i++) {
      const sample = { run: i };
      await runSample(executable, probe, sample);
      report.samples.push(sample);
      await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
      console.log(`Run ${i}: Shell ${sample.shellMs?.toFixed(1) ?? "unmeasurable"} ms, /v1/health ${sample.desktopMarks["host:health"]?.status ?? "unobserved"}`);
    }
  } finally {
    probe.close();
  }
  report.summary = {
    shell: summarize(report.samples.map(sample => sample.shellMs), 1500),
    host: summarize(report.samples.map(sample => sample.hostReadyMs), 1000),
  };
  await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report.summary, null, 2));
  if (Object.values(report.summary).some(metric => metric.status !== "pass") ||
      report.samples.some(sample => sample.forcedShutdown || sample.exit?.code !== 0)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
