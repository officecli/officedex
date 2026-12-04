import { realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { extractFacts } from "../../packages/kit-host/src/template-facts.mjs";

export function attachTemplateReader(child, userData, service) {
  const receive = async message => {
    if (message?.type !== "host:template-facts" || typeof message.id !== "string" ||
        !message.id || message.id.length > 128) return;
    let result;
    try {
      if (typeof message.staging !== "string" || !/^\.import-[A-Za-z0-9]{6}$/.test(message.staging)) {
        throw new Error("Invalid import directory");
      }
      const root = await realpath(userData);
      const source = path.join(root, "v2", "pptx-templates", message.staging, "source.pptx");
      const entry = await lstat(source);
      if (!entry.isFile() || entry.nlink !== 1 || await realpath(source) !== source) throw new Error("Invalid source");
      const opened = await service.open(source);
      try {
        if (opened.suite !== "presentation") throw new Error("Expected presentation");
        const facts = extractFacts(JSON.parse(opened.content));
        if (!facts.pageCount) throw new Error("Empty presentation");
        result = { ok: true, facts };
      } finally {
        await service.closeSession(opened.sessionId);
      }
    } catch {
      result = { ok: false };
    }
    if (child.connected) child.send({ type: "desktop:template-facts", id: message.id, ...result }, () => {});
  };
  child.on("message", receive);
  child.once("disconnect", () => child.off("message", receive));
}
