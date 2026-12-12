import { randomUUID } from "node:crypto";
import path from "node:path";

export function requestTemplateFacts(source, signal, channel = process) {
  signal.throwIfAborted();
  const staging = path.basename(path.dirname(source));
  if (path.basename(source) !== "source.pptx" || !/^\.import-[A-Za-z0-9]{6}$/.test(staging)) {
    throw new Error("Invalid staged presentation");
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    function finish(error, facts) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      channel.off("message", receive);
      channel.off("disconnect", disconnected);
      if (error) reject(error);
      else resolve(facts);
    }
    const abort = () => finish(signal.reason);
    const disconnected = () => finish(new Error("Desktop template reader is unavailable"));
    const receive = msg => {
      if (msg?.type !== "desktop:template-facts" || msg.id !== id) return;
      if (msg.ok !== true || !Number.isSafeInteger(msg.facts?.pageCount) || msg.facts.pageCount <= 0) {
        return finish(new Error("Unable to read the staged presentation"));
      }
      finish(null, msg.facts);
    };
    const timer = setTimeout(() => finish(new Error("Desktop template read timed out")), 90_000);
    channel.on("message", receive).once("disconnect", disconnected);
    signal.addEventListener("abort", abort, { once: true });
    if (!channel.connected) return disconnected();
    try { channel.send({ type: "host:template-facts", id, staging }, error => { if (error) disconnected(); }); }
    catch { disconnected(); }
  });
}
