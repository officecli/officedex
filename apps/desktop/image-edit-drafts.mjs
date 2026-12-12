import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";

const prefix = "officedex.imageEdit.v1.";
const maxBytes = 64 * 1024;
const recordId = /^[A-Za-z0-9_:-]{1,128}$/;
const legacyFileId = /^document:(?:[A-Za-z0-9_.~!$&'()*+,:;=@-]|%[0-9a-fA-F]{2})+$/;

function filename(key) {
  if (typeof key !== "string" || key.length > 12600 || !key.startsWith(prefix)) throw new Error("Invalid draft key");
  const ids = JSON.parse(key.slice(prefix.length));
  if (!Array.isArray(ids) || ids.length !== 2 || ids.some(id => typeof id !== "string") ||
      !recordId.test(ids[0]) || !(recordId.test(ids[1]) || ids[1].length <= 12288 && legacyFileId.test(ids[1])) ||
      prefix + JSON.stringify(ids) !== key) throw new Error("Invalid draft IDs");
  return `${createHash("sha256").update(key).digest("hex")}.json`;
}

const fields = (obj, keys) => obj !== null && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).every(key => keys.includes(key));
const label = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

function validateSnapshot(raw) {
  if (typeof raw !== "string" || raw.length > maxBytes || Buffer.byteLength(raw) > maxBytes) throw new Error("Invalid draft size");
  const draft = JSON.parse(raw);
  if (!fields(draft, ["text", "image", "missing"]) || typeof draft.text !== "string" ||
      !Array.isArray(draft.missing) || draft.missing.length > 128 || !draft.missing.every(item => label(item, 1024))) {
    throw new Error("Invalid image draft");
  }
  const image = draft.image;
  if (!fields(image, ["modelId", "ratio", "resolution", "count", "width", "height", "style", "camera", "references"]) ||
      !label(image.modelId, 128) || !["auto", "1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9", "custom"].includes(image.ratio) ||
      !["1K", "2K", "4K"].includes(image.resolution) || ![1, 2, 3, 4].includes(image.count) ||
      ![image.width, image.height].every(n => n === undefined || Number.isInteger(n) && n > 0 && n <= 4096) ||
      !["auto", "photo", "cinematic", "illustration", "3d", "minimal"].includes(image.style) ||
      !Array.isArray(image.references) || image.references.length ||
      !fields(image.camera, ["body", "lens", "focal", "aperture", "enabled"]) || typeof image.camera.enabled !== "boolean" ||
      !["body", "lens", "focal", "aperture"].every(k => label(image.camera[k], 128))) throw new Error("Invalid image settings");
  return raw;
}

function directorySync(dir) {
  // Windows exposes atomic replacement but does not support opening directories for fsync.
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function createImageEditDraftStore(userData) {
  if (!path.isAbsolute(userData) || !lstatSync(userData).isDirectory()) throw new Error("Invalid draft profile");
  const root = realpathSync(userData);
  const dir = path.join(root, "image-edit-drafts.v1");
  function location(key, create) {
    const name = filename(key);
    if (realpathSync(root) !== root) throw new Error("Invalid draft profile");
    let entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry && create) {
      mkdirSync(dir, { mode: 0o700 });
      directorySync(root);
      entry = lstatSync(dir);
    }
    if (!entry) return;
    if (!entry.isDirectory() || realpathSync(dir) !== dir) throw new Error("Unsafe draft directory");
    const file = path.join(dir, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe draft file");
    return { file, stat };
  }
  return {
    read(key) {
      const loc = location(key, false);
      if (!loc?.stat) return null;
      const fd = openSync(loc.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = fstatSync(fd);
        if (stat.ino !== loc.stat.ino || stat.dev !== loc.stat.dev || !stat.isFile() || stat.nlink !== 1 ||
            stat.size > maxBytes) throw new Error("Invalid draft file");
        return validateSnapshot(readFileSync(fd, "utf8"));
      } finally { closeSync(fd); }
    },
    write(key, raw) {
      if (raw !== null) validateSnapshot(raw);
      const loc = location(key, raw !== null);
      if (raw === null) {
        if (loc?.stat) { unlinkSync(loc.file); directorySync(dir); }
        return true;
      }
      if (!loc.stat && readdirSync(dir).filter(name => name.endsWith(".json")).length >= 256) throw new Error("Draft limit reached");
      const tmp = path.join(dir, `.writing-${randomUUID()}`);
      const fd = openSync(tmp, "wx", 0o600);
      try {
        try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, loc.file);
        directorySync(dir);
      } finally {
        try { unlinkSync(tmp); } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      return true;
    },
  };
}

export function attachImageEditDrafts(ipc, trusted, store) {
  ipc.on("desktop:image-edit-draft", (event, operation, key, ...args) => {
    try {
      if (trusted(event)) {
        if (operation === "read" && !args.length) { event.returnValue = store.read(key); return; }
        if (operation === "write" && args.length === 1) { event.returnValue = store.write(key, args[0]); return; }
      }
    } catch { /* Always release the synchronous caller, without exposing profile paths. */ }
    event.returnValue = false;
  });
}
