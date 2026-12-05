import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileFingerprint, isAssetId } from "../../packages/contracts/src/native-assets.ts";

export const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".gif", "image/gif"], [".avif", "image/avif"], [".bmp", "image/bmp"],
  [".tif", "image/tiff"], [".tiff", "image/tiff"],
]);
const referenceExtensions = ["png", "jpg", "jpeg", "webp"];
const maxReferenceBytes = 20 * 1024 * 1024;
const maxLibraryImageBytes = 64 * 1024 * 1024;
const attachmentExtensions = ["docx", "xlsx", "pptx", ...Array.from(imageTypes.keys(), ext => ext.slice(1))];
export const assetFilters = new Map([
  ["attachments", { name: "Documents and images", extensions: attachmentExtensions }],
  ["references", { name: "Reference images", extensions: referenceExtensions }],
]);
const templateFilter = { name: "PowerPoint", extensions: ["pptx"] };

function regular(stat) {
  return stat.isFile() && stat.nlink === 1;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

export async function readImageBytes(file, limit = maxLibraryImageBytes) {
  const type = imageTypes.get(path.extname(file).toLowerCase());
  if (!type) throw new Error("Unsupported image file");
  const before = await lstat(file);
  if (!regular(before) || await realpath(file) !== file) throw new Error("Unsafe image file");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!regular(stat) || !sameFile(before, stat) || stat.size === 0 || stat.size > limit) {
      throw new Error("Invalid image size or file");
    }
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Image changed during read");
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error("Image changed during read");
    }
    return { bytes, type };
  } finally {
    await handle.close();
  }
}

function validReference(bytes, extension) {
  const matches = (offset, signature) => signature.every((value, index) => bytes[offset + index] === value);
  switch (extension) {
    case "png": return matches(0, [137, 80, 78, 71, 13, 10, 26, 10]);
    case "jpg":
    case "jpeg": return matches(0, [255, 216, 255]);
    case "webp": return matches(0, [82, 73, 70, 70]) && matches(8, [87, 69, 66, 80]);
    default: return false;
  }
}

export function createNativeAssets({ dataDir, choose, grant, grantTemplate }) {
  const selectedTemplates = new Map();

  async function referenceDirectory() {
    const root = path.join(await realpath(dataDir), "image-references");
    await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw new Error("Unsafe image reference directory");
    return root;
  }

  async function storeReference(bytes, name) {
    const extension = path.extname(name).slice(1).toLowerCase();
    if (!(bytes instanceof Uint8Array) || bytes.length > maxReferenceBytes || !validReference(bytes, extension)) {
      throw new Error("Unsupported image reference");
    }
    const directory = path.join(await referenceDirectory(), randomUUID());
    await mkdir(directory, { mode: 0o700 });
    const file = path.join(directory, name);
    try {
      await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
      return file;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    async pick(kind) {
      const filter = assetFilters.get(kind);
      if (!filter) throw new Error("Unknown native asset picker");
      const files = await choose(filter, true);
      if (files === null || files.length === 0) return null;
      const selected = [];
      for (const file of new Set(files)) {
        const canonical = await realpath(file);
        if (!filter.extensions.includes(path.extname(canonical).slice(1).toLowerCase())) {
          throw new Error("Unsupported file selection");
        }
        if (kind === "references") {
          const { bytes } = await readImageBytes(canonical, maxReferenceBytes);
          selected.push(await storeReference(bytes, path.basename(canonical)));
        } else {
          selected.push(await grant(canonical));
        }
      }
      return selected;
    },
    async pickTemplateSource() {
      const [file] = await choose(templateFilter, false) ?? [];
      if (!file) return null;
      const canonical = await realpath(file);
      const fingerprint = fileFingerprint(await lstat(canonical, { bigint: true }));
      if (path.extname(canonical).toLowerCase() !== ".pptx" || !fingerprint) throw new Error("Invalid template source");
      if (selectedTemplates.size === 256) selectedTemplates.delete(selectedTemplates.keys().next().value);
      const selectionId = randomUUID();
      selectedTemplates.set(selectionId, { file: canonical, fingerprint });
      return { selectionId, fileName: path.basename(canonical) };
    },
    async grantTemplateSource(selectionId) {
      const selected = selectedTemplates.get(selectionId);
      if (!selected) throw new Error("Choose the template source in the file picker");
      const { file, fingerprint } = selected;
      const current = await lstat(file, { bigint: true });
      if (fileFingerprint(current) !== fingerprint || await realpath(file) !== file) {
        selectedTemplates.delete(selectionId);
        throw new Error("Choose the changed template source again");
      }
      return grantTemplate(file, fingerprint);
    },
    importImageReference(bytes, extension) {
      if (!referenceExtensions.includes(extension)) throw new Error("Unsupported image reference extension");
      return storeReference(bytes, `pasted-image.${extension}`);
    },
    async readImageReference(file) {
      if (typeof file !== "string" || !path.isAbsolute(file) || path.normalize(file) !== file) {
        throw new Error("Invalid image reference path");
      }
      const root = await referenceDirectory();
      const directory = path.dirname(file);
      if (path.dirname(directory) !== root || !isAssetId(path.basename(directory)) ||
          !referenceExtensions.includes(path.extname(file).slice(1).toLowerCase())) {
        throw new Error("Image reference is outside Desktop storage");
      }
      return readImageBytes(file, maxReferenceBytes);
    },
  };
}
