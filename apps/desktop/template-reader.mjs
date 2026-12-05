import { createHash } from "node:crypto";
import { realpath, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractFacts } from "../../packages/contracts/src/template-facts.mjs";

const maxPackageBytes = 128 * 1024 * 1024;
const maxResources = 512;
const resourceUri = /^mop-asset:\/(media|embeddings)\/([a-f0-9]{64})\.([a-zA-Z0-9]{1,8})$/;

async function writeTemplatePackage(service, sessionId, source, content, snapshot) {
  const references = new Set();
  const pending = [snapshot];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string" && resourceUri.test(value)) {
      references.add(value);
      if (references.size > maxResources) throw new Error("Template has too many assets");
    } else if (value && typeof value === "object" && value.type !== "text") {
      for (const part of Object.values(value)) pending.push(part);
    }
  }
  const target = path.join(path.dirname(source), "source.mop");
  const fileOptions = { flag: "wx", mode: 0o600 };
  const directoryOptions = { mode: 0o700 };
  let bytesLeft = maxPackageBytes - Buffer.byteLength(content);
  if (bytesLeft <= 0) throw new Error("Template is too large");
  await mkdir(target, directoryOptions);
  try {
    for (const name of ["media", "embeddings"]) await mkdir(path.join(target, name), directoryOptions);
    for (const reference of references) {
      const [, kind, digest, extension] = resourceUri.exec(reference);
      if (!bytesLeft) throw new Error("Template is too large");
      const response = await service.media(sessionId, { reference, purpose: "download", range: `bytes=0-${bytesLeft - 1}` });
      const total = response.headers.get("Content-Range")?.split("/").at(-1);
      if (!response.ok || (response.status === 206 && (!total || Number(total) > bytesLeft))) {
        await response.body?.cancel();
        throw new Error("Unable to read a template asset within the size limit");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      bytesLeft -= bytes.length;
      if (bytesLeft < 0 || createHash("sha256").update(bytes).digest("hex") !== digest) {
        throw new Error("Invalid template asset bytes");
      }
      await writeFile(path.join(target, kind, `${digest}.${extension}`), bytes, fileOptions);
    }
    await writeFile(path.join(target, "content.json"), content, fileOptions);
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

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
        const snapshot = JSON.parse(opened.content);
        const facts = extractFacts(snapshot);
        if (!facts.pageCount) throw new Error("Empty presentation");
        await writeTemplatePackage(service, opened.sessionId, source, opened.content, snapshot);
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
