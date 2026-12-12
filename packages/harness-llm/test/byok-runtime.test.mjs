import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createByokRuntime, desktopCredentialClient } from "../src/byok-runtime.mjs";

test("invalid custom endpoints fail before opening the credential vault", () => {
  const vault = { get: () => assert.fail("unexpected credential lookup") };
  for (const baseUrl of [undefined, "", "invalid", "http://remote.example/v1"]) {
    assert.throws(() => createByokRuntime({ type: "custom", model: "test", baseUrl }, vault),
      error => error.code === "invalid_endpoint");
  }
});

test("changing a custom endpoint requires credentials for that endpoint", async () => {
  const records = new Map();
  const vault = {
    get: id => records.get(id) ?? { revision: 0, value: null },
    set(id, value, expectedRevision) {
      const revision = (records.get(id)?.revision ?? 0);
      assert.equal(expectedRevision, revision);
      records.set(id, { value, revision: revision + 1 });
      return records.get(id);
    },
  };
  const requests = [];
  const open = baseUrl => createByokRuntime({ type: "custom", model: "test", baseUrl }, vault, async url => {
    requests.push(url);
    return Response.json({ choices: [{ message: { content: "ready" }, finish_reason: "stop" }] });
  });
  const original = open("https://one.example/v1");
  const changed = open("https://two.example/v1");
  assert.deepEqual(await original.setKey("fixture", 0), { revision: 1, configured: true });
  assert.deepEqual(await changed.status(), { revision: 0, configured: false });
  const request = { messages: [{ role: "user", content: "ready?" }], stream: false };
  await assert.rejects(changed.complete(request), /credential_unavailable/);
  assert.equal((await open("https://one.example/v1/").complete(request)).text, "ready");
  assert.deepEqual(requests, ["https://one.example/v1/chat/completions"]);
});

test("IPC client correlates replies and rejects pending requests when the desktop exits", async () => {
  const channel = new EventEmitter();
  const sent = [];
  channel.connected = true;
  channel.send = msg => sent.push(msg);
  const client = desktopCredentialClient(channel);
  const first = client.get("first"), second = client.get("second");
  channel.emit("message", { type: "desktop:credential", id: sent[1].id, ok: true, value: "sample" });
  assert.equal((await second).value, "sample");
  const rejected = assert.rejects(first, /credential_unavailable/);
  channel.emit("disconnect");
  await rejected;
  client.close();
  await assert.rejects(client.get("first"), /credential_unavailable/);
});
