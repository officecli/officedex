import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { unzipSync } from "fflate";
import { ResourceCache, maxPackedResourceBytes, packedResourcePath } from "../packages/kit-host/src/resources.mjs";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const extension = /\.(?:woff2?|[to]t[fc]|eot|pfa|pfb|dfont|bdf|pcf|odttf|fntdata)(?:\.|$)/i;
const textFile = /\.(?:[cm]?js|css|html?|svg|json|map|ts|txt|md|xml|rels)$/i;
const fontMime = /^data:(?:font\/[\w.+-]+|application\/(?:x-)?font[\w.+-]*|application\/vnd.ms-fontobject)(?:;|,)/i;
const archiveName = /\.(?:zip|docx|xlsx|pptx|docm|xlsm|pptm|odt|ods|odp)$/i;
const sfntSignatures = ["OTTO", "true", "typ1", "\0\x01\0\0"];
const signatures = [...sfntSignatures, "wOFF", "wOF2", "ttcf"];
const maxFile = 256 * 1024 * 1024;
const minFont = 44;
const isBinary = name => /\.(?:wasm|bin|node|exe|dll|dylib|so|pak)$/i.test(name) ||
  /^(?:offline-kit-runtime|officecli|compose-worker|mop-convert|rg)$/.test(basename(name));

function sfntEnd(bytes, start, base) {
  if (bytes.length - start < 12) return 0;
  const tables = bytes.readUInt16BE(start + 4);
  if (tables < 4 || tables > 128 || bytes.length - start < 12 + 16 * tables) return 0;
  const power = 2 ** Math.floor(Math.log2(tables));
  if (bytes.readUInt16BE(start + 6) !== 16 * power ||
      bytes.readUInt16BE(start + 8) !== Math.log2(power) ||
      bytes.readUInt16BE(start + 10) !== 16 * (tables - power)) return 0;
  const required = new Set(["head", "cmap", "name"]);
  let end = 0;
  for (let pos = start + 12; pos < start + 12 + 16 * tables; pos += 16) {
    const tag = bytes.toString("latin1", pos, pos + 4);
    if (!/^[\x20-\x7e]{4}$/.test(tag)) return 0;
    const table = base + bytes.readUInt32BE(pos + 8);
    const length = bytes.readUInt32BE(pos + 12);
    if (table < (base === start ? start + 12 + 16 * tables : base + 12) || table + length > bytes.length) return 0;
    if (length) required.delete(tag);
    end = Math.max(end, table + length);
  }
  return required.size ? 0 : end;
}

function fontExtent(bytes, start) {
  if (bytes.length - start < minFont) return;
  const magic = bytes.toString("latin1", start, start + 4);
  if (magic === "wOFF" || magic === "wOF2") {
    const size = bytes.readUInt32BE(start + 8);
    const flavor = bytes.toString("latin1", start + 4, start + 8);
    const tables = bytes.readUInt16BE(start + 12);
    const header = magic === "wOFF" ? 44 : 48;
    if (![...sfntSignatures, "ttcf"].includes(flavor) || tables < 4 || tables > 128 ||
        bytes.readUInt16BE(start + 14) !== 0 || size < header || size > bytes.length - start) return;
    if (magic === "wOFF") {
      if (size < header + tables * 20) return;
      const required = new Set(["head", "cmap", "name"]);
      for (let pos = start + header; pos < start + header + tables * 20; pos += 20) {
        const tag = bytes.toString("latin1", pos, pos + 4);
        const offset = bytes.readUInt32BE(pos + 4);
        const compressed = bytes.readUInt32BE(pos + 8);
        const length = bytes.readUInt32BE(pos + 12);
        if (offset < header + tables * 20 || compressed > length || offset + compressed > size) return;
        if (length) required.delete(tag);
      }
      if (required.size) return;
    }
    return [magic.toLowerCase(), start + size];
  }
  if (magic === "ttcf") {
    const version = bytes.readUInt32BE(start + 4);
    const faces = bytes.readUInt32BE(start + 8);
    if (![65536, 131072].includes(version) || !faces || faces > 64 || start + 12 + 4 * faces > bytes.length) return;
    let end = start + 12 + 4 * faces;
    for (let face = 0; face < faces; face++) {
      const offset = start + bytes.readUInt32BE(start + 12 + 4 * face);
      if (offset < start + 12 + 4 * faces || !sfntSignatures.includes(bytes.toString("latin1", offset, offset + 4))) return;
      const faceEnd = sfntEnd(bytes, offset, start);
      if (!faceEnd) return;
      end = Math.max(end, faceEnd);
    }
    if (version === 131072 && start + 24 + 4 * faces <= bytes.length) {
      const dsigLength = bytes.readUInt32BE(start + 16 + 4 * faces);
      const dsigOffset = bytes.readUInt32BE(start + 20 + 4 * faces);
      if (dsigLength && dsigOffset + dsigLength <= bytes.length - start) end = Math.max(end, start + dsigOffset + dsigLength);
    }
    return ["ttc", Math.min(bytes.length, start + Math.ceil((end - start) / 4) * 4)];
  }
  if (sfntSignatures.includes(magic)) {
    const end = sfntEnd(bytes, start, start);
    if (end) return [magic === "OTTO" ? "otf" : "ttf", Math.min(bytes.length, start + Math.ceil((end - start) / 4) * 4)];
  }
  if (bytes.length - start >= 82 && bytes.readUInt16LE(start + 34) === 0x504c) {
    const size = bytes.readUInt32LE(start);
    if (size >= 82 && size <= bytes.length - start) return ["eot", start + size];
  }
}

function dataBytes(uri) {
  const comma = uri.indexOf(",");
  if (comma < 0) throw new Error("Malformed font URI");
  const body = uri.slice(comma + 1).replace(/%([a-f\d]{2})/ig, (_, value) => String.fromCharCode(parseInt(value, 16)));
  return /;base64$/i.test(uri.slice(0, comma)) ? Buffer.from(body, "base64") : Buffer.from(body, "latin1");
}

export function fontsInFile(file, bytes) {
  const fonts = new Map();
  const add = (data, format) => {
    const hash = sha256(data);
    fonts.set(hash, { sha256: hash, format });
  };
  const scanBinary = (data, nested = false) => {
    const whole = fontExtent(data, 0);
    if (whole) {
      add(nested ? data.subarray(0, whole[1]) : data, whole[0]);
      return true;
    }
    if (!nested) return false;
    for (const magic of signatures) {
      let start = -1;
      while ((start = data.indexOf(magic, start + 1, "latin1")) !== -1) {
        const found = fontExtent(data, start);
        if (found) {
          add(data.subarray(start, found[1]), found[0]);
          start = found[1] - 1;
        }
      }
    }
    return false;
  };
  if (scanBinary(bytes, isBinary(file))) return [...fonts.values()];
  // Unknown bytes with a font name still require provenance.
  if (extension.test(file)) add(bytes, "unrecognized");
  if (textFile.test(file)) {
    const text = bytes.toString("utf8");
    for (const match of text.matchAll(/\bdata:[^"'`()<>$\\\s]+/gi)) {
      if (!fontMime.test(match[0])) continue;
      if (text.startsWith("${", match.index + match[0].length)) continue;
      const data = dataBytes(match[0]);
      if (!scanBinary(data)) add(data, "unrecognized");
    }
    // Also recognize bare strings used by JS loaders and fonts inside base64 WASM.
    for (const match of text.matchAll(/[A-Za-z0-9+/_=-]{60,}/g)) {
      const value = match[0];
      if (!value.startsWith("AGFzb") && !/^(?:d09G|T1RU|AAEAAA|dHRjZ|dHJ1Z|dHlw)/.test(value)) continue;
      scanBinary(Buffer.from(value, "base64"), value.startsWith("AGFzb"));
    }
  }
  return [...fonts.values()];
}

function inspectContainers(path, bytes, emit, budget, inspectFile, depth = 0) {
  inspectFile?.(path, bytes);
  for (const font of fontsInFile(path, bytes)) emit(font, path);
  const zip = bytes.length >= 4 && [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0));
  if (!zip && !archiveName.test(path)) return;
  if (!zip || depth === 3) throw new Error(`Unreadable or nested archive in font inventory: ${path}`);
  const files = unzipSync(bytes, {
    filter({ name, originalSize }) {
      if (--budget.entries < 0 || originalSize > maxPackedResourceBytes ||
          (budget.bytes -= originalSize) < 0) throw new Error(`Archive exceeds font inventory limits: ${path}`);
      if (name.includes("\\") || name.split("/").some(part => part === "..")) {
        throw new Error(`Invalid archive member in font inventory: ${path}`);
      }
      return !name.endsWith("/");
    },
  });
  for (const [entry, contents] of Object.entries(files)) {
    inspectContainers(`${path}!/${entry}`, Buffer.from(contents), emit, budget, inspectFile, depth + 1);
  }
}

export async function walkReleaseFiles(root, visit, skip = () => false) {
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const file = join(dir, entry.name);
      const path = relative(root, file).split(sep).join("/");
      if (skip(path)) continue;
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        await visit(path, async () => {
          if ((await lstat(file)).size > maxFile) throw new Error(`Resource exceeds font inventory file limit: ${path}`);
          return readFile(file);
        });
      } else throw new Error(`Unexpected file type in release resources: ${path}`);
    }
  }
  await walk(root);
}

export async function scanReleaseFonts({ visitApp, resources, inspectFile }) {
  const fonts = new Map();
  async function inspect(path, read) {
    inspectContainers(path, await read(), ({ sha256, format }, location) => {
      if (!fonts.has(sha256)) fonts.set(sha256, { sha256, format, locations: [] });
      fonts.get(sha256).locations.push(location);
    }, { entries: 4096, bytes: maxFile }, inspectFile);
  }
  await visitApp((path, read) => inspect(`app.asar/${path}`, read));
  const catalogRoot = join(resources, "offline-editor", "resources");
  const catalogFile = join(catalogRoot, "catalog.json");
  if (!(await lstat(catalogFile)).isFile()) throw new Error("Missing regular Offline Editor catalog");
  const catalog = JSON.parse(await readFile(catalogFile, "utf8"));
  const cache = await ResourceCache.open(catalogRoot, 0);
  const packed = new Set();
  for (const [name, digest] of Object.entries(catalog.files)) {
    if (/[\\:\0]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..") ||
        name === "catalog.json" || name.startsWith("officedex-br/")) throw new Error(`Invalid editor catalog entry: ${name}`);
    const packedPath = packedResourcePath(digest);
    await inspect(`offline-editor/resources/${name}`, async () => {
      const loose = await lstat(join(catalogRoot, name)).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (loose && (!loose.isFile() || loose.size > maxPackedResourceBytes)) {
        throw new Error(`Invalid editor font inventory input: ${name}`);
      }
      if (!loose) {
        const compressed = await lstat(join(catalogRoot, packedPath));
        if (!compressed.isFile() || compressed.size > maxPackedResourceBytes) {
          throw new Error(`Invalid packed editor font inventory input: ${name}`);
        }
        packed.add(packedPath.split(sep).join("/"));
      }
      return cache.read(name);
    });
  }
  await walkReleaseFiles(catalogRoot, async path => {
    if (path === "catalog.json" || Object.hasOwn(catalog.files, path)) return;
    if (!packed.has(path)) throw new Error(`Uncataloged editor resource: ${path}`);
  });
  await walkReleaseFiles(resources, inspect, path =>
    path === "offline-editor/resources" || path === "licenses" || /^app\.asar(?:\.unpacked)?$/.test(path));
  return [...fonts.values()].map(font => ({ ...font, locations: [...new Set(font.locations)].sort() }))
    .sort((a, b) => a.sha256.localeCompare(b.sha256));
}
