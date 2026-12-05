#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { expect } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { _electron } from "playwright";

const execute = promisify(execFile);
const shellUrl = "https://workspace.officedex.local/";
const suites = { docx: "document", xlsx: "sheet", pptx: "presentation" };
const fixtureDirectory = fileURLToPath(new URL("../e2e/fixtures/qa26/", import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const documentPart = "word/document.xml";
const sheetPart = "xl/worksheets/sheet1.xml";
const slidePart = "ppt/slides/slide1.xml";
const tabSelector = ".dx-file-tab";
const intervalMs = 500;
const settleMs = 15_000;
const processTimeoutMs = 15_000;

async function bounded(promise, timeoutMs, label) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => { throw new Error(`${label} timed out`); }),
    ]);
  } finally {
    timer.abort();
  }
}

export function parseProcessTable(text) {
  return text.split("\n").flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    if (!fields) return [];
    const [, pid, parent, group, rss, startedAt, command] = fields;
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), rssKiB: Number(rss),
      startedAt, command }];
  });
}

const identity = row => `${row.pid}:${row.startedAt}`;
function roleOf({ pid, command }, rootPid) {
  if (pid === rootPid) return "desktop";
  if (/\/apps\/host\/main\.mjs(?:\s|$)/.test(command)) return "host";
  if (/(?:^|\/)offline-kit-runtime(?:\s|$)/.test(command)) return "kit";
  if (/(?:^|\/)compose-worker(?:\s|$)/.test(command)) return "compose-worker";
  if (/(?:^|\/)officecli(?:\s|$)/.test(command)) return "officecli";
  if (/\b(?:sandbox-exec|sandbox-runner)\b/.test(command)) return "sandbox";
  if (command.includes("--type=renderer")) return "renderer";
  if (command.includes("--type=gpu-process")) return "gpu";
  return "other";
}

export class OwnedProcessTree {
  constructor(root) {
    this.root = root;
    this.observed = new Map();
    this.groups = new Set();
  }

  update(rows) {
    const live = new Map();
    for (let changed = true; changed;) {
      changed = false;
      for (const row of rows) {
        const key = identity(row);
        const previous = this.observed.get(key);
        if (live.has(row.pid)) continue;
        if (key !== identity(this.root) && !previous &&
            !live.has(row.parent) && !this.groups.has(row.group)) continue;
        const detected = roleOf(row, this.root.pid);
        // macOS can drop argv before the process disappears from ps.
        const owned = { ...row, role: detected === "other" ? previous?.role ?? detected : detected };
        delete owned.command;
        live.set(row.pid, owned);
        this.observed.set(key, owned);
        if (row.group === row.pid) this.groups.add(row.group);
        changed = true;
      }
    }
    // A vanished group ID can be reused. Only follow it while it has live members.
    this.groups = new Set([...live.values()].map(row => row.group).filter(group => this.groups.has(group)));
    return [...live.values()];
  }
}

async function processTable() {
  const { stdout } = await execute("/bin/ps", ["-ww", "-axo", "pid=,ppid=,pgid=,rss=,lstart=,command="],
    { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
  const records = parseProcessTable(stdout);
  assert(records.some(record => record.pid === process.pid), "Cannot read process table");
  return records;
}

export function summarizeRss(samples) {
  const idle = samples.filter(sample => sample.phase === "settled").map(sample => sample.totalKiB);
  const closing = samples.filter(sample => sample.phase === "closing").map(sample => sample.totalKiB);
  const loaded = samples.filter(sample => sample.phase === "loaded").map(sample => sample.totalKiB);
  const opening = samples.filter(sample => sample.phase === "opening").map(sample => sample.totalKiB);
  if (!idle.length || !loaded.length) return null;
  const peakKiB = Math.max(...opening, ...loaded, ...closing);
  const tail = idle.slice(-5).sort((a, b) => a - b);
  const settledKiB = tail[Math.floor(tail.length / 2)];
  return { peakKiB, overallPeakKiB: Math.max(peakKiB, ...idle), settledKiB, recoveredKiB: peakKiB - settledKiB,
    settledSpanKiB: tail.at(-1) - tail[0], settledSamples: tail.length };
}

function xml(bytes, part) {
  const data = unzipSync(bytes)[part];
  assert(data, `Missing OOXML part ${part}`);
  return strFromU8(data);
}

export function verifySavedDocument(bytes, { kind, marker, previous }) {
  if (kind === "xlsx") {
    const worksheet = xml(bytes, sheetPart);
    const cell = worksheet.match(/<c\b[^>]*\br="B2"[^>]*>([\s\S]*?)<\/c>/)?.[1];
    assert.equal(cell?.match(/<v>([^<]*)<\/v>/)?.[1], String(marker), "Wrong value at Sheet1!B2");
    assert.match(worksheet, /<f(?:\s[^>]*)?>SUM\(B2:B3\)<\/f>/, "Workbook formula was lost");
    return;
  }
  const part = xml(bytes, kind === "docx" ? documentPart : slidePart);
  const contents = kind === "docx"
    ? [...part.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(match => match[1]).join("")
    : part;
  assert(contents.includes(marker), `Expected ${kind} edit is absent`);
  if (kind === "docx") assert(!contents.includes(previous), "Replaced Word text is still present");
  if (kind === "pptx") {
    assert(contents.includes("Shortcut save body."), "Original slide content was lost");
    if (previous) assert(contents.includes(previous), "Previous slide edit was lost");
  }
}

async function stageDocuments(directory) {
  const originals = Object.fromEntries(await Promise.all(Object.keys(suites).map(async kind =>
    [kind, await readFile(path.join(fixtureDirectory, `original.${kind}`))])));
  return Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const number = i + 1;
    const kind = Object.keys(suites)[i % 3];
    const name = `stability-${String(number).padStart(2, "0")}.${kind}`;
    const file = path.join(directory, name);
    let bytes = originals[kind];
    let previous;
    if (kind === "docx") {
      const archive = unzipSync(bytes);
      const source = strFromU8(archive[documentPart]);
      const blank = "<w:t></w:t>";
      assert(source.includes(blank), "Word fixture does not contain the expected editable run");
      previous = `P308DOC${number}BASE`;
      archive[documentPart] = strToU8(source.replace(blank, `<w:t>${previous}</w:t>`));
      bytes = zipSync(archive);
    }
    await writeFile(file, bytes, { flag: "wx" });
    return { number, kind, name, file, previous };
  }));
}

async function verifyCandidate(dist) {
  assert.equal(process.platform, "darwin", "Run the measured workload on macOS");
  assert.equal(process.arch, "arm64", "Use native arm64 Node on Apple Silicon");
  const bundle = await realpath(path.join(dist, "mac-arm64", "OfficeDex.app"));
  const executable = path.join(bundle, "Contents/MacOS/OfficeDex");
  await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { timeout: 60_000 });
  const arch = await execute("/usr/bin/lipo", ["-archs", executable], { timeout: 5_000 });
  assert.equal(arch.stdout.trim(), "arm64");
  const { stdout: version } = await execute("/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(bundle, "Contents/Info.plist")],
    { timeout: 5_000 });
  return { bundle, executable, version: version.trim(), arch: "arm64", platform: "darwin" };
}

async function waitForEditor(page, doc) {
  const iframe = page.locator(`iframe[title="${doc.name}"]`);
  await expect(iframe).toBeVisible({ timeout: 30_000 });
  const ready = iframe.contentFrame().locator(`html[data-ready="${suites[doc.kind]}"]`);
  const sessionId = await ready.evaluate(() => new URL(location.href).searchParams.get("session"), undefined,
    { timeout: 30_000 });
  assert(sessionId, `Missing Kit session for ${doc.name}`);
  return sessionId;
}

async function activeFileId(page) {
  const id = await page.locator('[data-act="open-tab"][aria-selected="true"]').getAttribute("data-id");
  assert.match(id ?? "", /^[\w.-]+$/, "Missing safe active file ID");
  return id;
}

async function editAndSave(page, doc, cycle, sessionId, fileId) {
  const marker = doc.kind === "xlsx" ? cycle * 100 + doc.number : `P308${doc.kind.toUpperCase()}${doc.number}PASS${cycle}`;
  const operation = {
    docx: { tool: "word.replaceExact", args: { find: doc.previous, text: marker } },
    xlsx: { tool: "sheet.setData", args: { row: 1, column: 1, data: [[{ value: marker }]] } },
    pptx: { tool: "presentation.addTextBox", args: { slide: 0, text: marker } },
  }[doc.kind];
  const before = hash(await readFile(doc.file));
  const receipt = await page.evaluate(({ sessionId, operation }) => window.documents.editor.command(sessionId, {
    method: "agent.exec", callId: crypto.randomUUID(), ...operation,
  }), { sessionId, operation });
  assert.equal(receipt?.noChanges, false, `${doc.name} edit was not confirmed: ${JSON.stringify(receipt)}`);
  await expect(page.locator(`[data-act="save"][data-id="${fileId}"]`)).toHaveAttribute("data-status", "unsaved");
  await page.locator(`[data-act="save"][data-id="${fileId}"]`).click();
  await expect(page.locator(`[data-act="save"][data-id="${fileId}"]`)).toHaveAttribute("data-status", "saved");
  const saved = await readFile(doc.file);
  const after = hash(saved);
  assert.notEqual(after, before, `${doc.name} did not change`);
  verifySavedDocument(saved, { ...doc, marker });
  doc.previous = marker;
  return { name: doc.name, kind: doc.kind, marker, sessionId, sha256: after };
}

async function healthy(page) {
  const { origin, token } = await page.evaluate(() => window.documents.connection());
  const url = new URL(origin);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1");
  const response = await fetch(new URL("/v1/files", url), {
    headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200, "Packaged Host library request failed");
  await response.body?.cancel();
}

async function run(candidate, reportPath, rounds, keepData) {
  // Reserve the report before launching so reruns cannot overwrite evidence.
  await writeFile(reportPath, JSON.stringify({ status: "running", candidate }) + "\n", { flag: "wx", mode: 0o600 });
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-p308-tabs-")));
  const userData = path.join(profile, "data");
  const crashLog = path.join(profile, "crashes.jsonl");
  const started = performance.now();
  const samples = [];
  const report = { status: "running", candidate, rounds, totalDocuments: 20, intervalMs, settleMs,
    dataDirectory: keepData ? profile : null,
    rssMethod: "sum of sampled KiB across owned processes; settled value is the median of the final five samples",
    cycles: [], samples, crashes: [], errors: [], startedAt: new Date().toISOString() };
  let app, child, tree, live = [], sampling, timer, requestedQuit = false, quitTime, exit;
  let phase = "launch", cycle = 0;
  const longLived = new Map();
  async function sample() {
    if (!tree) return;
    if (sampling) return sampling;
    const location = { cycle, phase };
    sampling = processTable().then(rows => {
      live = tree.update(rows);
      for (const role of ["host", "kit"]) {
        for (const row of live.filter(row => row.role === role)) {
          if (!longLived.has(role)) longLived.set(role, row);
        }
        if (!requestedQuit && longLived.has(role)) {
          const original = longLived.get(role);
          if (!live.some(row => identity(row) === identity(original)) &&
              !report.crashes.some(event => event.event === "owned engine exited early" && event.role === role)) {
            report.crashes.push({ event: "owned engine exited early", role, pid: original.pid, ...location });
          }
        }
      }
      samples.push({ ...location, elapsedMs: Math.round(performance.now() - started),
        totalKiB: live.reduce((total, row) => total + row.rssKiB, 0), processes: live });
    }).finally(() => { sampling = undefined; });
    return sampling;
  }
  async function idle(label, duration) {
    phase = label;
    await sample();
    await delay(duration);
    await sample();
  }
  let step = "prepare";
  try {
    const directory = path.join(profile, "documents");
    for (const dir of [directory, userData, path.join(profile, "officecli"), path.join(profile, "tmp")]) await mkdir(dir);
    const docs = await stageDocuments(directory);
    step = "launch signed app";
    app = await _electron.launch({ executablePath: candidate.executable, cwd: profile, timeout: 30_000,
      args: ["--use-mock-keychain", `--user-data-dir=${userData}`],
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TMPDIR: path.join(profile, "tmp"),
        OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICEDEX_DEV_OFFICECLI_HOME: path.join(profile, "officecli"),
        OFFICECLI_HOME: path.join(profile, "officecli"), OFFICECLI_SKIP_UPDATE_CHECK: "1" } });
    child = app.process();
    child.once("exit", (code, signal) => { exit = { code, signal, requested: requestedQuit }; });
    const parent = (await processTable()).find(row => row.pid === child.pid);
    assert(parent, "Packaged desktop process disappeared at launch");
    tree = new OwnedProcessTree(parent);
    await sample();
    timer = setInterval(() => void sample().catch(error => {
      if (!report.errors.some(entry => entry.step === "RSS sample")) report.errors.push({ step: "RSS sample", message: error.message });
    }), intervalMs);
    assert.deepEqual(await app.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule("node:fs");
      const record = (event, details) => fs.appendFileSync(file, JSON.stringify({
        event, reason: details.reason, code: details.exitCode, type: details.type, at: Date.now(),
      }) + "\n", { mode: 0o600 });
      app.on("render-process-gone", (_event, _contents, details) => record("renderer", details));
      app.on("child-process-gone", (_event, details) => record("child", details));
      return { packaged: app.isPackaged, userData: app.getPath("userData"), sessionData: app.getPath("sessionData"),
        executable: fs.realpathSync(process.execPath), cwd: fs.realpathSync(process.cwd()) };
    }, crashLog), { packaged: true, userData, sessionData: userData, executable: candidate.executable, cwd: profile },
    "Unexpected application or profile");
    const page = await app.firstWindow({ timeout: 30_000 });
    page.setDefaultTimeout(25_000);
    page.on("crash", () => { report.crashes.push({ event: "playwright page crash" }); });
    page.on("dialog", async dialog => {
      report.errors.push({ step, message: `Unexpected ${dialog.type()} dialog` });
      await dialog.dismiss().catch(() => {});
    });
    await page.waitForURL(shellUrl);
    await page.locator("#dx-sidebar").waitFor();
    const notice = page.locator(".shell-usage-notice button").first();
    if (await notice.isVisible()) await notice.click();
    await healthy(page);
    await idle("baseline", 3_000);
    const sessions = new Set();
    for (cycle = 1; cycle <= rounds; cycle++) {
      const result = { cycle, opened: [], saved: [], closed: [], maxOpenTabs: 0 };
      report.cycles.push(result);
      phase = "opening";
      for (const doc of docs) {
        step = `cycle ${cycle} open ${doc.name}`;
        await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), doc.file);
        const sessionId = await waitForEditor(page, doc);
        assert(!sessions.has(sessionId), `${doc.name} reused a closed Kit session`);
        sessions.add(sessionId);
        const fileId = await activeFileId(page);
        result.opened.push({ name: doc.name, fileId, sessionId });
        await expect(page.locator(tabSelector)).toHaveCount(result.opened.length);
        result.maxOpenTabs = result.opened.length;
        step = `cycle ${cycle} edit and save ${doc.name}`;
        result.saved.push(await editAndSave(page, doc, cycle, sessionId, fileId));
      }
      assert.equal(new Set(result.opened.map(doc => doc.fileId)).size, docs.length, "Duplicate library target");
      const openSessions = await page.evaluate(() => window.documents.list());
      assert.deepEqual(openSessions.map(doc => doc.id).sort(), result.opened.map(doc => doc.sessionId).sort());
      await healthy(page);
      await idle("loaded", 3_000);
      phase = "closing";
      for (const doc of [...result.opened].reverse()) {
        step = `cycle ${cycle} close ${doc.name}`;
        await page.locator(`[data-act="close-file"][data-id="${doc.fileId}"]`).click();
        await expect(page.locator(`[data-act="close-file"][data-id="${doc.fileId}"]`)).toHaveCount(0);
        result.closed.push(doc.name);
      }
      await expect.poll(() => page.evaluate(() => window.documents.list()), { timeout: 30_000 }).toEqual([]);
      for (const [index, doc] of docs.entries()) {
        assert.equal(hash(await readFile(doc.file)), result.saved[index].sha256, `${doc.name} changed after close`);
      }
      await healthy(page);
      await idle("settled", settleMs);
      result.rss = summarizeRss(samples.filter(sample => sample.cycle === cycle));
      console.log(`Cycle ${cycle} saved and closed ${docs.length} documents`);
    }
  } catch (error) {
    report.errors.push({ step, message: error.message });
  } finally {
    try {
      phase = "exit";
      if (app && child.exitCode === null && child.signalCode === null) {
        requestedQuit = true;
        quitTime = Date.now();
        // Closing the real window exercises the application's before-quit cleanup.
        await bounded(app.evaluate(({ BrowserWindow, app }) => {
          const [window] = BrowserWindow.getAllWindows();
          if (window) window.close();
          else app.quit();
        }), 5_000, "Desktop quit request").catch(error => {
          if (child.exitCode === null && child.signalCode === null) {
            report.errors.push({ step: "request graceful exit", message: error.message });
          }
        });
      }
      const deadline = performance.now() + processTimeoutMs;
      do {
        await sample();
        if (!live.length && (exit || child?.exitCode != null || child?.signalCode != null || !child)) break;
        await delay(250);
      } while (performance.now() < deadline);
      report.exit = exit ?? (child && { code: child.exitCode, signal: child.signalCode, requested: requestedQuit });
      report.remaining = live;
      const observed = [...(tree?.observed.values() ?? [])];
      const rows = Object.groupBy(observed, record => record.role);
      const roles = ["desktop", "host", "kit", "compose-worker", "officecli", "sandbox", "renderer", "gpu", "other"];
      report.processCounts = {
        observed: observed.length, exited: observed.length - live.length, remaining: live.length,
        byRole: Object.fromEntries(roles.map(role => {
          const seen = rows[role]?.length ?? 0;
          const remaining = live.filter(record => record.role === role).length;
          return [role, { observed: seen, exited: seen - remaining, remaining }];
        })),
      };
      const source = await readFile(crashLog, "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      report.processEvents = source.split("\n").filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line)]; }
        catch {
          report.errors.push({ step: "crash log", message: "Invalid crash telemetry record" });
          return [];
        }
      });
      report.crashes.push(...report.processEvents.filter(event =>
        ["crashed", "oom", "abnormal-exit", "launch-failed", "integrity-failure"].includes(event.reason) ||
        (event.reason === "killed" && (!quitTime || event.at < quitTime))));
      assert.deepEqual(report.exit, { code: 0, signal: null, requested: true }, "Desktop did not exit cleanly");
      assert.equal(report.remaining.length, 0, "Owned processes survived graceful exit");
      assert(rows.host?.length && rows.kit?.length, "Host and Kit were not observed");
    } catch (error) {
      report.errors.push({ step: "shutdown", message: error.message });
    } finally {
      clearInterval(timer);
      // Record the natural exit result before cleaning up an unsuccessful run.
      if (child && !tree && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (tree) {
        try {
          const remaining = tree.update(await processTable());
          if (remaining.length && !report.remaining?.length) {
            report.errors.push({ step: "cleanup", message: "Owned processes were discovered after exit collection" });
          }
          for (const row of remaining) {
            if (!(await processTable()).some(current => identity(current) === identity(row))) continue;
            try { process.kill(row.pid, "SIGKILL"); }
            catch (error) { if (error.code !== "ESRCH") throw error; }
          }
          if (remaining.length) {
            const until = performance.now() + 5_000;
            while (tree.update(await processTable()).length && performance.now() < until) await delay(100);
          }
        } catch (error) { report.errors.push({ step: "cleanup", message: error.message }); }
      }
      if (!keepData) {
        await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
          report.errors.push({ step: "remove isolated profile", message: error.message });
        });
      }
      report.status = report.errors.length || report.crashes.length ? "failed" : "passed";
      report.finishedAt = new Date().toISOString();
      report.rssBetweenCyclesKiB = report.cycles.length > 1 && report.cycles.every(item => item.rss)
        ? report.cycles.at(-1).rss.settledKiB - report.cycles[0].rss.settledKiB : null;
      await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
    }
  }
  console.log(`${report.status}: ${reportPath}`);
  if (report.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { dist: { type: "string" }, report: { type: "string" },
      preflight: { type: "boolean" }, run: { type: "boolean" }, cycles: { type: "string", default: "2" },
      "keep-data": { type: "boolean" } } });
    assert(values.dist && Boolean(values.run) !== Boolean(values.preflight) && (!values.run || values.report),
      "Usage: node scripts/macos-tab-stability.mjs --dist <dir> (--preflight | --run --report <new.json> [--cycles 1-5] [--keep-data])");
    assert(/^[1-5]$/.test(values.cycles), "Cycles must be an integer from 1 to 5");
    const candidate = await verifyCandidate(path.resolve(values.dist));
    if (values.preflight) {
      await processTable();
      console.log(JSON.stringify({ ...candidate, processSamplingReady: true }));
    } else await run(candidate, path.resolve(values.report), Number(values.cycles), values["keep-data"]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
