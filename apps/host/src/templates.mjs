import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileFingerprint, isAssetId } from "../../../packages/contracts/src/native-assets.ts";
import { TemplateLearningError } from "./template-learning.mjs";

const collection = "/v1/pptx-templates";
const templateId = /^tpl-[a-z0-9][a-z0-9-]{0,122}$/;
const summaryFile = "template.json";
const maxLegacyMetadata = 1024 * 1024;
const maxLegacyEntries = 8192;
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

async function canonicalDirectory(directory) {
  try { return (await inspect(directory))?.isDirectory() && await realpath(directory) === directory; }
  catch (cause) {
    if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return false;
    throw cause;
  }
}

async function safeLegacyTree(directory) {
  const pending = [directory];
  let remaining = maxLegacyEntries;
  while (pending.length) {
    const current = pending.pop();
    if (!await canonicalDirectory(current)) return false;
    for await (const entry of await opendir(current)) {
      if (--remaining < 0) return false;
      const path = join(current, entry.name);
      const stat = await inspect(path);
      if (stat?.isDirectory()) pending.push(path);
      else if (!stat || !fileFingerprint(stat)) return false;
    }
  }
  return true;
}

async function readSmallJson(path) {
  const stat = await inspect(path);
  if (!stat) return;
  const fingerprint = fileFingerprint(stat);
  if (!fingerprint || stat.size > maxLegacyMetadata) throw error(403, "Unsafe template metadata");
  const handle = await openRegular(path, fingerprint);
  try {
    const bytes = Buffer.alloc(Number(stat.size));
    const result = await handle.read({ buffer: bytes });
    if (result.bytesRead !== bytes.length || fileFingerprint(await handle.stat({ bigint: true })) !== fingerprint) {
      throw error(409, "Template metadata changed while reading");
    }
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function legacyMetadata(path) {
  try {
    const value = await readSmallJson(path);
    return object(value) ? value : undefined;
  } catch (cause) {
    if (cause instanceof SyntaxError || cause.status === 403) return;
    throw cause;
  }
}

const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const label = value => typeof value === "string" && value.length <= 512 && value.trim() && !/[\x00-\x1f\x7f]/.test(value)
  ? value.trim() : undefined;
const labels = value => Array.isArray(value) ? value.slice(0, 128).map(label).filter(Boolean) : [];

function legacyDate(value, fallback) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

async function nonemptyFile(path) {
  const stat = await inspect(path);
  return stat?.isFile() && stat.nlink === 1n && stat.size > 0n;
}

async function readLegacyPackage(directory, id) {
  const root = await inspect(directory);
  if (!root?.isDirectory() || !await safeLegacyTree(directory)) return;
  const source = await inspect(join(directory, "source.pptx"));
  if (!source || !fileFingerprint(source) || !source.size) return;
  const metadata = await legacyMetadata(join(directory, summaryFile));
  const summary = metadata && (metadata.id === undefined || metadata.id === id) ? metadata : {};
  const analysis = await legacyMetadata(join(directory, "analysis.json"));
  const skill = join(directory, "skill");
  const mop = join(directory, "source.mop");
  const handbook = (await inspect(skill))?.isDirectory() && await legacyMetadata(join(skill, "handbook.json"));
  const pages = Array.isArray(handbook?.pages) ? handbook.pages.filter(page => nonNegativeInteger(page?.index) > 0) : [];
  const ready = pages.length > 0 && (await inspect(mop))?.isDirectory() &&
    await nonemptyFile(join(mop, "content.json")) && await nonemptyFile(join(skill, "SKILL.md"));
  const originalName = label(summary.sourceFileName);
  const sourceFileName = originalName && !/[\\/]/.test(originalName) && extname(originalName).toLowerCase() === ".pptx"
    ? originalName : "source.pptx";
  const warnings = [...new Set([...labels(summary.warnings), ...labels(analysis?.warnings)])];
  if (!ready) warnings.push("The legacy template has no usable learned package. Import its source again to use it for generation.");
  const pageCount = nonNegativeInteger(summary.pageCount) || nonNegativeInteger(analysis?.pageCount) || pages.length;
  return {
    id, name: label(summary.name) ?? (sourceFileName === "source.pptx" ? id : basename(sourceFileName, extname(sourceFileName))),
    sourceFileName, localAssetDir: directory, status: ready ? "ready" : "imported",
    ...(typeof summary.sourceSha256 === "string" && /^[a-f0-9]{64}$/i.test(summary.sourceSha256) && { sourceSha256: summary.sourceSha256 }),
    version: nonNegativeInteger(summary.version) || 1,
    ...(pageCount > 0 && { pageCount }),
    supportedPageTypes: [...new Set([...labels(summary.supportedPageTypes), ...pages.map(page => label(page.pageKind)).filter(Boolean)])],
    assetCounts: Object.fromEntries(["logo", "icons", "images", "decorative"]
      .map(key => [key, nonNegativeInteger(summary.assetCounts?.[key])])),
    warnings,
    createdAt: legacyDate(summary.createdAt, new Date(Number(source.birthtimeMs)).toISOString()),
    updatedAt: legacyDate(summary.updatedAt, new Date(Number(source.mtimeMs)).toISOString()),
  };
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

  async function legacyLibraries(userData) {
    // Section 4.5 and the physical location used by the 1.x importer.
    const candidates = [join(userData, "pptx-templates"), join(userData, "workspace", "ppt-templates")];
    const roots = [];
    for (const directory of candidates) {
      if (await canonicalDirectory(directory)) roots.push(directory);
    }
    return roots;
  }

  async function readLegacyTemplate(roots, id) {
    for (const root of roots) {
      try {
        const summary = await readLegacyPackage(join(root, id), id);
        if (summary) return summary;
      } catch (cause) {
        if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR" && cause.status !== 409) throw cause;
      }
    }
  }

  function overlayDirectory(library) {
    return join(library, ".legacy");
  }

  async function readOverlay(library, id) {
    const directory = overlayDirectory(library);
    if (!await inspect(directory)) return;
    if (!await canonicalDirectory(directory)) throw error(403, "Unsafe legacy template overlay");
    const record = await readSmallJson(join(directory, `${id}.json`));
    if (record === undefined) return;
    if (!object(record)) throw error(500, "Invalid legacy template overlay");
    if (record.deleted === true) return { deleted: true };
    if (!label(record.name) || !legacyDate(record.updatedAt, undefined)) throw error(500, "Invalid legacy template overlay");
    return { name: record.name, updatedAt: record.updatedAt };
  }

  async function writeOverlay(library, id, value) {
    const directory = overlayDirectory(library);
    await ensureDirectory(directory);
    if (!await canonicalDirectory(directory)) throw error(403, "Unsafe legacy template overlay");
    const staging = await mkdtemp(join(directory, ".pending-"));
    try {
      const file = join(staging, summaryFile);
      await writeFile(file, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
      await rename(file, join(directory, `${id}.json`));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function visibleLegacyTemplate(library, roots, id) {
    if (!roots.length) return;
    const overlay = await readOverlay(library, id);
    if (overlay?.deleted) return;
    const summary = await readLegacyTemplate(roots, id);
    if (summary) return { ...summary, ...overlay };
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
    const { library, userData } = location;
    if (method === "POST") return importTemplate(location, body);
    const roots = await legacyLibraries(userData);
    if (!id) {
      const entries = await readdir(library, { withFileTypes: true });
      const summaries = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !templateId.test(entry.name)) continue;
        const summary = await readTemplate(library, entry.name);
        if (summary) summaries.push(summary);
      }
      const known = new Set(summaries.map(summary => summary.id));
      for (const root of roots) {
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || !templateId.test(entry.name) || known.has(entry.name)) continue;
          known.add(entry.name);
          const summary = await visibleLegacyTemplate(library, roots, entry.name);
          if (summary) summaries.push(summary);
        }
      }
      summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      return ok(summaries);
    }

    const current = await readTemplate(library, id);
    if (method === "DELETE") {
      if (await visibleLegacyTemplate(library, roots, id)) await writeOverlay(library, id, { deleted: true });
      return current ? removeTemplate(library, id) : noContent;
    }
    const summary = current ?? await visibleLegacyTemplate(library, roots, id);
    if (!summary) throw error(404, "Unknown template");
    if (method === "GET") return ok(summary);

    const name = displayName(body?.name);
    if (summary.name === name) return ok(summary);
    const updatedAt = new Date().toISOString();
    if (!current) {
      if (!label(name)) throw error(400, "Invalid template name");
      await writeOverlay(library, id, { name, updatedAt });
      return ok({ ...summary, name, updatedAt });
    }
    const { localAssetDir, ...metadata } = { ...summary, name, updatedAt };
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
