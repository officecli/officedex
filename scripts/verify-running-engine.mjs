import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Inspect executable names only: process arguments/environment may hold secrets.
export function parseProcesses(text) {
  return text.split('\n').flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), executable: m[3] }] : [];
  });
}

function descendantsOf(processes, appPID, appExecutable) {
  const app = processes.find(p => p.pid === appPID);
  if (!app || app.executable !== appExecutable) throw new Error('App PID does not match the requested bundle executable');
  const pids = new Set([appPID]);
  for (let previous = -1; previous !== pids.size;) {
    previous = pids.size;
    for (const process of processes) if (pids.has(process.ppid)) pids.add(process.pid);
  }
  return { app, descendants: processes.filter(p => p.pid !== appPID && pids.has(p.pid)) };
}

function matchingEngine(descendants, engineExecutable) {
  const engines = descendants.filter(p => p.executable && path.basename(p.executable) === path.basename(engineExecutable));
  const wrong = engines.filter(p => p.executable !== engineExecutable);
  if (wrong.length) throw new Error(`Running engine is outside the requested bundle: ${wrong.map(p => `${p.pid}: ${p.executable}`).join(', ')}`);
  return engines;
}

export function checkProcesses(processes, appPID, appExecutable, engineExecutable) {
  const { app, descendants } = descendantsOf(processes, appPID, appExecutable);
  const engines = matchingEngine(descendants, engineExecutable);
  if (!engines.length) throw new Error('No running OfficeCLI child: trigger an engine operation in the app, then retry');
  return { app, engines };
}

// Query the kernel for the executable path and process start time. Only this
// app's tree is visited, and no arguments or environment are read.
const processProbe = String.raw`
#include <errno.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>

static int visited;

static int visit(pid_t pid, pid_t parent) {
  struct proc_bsdinfo before, after;
  char executable[PROC_PIDPATHINFO_MAXSIZE], current[PROC_PIDPATHINFO_MAXSIZE];
  pid_t *children = NULL;
  int count = 0, capacity = 16;
  if (++visited > 4096) return -1;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &before, sizeof(before)) != sizeof(before) ||
      before.pbi_status == SZOMB || (parent && before.pbi_ppid != parent)) return 0;
  if (proc_pidpath(pid, executable, sizeof(executable)) <= 0) executable[0] = '\0';

  for (;;) {
    children = calloc(capacity, sizeof(*children));
    if (!children) return -1;
    errno = 0;
    count = proc_listchildpids(pid, children, capacity * sizeof(*children));
    if (count < 0 || (count == 0 && errno && errno != ESRCH && errno != ENOENT)) {
      free(children);
      return -1;
    }
    if (count < capacity) break;
    free(children);
    if (capacity >= 4096) return -1;
    capacity *= 2;
  }
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &after, sizeof(after)) != sizeof(after) ||
      before.pbi_ppid != after.pbi_ppid || before.pbi_start_tvsec != after.pbi_start_tvsec ||
      before.pbi_start_tvusec != after.pbi_start_tvusec || after.pbi_status == SZOMB) {
    free(children);
    return 0;
  }
  if (!executable[0]) {
    // Unresolved descendants cannot be accepted. A short-lived process may
    // disappear before its executable is available, so retry this sample.
    free(children);
    return 1;
  }
  if (proc_pidpath(pid, current, sizeof(current)) <= 0 || strcmp(executable, current) != 0) {
    free(children);
    return 1;
  }
  printf("%d\t%u\t%llu.%06llu\t%s", pid, before.pbi_ppid,
    (unsigned long long)before.pbi_start_tvsec, (unsigned long long)before.pbi_start_tvusec, executable);
  putchar('\0');
  for (int i = 0; i < count; ++i) {
    if (children[i] <= 0) continue;
    int result = visit(children[i], pid);
    if (result != 0) {
      free(children);
      return result;
    }
  }
  free(children);
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int result = visit((pid_t)atoi(argv[1]), 0);
  return result == 0 ? 0 : result > 0 ? 3 : 2;
}
`;

export function createMacProcessProbe() {
  const directory = mkdtempSync(path.join(tmpdir(), 'officedex-running-engine-'));
  const probe = path.join(directory, 'process-probe');
  const command = (file, args, options) => execFileSync(file, args, {
    encoding: 'utf8', timeout: 15_000, ...options,
  });
  try {
    command('/usr/bin/cc', ['-x', 'c', '-O2', '-o', probe, '-'], { input: processProbe, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 });
  } catch {
    rmSync(directory, { recursive: true, force: true });
    throw new Error('Unable to compile the macOS process probe. Install Apple Command Line Tools.');
  }
  return {
    snapshot(pid) {
      let output;
      try {
        output = command(probe, [String(pid)], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        if (error.status === 3) return null;
        throw new Error('Unable to inspect the macOS process tree');
      }
      return output.split('\0').filter(Boolean).map(line => {
        const match = /^(\d+)\t(\d+)\t(\d+\.\d+)\t(\/[\s\S]+)$/.exec(line);
        if (!match) throw new Error('Invalid macOS process probe output');
        return { pid: Number(match[1]), ppid: Number(match[2]), started: match[3], executable: match[4] };
      });
    },
    close() { rmSync(directory, { recursive: true, force: true }); },
  };
}

export async function observeEngines({ snapshot, pid, appExecutable, targets, timeoutMs, pollMs,
  now = () => performance.now(), wait = delay, onPolling }) {
  const observed = new Map(targets.map(target => [target.name, new Map()]));
  const deadline = now() + timeoutMs;
  let app;
  for (;;) {
    const processes = snapshot(pid);
    if (processes) {
      const tree = descendantsOf(processes, pid, appExecutable);
      if (app && tree.app.started !== app.started) throw new Error('App PID was reused during verification');
      if (!app) onPolling?.();
      app = tree.app;
      const observedAt = new Date().toISOString();
      for (const { name, file } of targets) {
        const records = observed.get(name);
        for (const process of matchingEngine(tree.descendants, file)) {
          const key = `${process.pid}:${process.started}`;
          if (!records.has(key)) records.set(key, { ...process, observedAt });
        }
      }
      if ([...observed.values()].every(records => records.size)) {
        return { app, observations: Object.fromEntries([...observed].map(([name, records]) => [name, [...records.values()]])) };
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      const missing = [...observed].filter(([, records]) => !records.size).map(([name]) => name);
      throw new Error(`No running ${missing.join(' or ')} descendant observed; trigger an engine operation during polling`);
    }
    await wait(Math.min(pollMs, remaining));
  }
}

const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

function bundledFile(bundle, relative) {
  const file = path.join(bundle, relative);
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error(`Expected a bundled executable at ${file}`);
  return file;
}

function sha256(file, identity) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (stamp(fstatSync(fd, { bigint: true })) !== identity) throw new Error(`Executable changed during verification: ${file}`);
    const buffer = Buffer.alloc(1024 * 1024);
    const hash = createHash('sha256');
    for (let count; (count = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, count));
    assertIdentity(file, identity);
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function assertIdentity(file, identity) {
  if (stamp(lstatSync(file, { bigint: true })) !== identity) throw new Error(`Executable changed during verification: ${file}`);
}

function statIfPresent(file) {
  return lstatSync(file, { throwIfNoEntry: false });
}

export function verifySettings(settingsPath, v2) {
  const profileFile = path.resolve(settingsPath);
  const directory = path.dirname(profileFile);
  const useV2File = v2 && path.basename(directory) === 'v2';
  const profile = useV2File ? path.dirname(directory) : directory;
  if (!lstatSync(profile).isDirectory()) throw new Error('Expected an active settings directory');
  if (v2 && path.basename(profileFile) !== 'settings.json') throw new Error('Expected the active profile settings.json path');
  const versioned = v2 ? statIfPresent(path.join(profile, 'v2')) : undefined;
  if (versioned && !versioned.isDirectory()) {
    throw new Error('Invalid v2 settings directory');
  }
  const files = v2 ? [path.join(profile, 'settings.json'), path.join(profile, 'v2', 'settings.json')] : [profileFile];
  for (const file of files) {
    const entry = statIfPresent(file);
    if (!entry && v2) continue;
    if (!entry?.isFile()) throw new Error(`Expected an active settings file at ${file}`);
    let settings;
    try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`Invalid settings file at ${file}`); }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`Invalid settings file at ${file}`);
    const override = settings.bridgeBinaryPath;
    if (override != null && (typeof override !== 'string' || override.trim())) {
      throw new Error('bridgeBinaryPath override is set; clear it before packaged-app acceptance');
    }
  }
  if (v2 && statIfPresent(path.join(profile, 'v2', 'officecli', 'current.json'))) {
    throw new Error('A managed OfficeCLI runtime is selected in the active profile; use a bundled-engine acceptance profile');
  }
}

export function parseEngineVersion(name, output, expectedKitEdition) {
  if (name === 'offline-kit-runtime') {
    const match = /^OfficeSDK(?: Core)? \((Community|Commercial)\) (\S+) \(protocol (\d+),[^\r\n]+\)$/.exec(output.trim());
    if (!match) throw new Error(`Unable to parse ${name} version output`);
    const [, edition, version, protocol] = match;
    if (expectedKitEdition !== undefined && edition.toLowerCase() !== expectedKitEdition) {
      throw new Error(`Expected Offline Kit ${expectedKitEdition}, got ${edition}`);
    }
    if (protocol !== '5') throw new Error(`Expected Offline Kit protocol 5, got ${protocol}`);
    return version;
  }
  const version = name === 'officecli' && /^officecli version ([^\s]+)(?:\s+\([^()\r\n]+\))?$/i.exec(output.trim())?.[1];
  if (!version) throw new Error(`Unable to parse ${name} version output`);
  return version;
}

const engineVersionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const sha256Pattern = /^[a-f\d]{64}$/i;

function verifyComposeWorker(bundle, expected) {
  const entry = 'Resources/offline-kit/compose-worker';
  const file = bundledFile(bundle, `Contents/${entry}`);
  const seal = bundledFile(bundle, 'Contents/_CodeSignature/CodeResources');
  const identity = stamp(lstatSync(file, { bigint: true }));
  const sealIdentity = stamp(lstatSync(seal, { bigint: true }));
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { timeout: 30_000, stdio: 'pipe' });
  } catch {
    throw new Error('App signature verification failed; cannot trust the compose-worker resource seal');
  }
  let encoded;
  try {
    encoded = execFileSync('/usr/bin/plutil', ['-extract', `files2.${entry}.hash2`, 'raw', '-expect', 'data', '-o', '-', seal],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new Error('The app signature does not seal compose-worker with SHA-256');
  }
  assertIdentity(seal, sealIdentity);
  const sealed = Buffer.from(encoded, 'base64');
  if (sealed.length !== 32 || sealed.toString('base64') !== encoded) throw new Error('Invalid compose-worker resource seal');
  const digest = sha256(file, identity);
  if (digest !== sealed.toString('hex')) throw new Error('compose-worker does not match the signed resource seal');
  if (expected && digest !== expected.toLowerCase()) throw new Error(`SHA-256 mismatch for compose-worker: expected ${expected}, found ${digest}`);
  return { executable: file, sha256: digest, sealedResource: entry, expectedSha256: expected ?? null };
}

export async function verifyRunningEngine({
  appPath, pid, settingsPath, expectedVersion, officecliVersion, officecliSHA256, kitVersion, kitEdition, kitSHA256, composeWorkerSHA256,
  timeoutMs = 30_000, pollMs = 40, onPolling,
}) {
  if (process.platform !== 'darwin') throw new Error('This packaged-app check requires macOS');
  if (!validPID(pid) || !expectedVersion || !settingsPath || !appPath) throw new Error(usage);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 900_000 ||
      !Number.isSafeInteger(pollMs) || pollMs < 5 || pollMs > 5_000) throw new Error('Invalid polling interval or timeout');
  const bundle = realpathSync(appPath);
  const plist = path.join(bundle, 'Contents/Info.plist');
  const plistValue = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 5_000 }).trim();
  const version = plistValue('CFBundleShortVersionString');
  if (version !== expectedVersion) throw new Error(`Expected OfficeDex ${expectedVersion}, found ${version}`);
  const executable = plistValue('CFBundleExecutable');
  if (!executable || executable !== path.basename(executable) || ['.', '..'].includes(executable)) throw new Error('Invalid app executable name');
  const appExecutable = bundledFile(bundle, path.join('Contents/MacOS', executable));
  const resources = 'Contents/Resources';
  const v2 = Number(version.split('.')[0]) >= 2 || ['offline-kit', 'offline-editor', 'app.asar'].some(name =>
    statIfPresent(path.join(bundle, resources, name)));
  if (!v2 && (kitVersion || kitEdition || kitSHA256 || composeWorkerSHA256)) throw new Error('Offline Kit expectations require a v2 package');
  if (composeWorkerSHA256 !== undefined && !sha256Pattern.test(composeWorkerSHA256)) {
    throw new Error('Invalid compose-worker SHA-256 pin');
  }
  const specs = [
    { name: 'officecli', args: ['version'], relative: `${resources}/officecli/officecli`, expected: officecliVersion, digest: officecliSHA256 },
    ...(v2 ? [{ name: 'offline-kit-runtime', args: ['--version'], relative: `${resources}/offline-kit/offline-kit-runtime`, expected: kitVersion, digest: kitSHA256 }] : []),
  ];
  for (const spec of specs) {
    if (((v2 || spec.expected !== undefined) && !engineVersionPattern.test(spec.expected ?? '')) ||
        ((v2 || spec.digest !== undefined) && !sha256Pattern.test(spec.digest ?? ''))) {
      throw new Error(`Expected pinned version and SHA-256 for ${spec.name}`);
    }
  }
  const targets = specs.map(spec => {
    const file = bundledFile(bundle, spec.relative);
    return { ...spec, file, identity: stamp(lstatSync(file, { bigint: true })) };
  });
  const appIdentity = stamp(lstatSync(appExecutable, { bigint: true }));
  verifySettings(settingsPath, v2);
  const probe = createMacProcessProbe();
  try {
    const { app, observations } = await observeEngines({
      snapshot: probe.snapshot, pid, appExecutable, targets, timeoutMs, pollMs, onPolling,
    });
    const composeWorker = v2 ? verifyComposeWorker(bundle, composeWorkerSHA256) : undefined;
    const appSHA256 = sha256(appExecutable, appIdentity);
    const versions = {};
    for (const target of targets) {
      const digest = sha256(target.file, target.identity);
      if (target.digest && target.digest.toLowerCase() !== digest) throw new Error(`SHA-256 mismatch for ${target.name}: expected ${target.digest}, found ${digest}`);
      let reported;
      try {
        reported = execFileSync(target.file, target.args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 65_536,
          env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      } catch {
        throw new Error(`Unable to query the bundled ${target.name} version`);
      }
      const actual = v2 || target.expected ? parseEngineVersion(target.name, reported, kitEdition) : reported;
      if (target.expected && actual !== target.expected) throw new Error(`Version mismatch for ${target.name}: expected ${target.expected}, found ${actual}`);
      assertIdentity(target.file, target.identity);
      versions[target.name] = { executable: target.file, sha256: digest, version: actual, reportedVersion: reported,
        expectedSha256: target.digest ?? null, expectedVersion: target.expected ?? null, processes: observations[target.name] };
    }
    const final = probe.snapshot(pid);
    const finalApp = final?.find(record => record.pid === pid);
    if (finalApp?.started !== app.started || finalApp?.executable !== appExecutable) throw new Error('App changed during verification');
    const { descendants } = descendantsOf(final, pid, appExecutable);
    for (const target of targets) matchingEngine(descendants, target.file);
    verifySettings(settingsPath, v2);
    assertIdentity(appExecutable, appIdentity);
    const officecli = versions.officecli;
    return { result: 'passed', checkedAt: new Date().toISOString(), appVersion: version, app,
      engines: officecli.processes, appSHA256, engineSHA256: officecli.sha256, engineVersion: officecli.reportedVersion,
      runtimes: versions, ...(composeWorker && { composeWorker }), settingsPath, bridgeBinaryPath: null };
  } finally { probe.close(); }
}

const validPID = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const usage = `Usage: node scripts/verify-running-engine.mjs --app <bundle> --pid <app PID>
  --settings <active settings.json> --expected-version <app version> [--out <report.json>]
  [--timeout-ms <30000>] [--poll-ms <40>]
  v2 requires --officecli-version <version> --officecli-sha256 <hex> --kit-version <version> --kit-sha256 <hex>
  [--compose-worker-sha256 <hex>] also compares the sealed worker to an independent digest`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = Object.fromEntries([
      'app', 'pid', 'settings', 'expected-version', 'out', 'officecli-version', 'officecli-sha256',
      'kit-version', 'kit-sha256', 'compose-worker-sha256', 'timeout-ms', 'poll-ms',
    ].map(name => [name, { type: 'string' }]));
    const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } });
    if (values.help) console.log(usage);
    else {
      const report = await verifyRunningEngine({
        appPath: values.app, pid: Number(values.pid), settingsPath: values.settings, expectedVersion: values['expected-version'],
        officecliVersion: values['officecli-version'], officecliSHA256: values['officecli-sha256'],
        kitVersion: values['kit-version'], kitSHA256: values['kit-sha256'],
        composeWorkerSHA256: values['compose-worker-sha256'],
        timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
        pollMs: values['poll-ms'] === undefined ? undefined : Number(values['poll-ms']),
        onPolling: () => console.error('Polling for running bundled engines. Trigger the app operations now.'),
      });
      const json = JSON.stringify(report, null, 2) + '\n';
      if (values.out) writeFileSync(values.out, json);
      console.log(json.trim());
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
