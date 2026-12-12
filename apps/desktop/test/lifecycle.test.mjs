import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { documentPath } from "../activation.mjs";
import { HostSupervisor } from "../host-supervisor.mjs";
import { connectHost, protectSecret } from "../host-channel.mjs";

test("host negotiates its loopback address over a private IPC channel", async t => {
  const supervisor = new HostSupervisor();
  t.after(() => supervisor.close());
  const entry = fileURLToPath(new URL("./fixtures/ready-host.cjs", import.meta.url));
  const connection = await connectHost(supervisor, entry, "/tmp/officedex-probe", {});
  assert.match(connection.origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  assert.match(connection.token, /^[0-9a-f]{64}$/);
});

test("credential operations refuse unavailable or plaintext system storage", () => {
  for (const storage of [{ isEncryptionAvailable: () => false },
    { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "basic_text" }]) {
    assert.throws(() => protectSecret(storage, "encrypt", "example"), /unavailable/);
  }
});

test("an invalid host handshake is rejected after its process exits", async t => {
  const supervisor = new HostSupervisor();
  t.after(() => supervisor.close());
  let pid;
  const capture = { launchHost(...args) {
    const launch = supervisor.launchHost(...args);
    pid = launch.child.pid;
    return launch;
  } };
  const entry = fileURLToPath(new URL("./fixtures/invalid-host.cjs", import.meta.url));
  await assert.rejects(connectHost(capture, entry, "/tmp/officedex-probe", {}), /Invalid loopback port/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("credential envelope round-trips native ciphertext and rejects invalid base64", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: () => Buffer.from([17, 18, 19]),
    decryptString: bytes => { assert.deepEqual([...bytes], [17, 18, 19]); return "sample"; },
  };
  const wrapped = protectSecret(storage, "encrypt", "sample");
  assert.equal(protectSecret(storage, "decrypt", wrapped), "sample");
  assert.throws(() => protectSecret(storage, "decrypt", "!?"), /Invalid encrypted credential/);
});

test("desktop activation accepts document paths and local OfficeDex open URLs", () => {
  assert.equal(documentPath("officedex://open?path=%2Ftmp%2Fa%20b.PPTX"), "/tmp/a b.PPTX");
  assert.equal(documentPath("test.docx", "/tmp"), "/tmp/test.docx");
  for (const value of ["--help", "officedex://open?path=book.xlsx", "officedex://wrong?path=/tmp/a.pptx",
    "officedex://open?path=/tmp/b.pdf", "officedex://user@open?path=/tmp/a.pptx"]) {
    assert.equal(documentPath(value), undefined);
  }
});

test("quitting reaps the host and its worker even after the host exits first", { timeout: 10000 }, async t => {
  const supervisor = new HostSupervisor();
  t.after(() => supervisor.close());
  const entry = fileURLToPath(new URL("./fixtures/host-with-worker.cjs", import.meta.url));
  const { child, bootstrapSent } = supervisor.launchHost(entry, { type: "bootstrap" });
  const message = once(child, "message");
  await bootstrapSent;
  const [{ pid }] = await message;
  const exited = once(child, "exit");
  child.kill();
  await exited;
  await supervisor.close();
  for (const candidate of [child.pid, pid]) {
    for (let attempt = 0; attempt < 40; attempt++) {
      try { process.kill(candidate, 0); } catch (error) {
        if (error.code === "ESRCH") break;
        throw error;
      }
      await delay(25);
    }
    assert.throws(() => process.kill(candidate, 0), { code: "ESRCH" });
  }
  assert.throws(() => supervisor.launchHost(entry, {}), /shutting down/);
});
