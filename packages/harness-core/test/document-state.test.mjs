import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { moveDocument, renameDocument, renamedDocument, resumeFailed } from "../src/document-state.ts";

test("rename preserves the extension and ID and rejects path components", () => {
  const record = { id: "id-9", name: "Q1.DOCX", path: "/work/Q1.DOCX", folderId: "f" };
  for (const name of [".", "..", "a/b", "a\\b", "", ".DOCX"]) assert.throws(() => renamedDocument(record, name), /Invalid/);
  assert.deepEqual(renamedDocument(record, "Q2.docx"), { ...record, path: "/work/Q2.DOCX", name: "Q2.DOCX" });
});
test("failed indexing rolls the disk rename back; project moves only change the index", async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "officedex-v2-dev-rename-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const document = { id: "stable", path: path.join(dir, "old.xlsx"), name: "old.xlsx", folderId: "f" };
  await fs.writeFile(document.path, "contents");
  const order = [];
  const io = {
    renameExclusive: async (from, to) => { await fs.link(from, to); await fs.unlink(from); order.push("disk"); },
    updateIndex: async record => { assert.equal(await fs.readFile(record.path, "utf8"), "contents"); order.push("index"); },
    relocateSession: async id => { assert.equal(id, document.id); order.push("session"); },
  };
  await assert.rejects(renameDocument(document, "new", { ...io, updateIndex: async () => { throw new Error("index failed"); } }), /index failed/);
  assert.deepEqual(await fs.readdir(dir), ["old.xlsx"]);
  assert.deepEqual(order, ["disk", "disk"]);
  order.length = 0;
  const next = await renameDocument(document, "new", io);
  assert.deepEqual(order, ["disk", "index", "session"]);
  const moved = await moveDocument(next, "another", io.updateIndex);
  assert.deepEqual(moved, { ...next, id: "stable", folderId: "another" });
  assert.deepEqual(await fs.readdir(dir), ["new.xlsx"]);
});
test("checkpoint resume preserves the original instruction, source, template and image setting", () => {
  const input = { prompt: "Quarterly report", sourceFile: "Q3.xlsx", template: "brand.pptx", resume_images: false };
  assert.deepEqual(resumeFailed(input, { retryable: true, resume_checkpoint: "checkpoint.json" }, "failed"),
    { ...input, resume_checkpoint: "checkpoint.json" });
  assert.throws(() => resumeFailed(input, { retryable: false, resume_checkpoint: "x" }, "failed"));
  assert.throws(() => resumeFailed(input, { retryable: true }, "failed"));
  assert.throws(() => resumeFailed(input, { retryable: true, resume_checkpoint: "x" }, "completed"));
});
