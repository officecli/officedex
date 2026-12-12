import assert from "node:assert/strict";
import { watch } from "node:fs";
import { copyFile, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { KitClient } from "../src/client.mjs";

if (!process.argv[2]) throw new Error("usage: node smoke/import.mjs <offline-kit-runtime>");
const binary = await realpath(process.argv[2]);
const fixtures = new URL("../../../e2e/fixtures/", import.meta.url);
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-import-"));
const target = path.join(work, "current.docx");
const client = KitClient.launch(binary, path.join(work, "kit"));
try {
  await copyFile(new URL("qa26/original.docx", fixtures), target);
  const opened = await client.request("open", { path: target });
  assert.equal(opened.suite, "document");
  const marker = "QA24 visible document";
  assert.ok(!opened.content.includes(marker));
  const replacement = path.join(work, "replacement.docx");
  await copyFile(new URL("qa24/visible.docx", fixtures), replacement);
  const originalInode = (await stat(target)).ino;
  const changed = Promise.withResolvers();
  const timeout = setTimeout(() => changed.reject(new Error("No filesystem replacement observed")), 5000);
  const watcher = watch(work, (_event, filename) => {
    if (filename && filename !== path.basename(target) && filename !== path.basename(replacement)) return;
    stat(target).then(info => { if (info.ino !== originalInode) changed.resolve(); }, error => {
      if (error.code !== "ENOENT") changed.reject(error);
    });
  });
  watcher.on("error", changed.reject);
  try {
    await Promise.all([changed.promise, rename(replacement, target)]);
  } finally {
    clearTimeout(timeout);
    watcher.close();
  }
  const binding = { documentId: opened.documentId };
  const beforeImport = await client.request("content", binding);
  assert.ok(!beforeImport.content.includes(marker));
  const imported = await client.request("import", binding);
  assert.equal(imported.documentId, opened.documentId);
  assert.equal(imported.unsaved, false);
  assert.ok(imported.content.includes(marker));
  const cached = await client.request("content", binding);
  assert.equal(cached.content, imported.content);
  console.log("Filesystem replacement imported into the original Kit document and read back.");
} finally {
  await client.close();
  await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
