// Each port belongs to exactly one open document. No renderer-supplied path or
// document ID is forwarded to the runtime.
export function bindDocumentPort(port, client, opened) {
  const { documentId, suite, content, nextChangeSetRevision } = opened;
  async function dispatch(message) {
    switch (message.method) {
      case "bootstrap":
        return { suite, content, nextChangeSetRevision };
      case "fontCatalog":
        return client.request("font-catalog");
      case "store": {
        const { extension, kind, bytes } = message;
        if (Object.prototype.toString.call(bytes) !== "[object ArrayBuffer]") {
          throw new Error("expected media ArrayBuffer");
        }
        const { reference } = await client.store({ documentId, extension, kind }, new Uint8Array(bytes));
        return { reference };
      }
      default:
        throw new Error("unknown editor method");
    }
  }
  let live = true;
  port.on("close", () => { live = false; });
  port.on("message", async ({ data }) => {
    if (!data || typeof data.id !== "string") return;
    let reply;
    try {
      reply = { id: data.id, ok: true, result: await dispatch(data) };
    } catch (error) {
      reply = { id: data.id, ok: false, error: error.message };
    }
    if (live) port.postMessage(reply);
  });
  port.start();
}
