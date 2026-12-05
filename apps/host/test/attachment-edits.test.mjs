import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAttachmentEdits } from "../src/attachment-edits.mjs";

test("a reviewed attachment restores exact revisions and refuses newer disk changes", async t => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "attachment-edit-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = { id: "file", folderId: "project", type: "doc", path: path.join(directory, "source.docx") };
  const root = path.join(directory, "reviews");
  const edits = createAttachmentEdits(root, id => id === file.id ? file : undefined);
  const prepare = () => edits.prepare({
    file, sessionId: "session", turnId: "turn", args: { find: "before", text: "after" },
  });
  const bytes = () => readFile(file.path, "utf8");
  await writeFile(file.path, "before");
  const rejected = await prepare();
  try {
    await writeFile(path.join(root, rejected.id, "working.docx"), "after");
    await writeFile(file.path, "external");
    await assert.rejects(rejected.commit(new AbortController().signal), { status: 409 });
    assert.equal(await bytes(), "external");
  } finally { rejected.dispose(); }
  assert.equal(edits.metadata(rejected.id), undefined);

  await writeFile(file.path, "before");
  const stage = await prepare();
  try {
    await writeFile(path.join(root, stage.id, "working.docx"), "after");
    await stage.commit(new AbortController().signal);
  } finally { stage.dispose(); }
  assert.equal(await bytes(), "after");
  const record = edits.metadata(stage.id);
  const toggle = applied => edits.toggle(stage.id, record, applied, replace => replace());
  await toggle(false);
  assert.equal(await bytes(), "before");
  await toggle(true);
  assert.equal(await bytes(), "after");
  await writeFile(file.path, "external");
  await assert.rejects(toggle(false), { status: 409 });
  assert.equal(await bytes(), "external");
});

test("a live editor can veto staging, committing, undoing and reapplying", async t => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "attachment-guard-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = { id: "doc", folderId: "project", type: "doc", path: path.join(directory, "source.docx") };
  const root = path.join(directory, "reviews");
  let dirty = true;
  const edits = createAttachmentEdits(root, () => file, (id, source, action) => {
    assert.equal(id, file.id);
    assert.equal(source, file.path);
    if (dirty) throw Object.assign(new Error("Unsaved edits"), { status: 409 });
    return action();
  });
  const prepare = () => edits.prepare({
    file, sessionId: "session", turnId: "turn", args: { find: "before", text: "after" },
  });
  await writeFile(file.path, "before");
  await assert.rejects(prepare(), { status: 409 });
  dirty = false;
  const stage = await prepare();
  try {
    await writeFile(path.join(root, stage.id, "working.docx"), "after");
    dirty = true;
    await assert.rejects(stage.commit(new AbortController().signal), { status: 409 });
    assert.equal(await readFile(file.path, "utf8"), "before");
    assert.equal(edits.metadata(stage.id), undefined);
    dirty = false;
    await stage.commit(new AbortController().signal);
  } finally { stage.dispose(); }
  const record = edits.metadata(stage.id);
  const toggle = applied => edits.toggle(stage.id, record, applied, replace => replace());
  dirty = true;
  await assert.rejects(toggle(false), { status: 409 });
  assert.equal(await readFile(file.path, "utf8"), "after");
  dirty = false;
  await toggle(false);
  dirty = true;
  await assert.rejects(toggle(true), { status: 409 });
  assert.equal(await readFile(file.path, "utf8"), "before");
});
