import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { attachImageEditDrafts, createImageEditDraftStore } from "../image-edit-drafts.mjs";

const key = `officedex.imageEdit.v1.["folder:default","img-1"]`;
const raw = JSON.stringify({ text: "Keep the blue background", missing: ["logo.png"], image: {
  modelId: "auto", ratio: "auto", resolution: "2K", count: 1, style: "auto", references: [],
  camera: { enabled: false, body: "Arri Alexa 35", lens: "Zeiss Ultra Prime", focal: "35mm", aperture: "f/2.8" },
} });
function profile(t) {
  const root = mkdtempSync(path.join(tmpdir(), "officedex-image-drafts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("an acknowledged write survives immediate process kill and deletion survives reopening", { timeout: 10000 }, async t => {
  const root = profile(t);
  const setup = `import { createImageEditDraftStore } from ${JSON.stringify(new URL("../image-edit-drafts.mjs", import.meta.url).href)};
    const store = createImageEditDraftStore(process.argv[1]);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", setup +
    `process.on("message", () => {}); store.write(process.argv[2], process.argv[3]); process.send("saved");`, root, key, raw],
  { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const [ack] = await once(child, "message");
  assert.equal(ack, "saved");
  assert.equal(child.kill("SIGKILL"), true);
  const [code, signal] = await closed;
  if (process.platform !== "win32") assert.deepEqual([code, signal], [null, "SIGKILL"]);
  const fresh = spawnSync(process.execPath, ["--input-type=module", "-e", setup +
    `process.stdout.write(store.read(process.argv[2]));`, root, key], { encoding: "utf8" });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fresh.stdout, raw);
  const store = createImageEditDraftStore(root);
  assert.equal(store.read(key.replace("folder:default", "other-project")), null);
  assert.equal(store.read(key.replace("img-1", "img-2")), null);
  const dir = path.join(root, "image-edit-drafts.v1");
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
  }
  assert.equal(store.write(key, null), true);
  assert.equal(createImageEditDraftStore(root).read(key), null);
});

test("sync IPC admits only trusted requests with the accepted key and snapshot schema", t => {
  const root = profile(t);
  const store = createImageEditDraftStore(root);
  let handle;
  const main = {};
  attachImageEditDrafts({ on(channel, fn) { assert.equal(channel, "desktop:image-edit-draft"); handle = fn; } },
    e => e.frame === main, store);
  const call = (frame, ...args) => {
    const event = { frame };
    handle(event, ...args);
    return event.returnValue;
  };
  assert.equal(call({}, "write", key, raw), false);
  assert.equal(call(main, "write", key, raw), true);
  assert.equal(call({}, "read", key), false);
  assert.equal(call(main, "read", key, raw), false);
  for (const invalid of [raw.replace('"count":1', '"count":12'), raw.replace('"references":[]', '"references":["any-path"]'),
    raw.replace('"text":', '"extra":0,"text":'), "x".repeat(65537), "{}", undefined]) {
    assert.equal(call(main, "write", key, invalid), false);
  }
  assert.equal(call(main, "write", key.replace("img-1", "../file"), raw), false);
  assert.equal(call(main, "read", key), raw);
  const dir = path.join(root, "image-edit-drafts.v1");
  const file = path.join(dir, readdirSync(dir)[0]);
  rmSync(file);
  symlinkSync(root, file, "dir");
  assert.equal(call(main, "write", key, raw), false);
  assert.equal(call(main, "read", key), false);
});
