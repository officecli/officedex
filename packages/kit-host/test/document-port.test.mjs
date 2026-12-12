import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import { bindDocumentPort } from "../src/document-port.mjs";

function connect(t, client, documentId, suite) {
  const { port1, port2 } = new MessageChannel();
  // Electron wraps the payload in a MessageEvent; Node's EventEmitter API
  // delivers the payload itself. Keep the actual transferable transport.
  const main = new EventEmitter();
  main.postMessage = data => port1.postMessage(data);
  main.start = () => port1.on("message", data => main.emit("message", { data }));
  port1.on("close", () => main.emit("close"));
  bindDocumentPort(main, client, { documentId, suite, content: `body-${documentId}` });
  t.after(() => { port1.close(); port2.close(); });
  return async request => {
    const response = once(port2, "message");
    port2.postMessage({ id: "1", ...request });
    return (await response)[0];
  };
}

test("three simultaneous ports keep bootstrap and media scoped to the bound document", async t => {
  const writes = [];
  const client = {
    async store({ documentId }, bytes) {
      writes.push([documentId, ...bytes]);
      return { reference: `${documentId}/asset` };
    },
  };
  const suites = ["document", "sheet", "presentation"];
  const ports = suites.map(suite => connect(t, client, `id-${suite}`, suite));
  await Promise.all(ports.map(async (call, i) => {
    const id = `id-${suites[i]}`;
    const bootstrap = await call({ method: "bootstrap", documentId: "other" });
    assert.equal(bootstrap.result.content, `body-${id}`);
    const bytes = Uint8Array.of(i, 255).buffer;
    const result = await call({ method: "store", documentId: "other", extension: "png", bytes });
    assert.equal(bytes.byteLength, 2);
    assert.equal(result.result.reference, `${id}/asset`);
    assert.equal((await call({ method: "open", path: "arbitrary" })).ok, false);
  }));
  assert.deepEqual(writes.sort(), suites.map((suite, i) => [`id-${suite}`, i, 255]).sort());
});
