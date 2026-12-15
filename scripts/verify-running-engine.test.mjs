import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkProcesses, observeEngines, parseEngineVersion, parseProcesses, verifyRunningEngine, verifySettings } from './verify-running-engine.mjs';

const app = '/test builds/OfficeDex.app/Contents/MacOS/officedex';
const engine = '/test builds/OfficeDex.app/Contents/Resources/officecli/officecli';
const rows = (...children) => parseProcesses(`10 1 ${app}\n${children.join('\n')}`);

test('verifies the selected app and its actual bundled child, including paths with spaces', () => {
  const result = checkProcesses(rows(`11 10 ${engine}`, '99 1 /other/officecli'), 10, app, engine);
  assert.deepEqual(result.engines.map(p => p.pid), [11]);
});
test('rejects an old override even when a valid bundled engine also runs', () => {
  assert.throws(() => checkProcesses(rows(`11 10 ${engine}`, '12 10 /checkout/officecli'), 10, app, engine), /outside/);
});
test('does not mistake an unrelated engine or an app without an engine for a pass', () => {
  assert.throws(() => checkProcesses(rows(`11 1 ${engine}`), 10, app, engine), /No running/);
  assert.throws(() => checkProcesses(rows(`11 10 ${engine}`), 999, app, engine), /App PID/);
});
test('follows descendants and rejects an old engine behind a wrapper', () => {
  assert.throws(() => checkProcesses(rows('11 10 /bin/sh', '12 11 /checkout/officecli'), 10, app, engine), /outside/);
});

const kit = '/test builds/OfficeDex.app/Contents/Resources/offline-kit/offline-kit-runtime';
const options = { pid: 10, appExecutable: app, targets: [{ name: 'officecli', file: engine }, { name: 'offline-kit-runtime', file: kit }] };
const record = (pid, ppid, executable, started = `${pid}.000000`) => ({ pid, ppid, executable, started });
const root = record(10, 1, app);
const cli = record(11, 10, engine);
const worker = record(12, 10, '/bin/worker');
const editor = record(13, 12, kit);

function poll(snapshots, overrides = {}) {
  let time = 0;
  let next = 0;
  return observeEngines({
    ...options, snapshot: () => snapshots[Math.min(next++, snapshots.length - 1)],
    timeoutMs: 20, pollMs: 10, wait: async ms => { time += ms; }, now: () => time, ...overrides,
  });
}

test('keeps transient OfficeCLI evidence across samples from the same app instance', async () => {
  const { app, observations } = await poll([[root], [root, cli], [root, worker, editor]]);
  assert.deepEqual(app, root);
  assert.deepEqual(observations.officecli.map(child => child.pid), [11]);
  assert.deepEqual(observations['offline-kit-runtime'].map(child => child.pid), [13]);
  assert.ok(observations.officecli[0].observedAt);
});

test('times out without both engines and ignores a Kit process unrelated to the app', async () => {
  await assert.rejects(poll([[root, cli, record(44, 1, kit)]]), /No running offline-kit-runtime descendant/);
  await assert.rejects(poll([[root, worker, editor]]), /No running officecli descendant/);
});

test('rejects a substituted engine and a recycled app PID after capturing a child', async () => {
  await assert.rejects(poll([[root, cli, editor, worker, record(14, 12, '/tmp/override/offline-kit-runtime')]]), /outside/);
  await assert.rejects(poll([[root, cli], [record(10, 1, app, '99.000000'), worker, editor]]), /App PID was reused/);
});

test('reads the actual RC version formats and refuses unrelated output', () => {
  assert.equal(parseEngineVersion('officecli', 'officecli version 0.2.122-officedex.rc.1 (bb0e245, 2026-12-05)\n'), '0.2.122-officedex.rc.1');
  assert.equal(parseEngineVersion('offline-kit-runtime', 'OfficeSDK Core (Community) 0.3.0-rc.22 (protocol 5, index 3, dev)\n'), '0.3.0-rc.22');
  assert.equal(parseEngineVersion('offline-kit-runtime', 'OfficeSDK (Commercial) 0.3.0-rc.45 (protocol 5, index 3, rc)\n', 'commercial'), '0.3.0-rc.45');
  assert.throws(() => parseEngineVersion('officecli', 'offline-kit-runtime 0.2.122-officedex.rc.1'));
});

test('checks the Offline Kit edition and protocol independently of the RC version', () => {
  const parse = output => parseEngineVersion('offline-kit-runtime', output, 'commercial');
  const rc = 'OfficeSDK Core (Commercial) 0.3.0-rc.22 (protocol 5, index 3, rc)\n';
  assert.equal(parse(rc), '0.3.0-rc.22');
  assert.throws(() => parse(rc.replace('Commercial', 'Community')), /Expected Offline Kit commercial/);
  assert.throws(() => parse(rc.replace('Commercial', 'Unknown')), /Unable to parse/);
  assert.throws(() => parse(rc.replace('protocol 5', 'protocol 6')), /protocol 5/);
});

test('checks both settings locations and refuses a managed OfficeCLI override', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'engine-settings-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const v2 = path.join(profile, 'v2');
  await mkdir(v2);
  const top = path.join(profile, 'settings.json');
  const settings = path.join(v2, 'settings.json');
  verifySettings(settings, true);
  await writeFile(top, '{"bridgeBinaryPath":"/tmp/test-override"}');
  assert.throws(() => verifySettings(settings, true), /bridgeBinaryPath override/);
  await writeFile(top, '{"bridgeBinaryPath":null}');
  await writeFile(settings, '{"bridgeBinaryPath":false}');
  assert.throws(() => verifySettings(top, true), /bridgeBinaryPath override/);
  await writeFile(settings, '{}');
  verifySettings(top, true);
  await mkdir(path.join(v2, 'officecli'));
  await writeFile(path.join(v2, 'officecli', 'current.json'), '{}');
  assert.throws(() => verifySettings(top, true), /managed OfficeCLI/);
});

const nativeFixture = String.raw`
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static pid_t launch(char *binary, int pipes) {
  pid_t child = fork();
  if (child != 0) return child;
  execl(binary, "misleading-argv0", pipes ? "transient" : "hold", NULL);
  _exit(127);
}

int main(int argc, char **argv) {
  if (argc == 3) {
    pid_t kit = launch(argv[2], 0);
    while (getchar() != EOF) {
      pid_t cli = launch(argv[1], 1);
      waitpid(cli, NULL, 0);
      puts("finished");
      fflush(stdout);
    }
    kill(kit, SIGTERM);
    waitpid(kit, NULL, 0);
  } else if (argc == 2 && !strcmp(argv[1], "version")) {
    puts("officecli version 0.2.122-officedex.rc.1 (local-fixture)");
  } else if (argc == 2 && !strcmp(argv[1], "--version")) {
    puts("OfficeSDK Core (Community) 0.3.0-rc.22 (protocol 5, index 3, dev)");
  } else if (argc == 2 && !strcmp(argv[1], "transient")) {
    usleep(650000);
  } else if (argc == 2 && !strcmp(argv[1], "hold")) {
    pause();
  }
}
`;

test('macOS CLI verifies actual descendants, hashes and runtime versions', { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'running engines '));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const appPath = path.join(temp, 'OfficeDex.app');
  const mac = path.join(appPath, 'Contents', 'MacOS');
  const resources = path.join(appPath, 'Contents', 'Resources');
  const officecli = path.join(resources, 'officecli', 'officecli');
  const offlineKit = path.join(resources, 'offline-kit', 'offline-kit-runtime');
  const composeWorker = path.join(resources, 'offline-kit', 'compose-worker');
  const main = path.join(mac, 'OfficeDex');
  const settingsPath = path.join(temp, 'settings.json');
  for (const directory of [mac, path.dirname(officecli), path.dirname(offlineKit)]) await mkdir(directory, { recursive: true });
  await writeFile(settingsPath, '{}');
  await writeFile(path.join(appPath, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>OfficeDex</string>
<key>CFBundleIdentifier</key><string>com.wails.OfficeDex</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>2.0.0</string></dict></plist>`);
  for (const file of [main, officecli, offlineKit, composeWorker]) {
    execFileSync('/usr/bin/cc', ['-x', 'c', '-o', file, '-'], { input: nativeFixture, timeout: 10_000 });
  }
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', appPath], { stdio: 'pipe' });
  const alias = path.join(temp, 'bundle alias.app');
  await symlink(appPath, alias);
  const child = spawn(main, [officecli, offlineKit], { argv0: 'fake-main-name', stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  t.after(async () => { child.stdin.end(); await closed; });
  child.stdout.resume();
  const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');
  const input = {
    appPath: alias, pid: child.pid, settingsPath, expectedVersion: '2.0.0', officecliVersion: '0.2.122-officedex.rc.1',
    officecliSHA256: await digest(officecli), kitVersion: '0.3.0-rc.22', kitSHA256: await digest(offlineKit),
    composeWorkerSHA256: await digest(composeWorker),
    timeoutMs: 3000, pollMs: 10, onPolling: () => setTimeout(() => child.stdin.write('x'), 25),
  };
  const report = await verifyRunningEngine(input);
  assert.equal(report.result, 'passed');
  assert.equal(report.app.pid, child.pid);
  assert.equal(report.app.executable, await realpath(main));
  assert.equal(report.engineSHA256, input.officecliSHA256);
  assert.deepEqual(report.composeWorker, {
    executable: await realpath(composeWorker), sha256: input.composeWorkerSHA256,
    expectedSha256: input.composeWorkerSHA256, sealedResource: 'Resources/offline-kit/compose-worker',
  });
  for (const [name, file, hash, version] of [
    ['officecli', officecli, input.officecliSHA256, input.officecliVersion],
    ['offline-kit-runtime', offlineKit, input.kitSHA256, input.kitVersion],
  ]) {
    const runtime = report.runtimes[name];
    assert.equal(runtime.sha256, hash);
    assert.equal(runtime.version, version);
    assert.equal(runtime.processes[0].executable, await realpath(file));
    assert.equal(runtime.processes[0].ppid, child.pid);
  }
  await assert.rejects(verifyRunningEngine({ ...input, kitSHA256: undefined }), /Expected pinned version and SHA-256 for offline-kit-runtime/);
  await assert.rejects(verifyRunningEngine({ ...input, kitSHA256: 'a'.repeat(64) }), /SHA-256 mismatch for offline-kit-runtime/);
  await assert.rejects(verifyRunningEngine({ ...input, kitEdition: 'commercial' }), /Expected Offline Kit commercial/);
  await assert.rejects(verifyRunningEngine({ ...input, officecliVersion: '0.2.122' }), /Version mismatch for officecli/);
  await assert.rejects(verifyRunningEngine({ ...input, composeWorkerSHA256: 'a'.repeat(64) }), /SHA-256 mismatch for compose-worker/);
  assert.equal((await verifyRunningEngine({ ...input, composeWorkerSHA256: undefined })).composeWorker.sha256, input.composeWorkerSHA256);
  await appendFile(composeWorker, 'changed after signing');
  await assert.rejects(verifyRunningEngine(input), /App signature verification failed/);
});
