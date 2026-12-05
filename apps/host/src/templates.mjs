import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileFingerprint, isAssetId } from "../../../packages/contracts/src/native-assets.ts";
import { TemplateLearningError } from "./template-learning.mjs";

const collection = "/v1/pptx-templates";
const templateId = /^tpl-[a-z0-9][a-z0-9-]{0,122}$/;
const summaryFile = "template.json";
const error = (status, message, cause) => Object.assign(new Error(message, { cause }), { status });
const ok = body => ({ status: 200, body });
const noContent = { status: 204, body: undefined };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

async function inspect(path) {
  try { return await lstat(path, { bigint: true }); }
  catch (cause) {
    if (cause?.code === "ENOENT") return undefined;
    throw cause;
  }
}

async function ensureDirectory(path) {
  await mkdir(path, { mode: 0o700 }).catch(cause => {
    if (cause?.code !== "EEXIST") throw cause;
  });
  if (!(await inspect(path))?.isDirectory()) throw error(403, "Unsafe template storage directory");
}

function checkId(id) {
  if (typeof id !== "string" || !templateId.test(id)) throw error(400, "Invalid template ID");
  return id;
}

function displayName(name) {
  if (typeof name !== "string" || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
    throw error(400, "Invalid template name");
  }
  return name.trim();
}

function isWithin(root, path) {
  const route = relative(root, path);
  return route !== "" && route !== ".." && !route.startsWith(`..${sep}`) && !isAbsolute(route);
}

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function openRegular(path, fingerprint) {
  const handle = await open(path, readFlags);
  try {
    if (fileFingerprint(await handle.stat({ bigint: true })) !== fingerprint) {
      throw error(409, "Template file changed while opening");
    }
    return handle;
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}

/** The Host's native picker may authorize external paths by their canonical spelling. */
export function createTemplates(root, { authorizeSource = () => false, consumeTemplateSource = () => undefined, learnTemplate } = {}) {
  const suppliedRoot = resolve(root);
  let dataRoot;
  let catalog = Promise.resolve();
  let imports = Promise.resolve();
  const shutdown = new AbortController();

  async function directories() {
    if (!dataRoot) await mkdir(suppliedRoot, { recursive: true, mode: 0o700 });
    if (!(await inspect(suppliedRoot))?.isDirectory()) throw error(403, "Unsafe template data root");
    const userData = await realpath(suppliedRoot);
    if (dataRoot && dataRoot !== userData) throw error(403, "Template data root changed");
    dataRoot = userData;
    const v2 = join(userData, "v2");
    await ensureDirectory(v2);
    const library = join(v2, "pptx-templates");
    await ensureDirectory(library);
    return { userData, library };
  }

  async function readTemplate(library, id) {
    const dir = join(library, id);
    const directory = await inspect(dir);
    if (!directory) return undefined;
    if (!directory.isDirectory()) throw error(403, "Unsafe template directory");
    const path = join(dir, summaryFile);
    const stat = await inspect(path);
    const fingerprint = stat && fileFingerprint(stat);
    if (!fingerprint) throw error(500, "Template metadata is unavailable");
    const handle = await openRegular(path, fingerprint);
    try {
      const summary = JSON.parse(await handle.readFile("utf8"));
      if (!object(summary) || summary.id !== id || typeof summary.createdAt !== "string") {
        throw error(500, "Invalid template metadata");
      }
      return { ...summary, localAssetDir: dir };
    } finally {
      await handle.close();
    }
  }

  async function importTemplate({ userData, library }, body) {
    shutdown.signal.throwIfAborted();
    const sourcePath = body?.sourcePath;
    if (!object(body) || typeof sourcePath !== "string" || !isAbsolute(sourcePath) ||
        sourcePath.includes("\0") || sourcePath.split(/[\\/]/).some(part => part === "." || part === "..") ||
        extname(sourcePath).toLowerCase() !== ".pptx") {
      throw error(400, "Expected an absolute path to a .pptx file");
    }
    const sourceFileName = basename(sourcePath);
    const name = displayName(body.name ?? basename(sourcePath, extname(sourcePath)));
    const requested = resolve(sourcePath);
    let selectedFingerprint;
    if (Object.hasOwn(body, "sourceGrant")) {
      if (!isAssetId(body.sourceGrant)) throw error(400, "Invalid template source grant");
      selectedFingerprint = consumeTemplateSource(body.sourceGrant, requested);
      if (!selectedFingerprint) throw error(403, "Choose the template source again");
    }
    const external = !isWithin(userData, requested) && !isWithin(suppliedRoot, requested);
    if (external && !selectedFingerprint && await authorizeSource(requested) !== true) {
      throw error(403, "Template source is outside the authorized directory");
    }
    const source = await realpath(requested).catch(cause => {
      if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR") throw error(404, "Template source not found");
      if (cause?.code === "ELOOP") throw error(403, "Unsafe template source");
      throw cause;
    });
    if (selectedFingerprint && source !== requested) throw error(409, "Template source changed after it was selected");
    if (!isWithin(userData, source) && !(external && source === requested) && await authorizeSource(source) !== true) {
      throw error(403, "Template source is outside the authorized directory");
    }
    const before = await inspect(source);
    if (!before) throw error(404, "Template source not found");
    if (!before.isFile() || extname(source).toLowerCase() !== ".pptx") {
      throw error(400, "Expected a regular .pptx file");
    }
    const fingerprint = fileFingerprint(before);
    if (!fingerprint) throw error(403, "Expected an unlinked template source");
    if (selectedFingerprint && fingerprint !== selectedFingerprint) throw error(409, "Template source changed after it was selected");

    const id = `tpl-${randomUUID()}`;
    const dir = join(library, id);
    const staging = await mkdtemp(join(library, ".import-"));
    try {
      const handle = await openRegular(source, fingerprint);
      const hash = createHash("sha256");
      let remaining = before.size;
      try {
        await pipeline(handle.createReadStream({ autoClose: false }), async function* (chunks) {
          for await (const chunk of chunks) {
            remaining -= BigInt(chunk.length);
            if (remaining < 0n) throw error(409, "Template source changed while copying");
            hash.update(chunk);
            yield chunk;
          }
        }, createWriteStream(join(staging, "source.pptx"), { flags: "wx", mode: 0o600, flush: true }),
        { signal: shutdown.signal });
        if (remaining !== 0n || fileFingerprint(await handle.stat({ bigint: true })) !== fingerprint) {
          throw error(409, "Template source changed while copying");
        }
      } finally {
        await handle.close();
      }
      const now = new Date().toISOString();
      const summary = {
        id, name, sourceFileName, sourceSha256: hash.digest("hex"), status: "imported", version: 1,
        supportedPageTypes: [], assetCounts: { logo: 0, icons: 0, images: 0, decorative: 0 },
        warnings: [], createdAt: now, updatedAt: now,
      };
      if (learnTemplate) {
        shutdown.signal.throwIfAborted();
        let learned;
        try {
          learned = await learnTemplate(join(staging, "source.pptx"), shutdown.signal);
        } catch (cause) {
          shutdown.signal.throwIfAborted();
          summary.status = "failed";
          summary.warnings.push(cause instanceof TemplateLearningError ||
            cause?.message?.startsWith("This OfficeCLI build lacks template analysis")
            ? cause.message : "Template analysis failed. Check the source, Offline Kit, and OfficeCLI provider.");
        }
        if (learned) {
          const { facts, analysis } = learned;
          await mkdir(join(staging, "skill"), { mode: 0o700 });
          await writeFile(join(staging, "skill", "SKILL.md"),
            "# Presentation template\n\nReuse original slides, layouts, and visual assets. Fill the text slots described " +
            "in the handbook with new content. Keep fixed elements and honor the requested slide count.\n",
            { flag: "wx", mode: 0o600, flush: true });
          const files = [
            ["template-facts.json", facts],
            ["visual-profile.json", analysis.visualProfile ?? {}],
            ["layout-library.json", { version: 1, status: "llm", pageCount: facts.pageCount, layouts: analysis.layouts ?? [] }],
            ["skill/handbook.json", analysis.handbook],
          ];
          for (const [file, value] of files) {
            await writeFile(join(staging, file), JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
          }
          summary.status = "ready";
          summary.pageCount = facts.pageCount;
          for (const slide of facts.slides) {
            for (const picture of slide.pictures) summary.assetCounts[picture.logo ? "logo" : "images"]++;
          }
          summary.warnings.push(...facts.warnings);
        }
        summary.updatedAt = new Date().toISOString();
      }
      shutdown.signal.throwIfAborted();
      await writeFile(join(staging, summaryFile), JSON.stringify(summary), { flag: "wx", mode: 0o600, flush: true });
      await rename(staging, dir);
      return { status: 201, body: { ...summary, localAssetDir: dir } };
    } catch (cause) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
  }

  async function removeTemplate(library, id) {
    const dir = join(library, id);
    if (!await readTemplate(library, id)) return noContent;
    const staging = await mkdtemp(join(library, ".delete-"));
    try {
      await rename(dir, join(staging, id));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return noContent;
  }

  async function dispatch({ method, id, body }) {
    const location = await directories();
    const { library } = location;
    if (method === "POST") return importTemplate(location, body);
    if (method === "DELETE") return removeTemplate(library, id);
    if (!id) {
      const entries = await readdir(library, { withFileTypes: true });
      const summaries = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !templateId.test(entry.name)) continue;
        const summary = await readTemplate(library, entry.name);
        if (summary) summaries.push(summary);
      }
      summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      return ok(summaries);
    }

    const summary = await readTemplate(library, id);
    if (!summary) throw error(404, "Unknown template");
    if (method === "GET") return ok(summary);

    const name = displayName(body?.name);
    if (summary.name === name) return ok(summary);
    const { localAssetDir, ...metadata } = { ...summary, name, updatedAt: new Date().toISOString() };
    const staging = await mkdtemp(join(library, ".rename-"));
    try {
      const replacement = join(staging, summaryFile);
      await writeFile(replacement, JSON.stringify(metadata), { flag: "wx", mode: 0o600, flush: true });
      await rename(replacement, join(localAssetDir, summaryFile));
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    return ok({ ...metadata, localAssetDir });
  }

  return {
    async close() {
      shutdown.abort();
      await Promise.all([catalog, imports]);
    },
    async route({ method, pathname, body }) {
      let id;
      if (pathname === collection) {
        if (method === "DELETE") id = checkId(body?.id);
        else if (method !== "GET" && method !== "POST") throw error(405, "Unsupported template operation");
      } else if (pathname.startsWith(`${collection}/`)) {
        const segment = pathname.slice(collection.length + 1);
        if (!segment || segment.includes("/")) return undefined;
        try { id = checkId(decodeURIComponent(segment)); }
        catch (cause) { throw error(400, "Invalid template ID", cause); }
        if (method !== "GET" && method !== "PATCH" && method !== "DELETE") {
          throw error(405, "Unsupported template operation");
        }
      } else {
        return undefined;
      }
      if (shutdown.signal.aborted) throw error(503, "Template library is closing");
      // Imports analyze a private copy and atomically publish a new ID. Catalog
      // operations can continue while that work is in progress.
      const importing = method === "POST";
      const task = (importing ? imports : catalog).then(() => dispatch({ method, id, body }));
      if (importing) imports = task.catch(() => {});
      else catalog = task.catch(() => {});
      try { return await task; }
      catch (cause) {
        if (Number.isInteger(cause?.status)) throw cause;
        throw error(500, "Template library operation failed", cause);
      }
    },
  };
}
