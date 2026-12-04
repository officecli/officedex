import assert from "node:assert/strict";
import { app, safeStorage } from "electron";
import { credentialChannel } from "./credential-channel.mjs";

const { OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICEDEX_CREDENTIAL_PROBE_PHASE: phase } = process.env;
if (!userData) throw new Error("An isolated credential probe profile is required");
app.setName("OfficeDex Credential Probe");
app.setPath("userData", userData);
app.setPath("sessionData", userData);
const request = { providerId: "demo-provider" };
const value = "synthetic-credential-for-electron-ipc-probe";

async function probe() {
  assert.equal(safeStorage.isEncryptionAvailable(), true, "The system encryption backend must be available");
  const channel = await credentialChannel(userData, safeStorage);
  try {
    assert.deepEqual(Object.keys(channel.connection).sort(), ["origin", "token"]);
    if (phase === "write") {
      assert.deepEqual(await channel.request({ ...request, method: "set", value, expectedRevision: 0 }),
        { ok: true, revision: 1 });
    } else if (phase === "restart") {
      const loaded = await channel.request({ ...request, method: "get" });
      assert.ok(loaded.ok && loaded.value === value && loaded.revision === 1, "Persisted credential must match");
      assert.equal((await channel.request({ ...request, method: "set", value, expectedRevision: 0 })).code, "credential_conflict");
      assert.deepEqual(await channel.request({ ...request, method: "delete", expectedRevision: 1 }), { ok: true, revision: 2 });
    } else {
      throw new Error("Unknown probe phase");
    }
    console.log(`Credential probe ${phase} passed on Electron ${process.versions.electron}`);
  } finally {
    await channel.close();
  }
}

app.whenReady().then(probe).then(() => app.exit(0), error => {
  console.error(error.message);
  app.exit(1);
});
