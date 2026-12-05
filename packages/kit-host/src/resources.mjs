import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";

const decompress = promisify(brotliDecompress);
export const maxPackedResourceBytes = 64 * 1024 * 1024;
export function packedResourcePath(digest) {
  if (!/^sha256-[a-zA-Z0-9+/]{43}=$/.test(digest)) throw new Error("Invalid resource digest");
  return join("officedex-br", Buffer.from(digest.slice(7), "base64").toString("hex"));
}

export class ResourceCache {
  #entries = new Map();
  #pending = new Map();
  #bytes = 0;
  #limit;
  #root;
  #hashes;

  static async open(directory, limit = 64 * 1024 * 1024) {
    const root = await realpath(directory);
    const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
    if (catalog.format !== 1 || !catalog.files || typeof catalog.files !== "object" || Array.isArray(catalog.files)) {
      throw new Error("Invalid editor resource catalog");
    }
    return new ResourceCache(root, catalog.files, limit);
  }

  constructor(root, hashes, limit) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid resource byte limit");
    this.#root = root;
    this.#hashes = new Map(Object.entries(hashes));
    this.#limit = limit;
  }

  get byteLength() { return this.#bytes; }

  async read(name) {
    if (!this.#hashes.has(name) || /[\\:\0]/.test(name) || name.split("/").some(s => !s || s === "." || s === "..")) {
      throw new Error("Unknown editor resource");
    }
    if (this.#entries.has(name)) {
      const bytes = this.#entries.get(name);
      this.#entries.delete(name);
      this.#entries.set(name, bytes);
      return Buffer.from(bytes);
    }
    if (!this.#pending.has(name)) {
      this.#pending.set(name, this.#load(name).finally(() => this.#pending.delete(name)));
    }
    return Buffer.from(await this.#pending.get(name));
  }

  async #load(name) {
    const digest = this.#hashes.get(name);
    let packed = false;
    const file = await realpath(join(this.#root, name)).catch(error => {
      if (error.code !== "ENOENT") throw error;
      packed = true;
      return realpath(join(this.#root, packedResourcePath(digest)));
    });
    if (!file.startsWith(this.#root + sep)) throw new Error("Resource outside editor directory");
    const stored = await readFile(file);
    const bytes = packed ? await decompress(stored, { maxOutputLength: maxPackedResourceBytes }) : stored;
    if ("sha256-" + createHash("sha256").update(bytes).digest("base64") !== digest) {
      throw new Error("Editor resource hash mismatch");
    }
    if (bytes.length && bytes.length <= this.#limit) {
      while (this.#bytes + bytes.length > this.#limit) {
        const oldest = this.#entries.keys().next().value;
        this.#bytes -= this.#entries.get(oldest).length;
        this.#entries.delete(oldest);
      }
      this.#entries.set(name, bytes);
      this.#bytes += bytes.length;
    }
    return bytes;
  }
}
