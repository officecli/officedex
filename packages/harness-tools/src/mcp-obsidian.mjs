import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";

const BLOCKED_DIRS = new Set([".obsidian", ".git"]);
const MAX_NOTES_WALK = 5000;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const CONTROLS = /[\u0000-\u001f\u007f]/;

const tool = (name, description, readOnlyHint, properties, required = []) => ({
  name,
  description,
  annotations: { readOnlyHint },
  inputSchema: { type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) },
});

export const OBSIDIAN_TOOLS = [
  tool(
    "obsidian_list_notes",
    "List Markdown notes inside authorized Obsidian vault(s), sorted by last modified time.",
    true,
    {
      vault: { type: "string", description: "Optional vault name when multiple vaults are configured." },
      folder: { type: "string", description: "Optional relative folder path inside the vault." },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Max notes to return (default 50)." },
    },
  ),
  tool(
    "obsidian_search_notes",
    "Search Markdown notes across authorized Obsidian vault(s) by title, full-text query, or #tag.",
    true,
    {
      query: { type: "string", description: "Search keywords matching title, path, frontmatter, or body." },
      vault: { type: "string", description: "Optional vault name to narrow the search." },
      tag: { type: "string", description: "Optional tag filter (with or without leading #)." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Max matches to return (default 20)." },
    },
    ["query"],
  ),
  tool(
    "obsidian_read_note",
    "Read an Obsidian Markdown note including parsed YAML frontmatter, outgoing [[wikilinks]], and incoming backlinks.",
    true,
    {
      path: { type: "string", description: "Relative path (e.g. 'Projects/Roadmap.md') or note name." },
      vault: { type: "string", description: "Optional vault name when multiple vaults are configured." },
    },
    ["path"],
  ),
  tool(
    "obsidian_list_tags",
    "List tags across authorized Obsidian vault(s) with note counts.",
    true,
    {
      vault: { type: "string", description: "Optional vault name to scope tag aggregation." },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Max tags to return (default 100)." },
    },
  ),
  tool(
    "obsidian_create_note",
    "Create a new Markdown note inside an authorized Obsidian vault. Never overwrites existing notes.",
    false,
    {
      path: { type: "string", description: "Relative Markdown note path inside the vault (e.g. 'Inbox/Summary.md')." },
      content: { type: "string", description: "Markdown body content to write." },
      vault: { type: "string", description: "Target vault name (required when multiple vaults are configured)." },
      tags: { type: "array", items: { type: "string" }, description: "Optional tags to include in YAML frontmatter." },
      frontmatter: { type: "object", description: "Optional extra YAML frontmatter key-value pairs." },
    },
    ["path", "content"],
  ),
  tool(
    "obsidian_append_note",
    "Append Markdown content to an existing Obsidian note (optionally under a specific # heading).",
    false,
    {
      path: { type: "string", description: "Relative path to an existing Markdown note." },
      content: { type: "string", description: "Markdown content to append." },
      vault: { type: "string", description: "Target vault name (required when multiple vaults are configured)." },
      heading: { type: "string", description: "Optional heading text to append under (without leading #)." },
    },
    ["path", "content"],
  ),
];

export function defaultObsidianConfigPath({ env = process.env, platform = process.platform, homeDir = homedir() } = {}) {
  if (env.OFFICEDEX_OBSIDIAN_CONFIG_PATH) return env.OFFICEDEX_OBSIDIAN_CONFIG_PATH;
  if (platform === "darwin") return join(homeDir, "Library", "Application Support", "obsidian", "obsidian.json");
  if (platform === "win32") return join(env.APPDATA || join(homeDir, "AppData", "Roaming"), "obsidian", "obsidian.json");
  return join(env.XDG_CONFIG_HOME || join(homeDir, ".config"), "obsidian", "obsidian.json");
}

export function discoverObsidianVaults(options = {}) {
  const configPath = defaultObsidianConfigPath(options);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return [];
  }
  const entries = parsed?.vaults;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return [];
  const seen = new Set();
  const candidates = [];
  for (const [id, entry] of Object.entries(entries)) {
    const rawPath = entry?.path;
    if (typeof rawPath !== "string" || !isAbsolute(rawPath) || CONTROLS.test(rawPath)) continue;
    let real;
    try {
      real = realpathSync(rawPath);
      if (!lstatSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    candidates.push({
      id: String(id),
      name: basename(real) || real,
      path: real,
      open: entry?.open === true,
      updatedAt: typeof entry?.ts === "number" && Number.isFinite(entry.ts) ? entry.ts : null,
    });
  }
  candidates.sort((a, b) => Number(b.open) - Number(a.open) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.name.localeCompare(b.name));
  return candidates;
}

function isInsideRoot(rootReal, targetReal) {
  return targetReal === rootReal || targetReal.startsWith(rootReal + sep);
}

function hasBlockedSegment(relPath) {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => BLOCKED_DIRS.has(segment.toLowerCase()));
}

function normalizeRelativeInput(raw, { requireMarkdown = true } = {}) {
  if (typeof raw !== "string" || !raw.trim() || CONTROLS.test(raw)) {
    throw new Error("Invalid Obsidian note path.");
  }
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (isAbsolute(raw.trim()) || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error("Obsidian note path must be relative to the vault.");
  }
  const parts = trimmed.split("/").filter((part) => part.length > 0 && part !== ".");
  if (!parts.length) throw new Error("Invalid Obsidian note path.");
  for (const part of parts) {
    if (part === "..") throw new Error("Path traversal outside the vault is forbidden.");
    if (BLOCKED_DIRS.has(part.toLowerCase())) throw new Error("Access to .obsidian and .git directories is forbidden.");
  }
  let normalized = parts.join("/");
  if (requireMarkdown) {
    const ext = extname(normalized).toLowerCase();
    if (!ext) normalized += ".md";
    else if (ext !== ".md") throw new Error("Only Markdown (.md) notes are supported.");
  }
  return normalized;
}

async function resolveExistingPathInVault(rootReal, relNormalized) {
  const candidate = join(rootReal, relNormalized);
  let targetReal;
  try {
    targetReal = await realpath(candidate);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`Note not found: ${relNormalized}`);
    throw error;
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new Error("Resolved path escapes the authorized vault.");
  }
  const relReal = relative(rootReal, targetReal);
  if (hasBlockedSegment(relReal)) {
    throw new Error("Access to .obsidian and .git directories is forbidden.");
  }
  return { realPath: targetReal, relPath: relReal.split(sep).join("/") };
}

async function resolveCreatablePathInVault(rootReal, relNormalized) {
  const candidate = join(rootReal, relNormalized);
  // Walk up to the nearest existing ancestor and verify realpath containment + no symlink escape.
  let probe = dirname(candidate);
  const pendingDirs = [];
  for (;;) {
    try {
      const info = await lstat(probe);
      if (info.isSymbolicLink()) {
        const resolved = await realpath(probe);
        if (!isInsideRoot(rootReal, resolved)) {
          throw new Error("Target directory escapes the authorized vault.");
        }
      }
      const resolved = await realpath(probe);
      if (!isInsideRoot(rootReal, resolved)) {
        throw new Error("Target directory escapes the authorized vault.");
      }
      if (hasBlockedSegment(relative(rootReal, resolved))) {
        throw new Error("Access to .obsidian and .git directories is forbidden.");
      }
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (probe === rootReal || probe === dirname(probe)) {
        throw new Error("Vault root does not exist.");
      }
      pendingDirs.push(basename(probe));
      probe = dirname(probe);
    }
  }
  if (pendingDirs.some((seg) => BLOCKED_DIRS.has(seg.toLowerCase()))) {
    throw new Error("Access to .obsidian and .git directories is forbidden.");
  }
  return { absPath: candidate, relPath: relNormalized };
}

function stripCodeBlocks(text) {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => parseYamlScalar(item)).filter((item) => item !== "");
  }
  return trimmed;
}

export function parseFrontmatter(raw) {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return { frontmatter: {}, body: raw };
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return { frontmatter: {}, body: raw };
  const afterClose = normalized.slice(end + 4);
  if (afterClose.length > 0 && afterClose[0] !== "\n") return { frontmatter: {}, body: raw };
  const yamlBlock = normalized.slice(4, end);
  const body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
  const frontmatter = {};
  let currentListKey = null;
  for (const line of yamlBlock.split("\n")) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const listMatch = /^\s*-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      if (!Array.isArray(frontmatter[currentListKey])) frontmatter[currentListKey] = [];
      frontmatter[currentListKey].push(parseYamlScalar(listMatch[1]));
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (kvMatch) {
      const [, key, rest] = kvMatch;
      if (!rest.trim()) {
        frontmatter[key] = [];
        currentListKey = key;
      } else {
        frontmatter[key] = parseYamlScalar(rest);
        currentListKey = null;
      }
    }
  }
  return { frontmatter, body };
}

export function extractWikilinks(body) {
  const clean = stripCodeBlocks(body);
  const seen = new Set();
  const links = [];
  const regex = /\[\[([^[\]\n]+)\]\]/g;
  let match;
  while ((match = regex.exec(clean)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;
    const [targetPart, alias] = inner.split("|");
    const [target, heading] = targetPart.split("#");
    const cleanedTarget = target.trim();
    if (!cleanedTarget) continue;
    const key = `${cleanedTarget}#${heading?.trim() ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({
      target: cleanedTarget,
      ...(heading?.trim() ? { heading: heading.trim() } : {}),
      ...(alias?.trim() ? { alias: alias.trim() } : {}),
    });
  }
  return links;
}

export function extractTags(frontmatter, body) {
  const tags = new Set();
  const addTag = (value) => {
    if (typeof value !== "string") return;
    const cleaned = value.trim().replace(/^#/, "");
    if (cleaned) tags.add(cleaned);
  };
  for (const key of ["tags", "tag"]) {
    const val = frontmatter?.[key];
    if (Array.isArray(val)) val.forEach(addTag);
    else if (typeof val === "string") val.split(/[\s,]+/).forEach(addTag);
  }
  const clean = stripCodeBlocks(body);
  const tagRegex = /(?:^|[\s(（【\[])#([\p{L}\p{N}_/-]+)/gu;
  let match;
  while ((match = tagRegex.exec(clean)) !== null) {
    const candidate = match[1];
    // Ignore pure numeric fragments like #123
    if (candidate && !/^\d+$/.test(candidate)) tags.add(candidate);
  }
  return [...tags];
}

function serializeFrontmatter(frontmatter, tags) {
  const merged = { ...(frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter) ? frontmatter : {}) };
  if (Array.isArray(tags) && tags.length) {
    const existing = Array.isArray(merged.tags) ? merged.tags : merged.tags ? [merged.tags] : [];
    const unique = [...new Set([...existing, ...tags].map((t) => String(t).trim().replace(/^#/, "")).filter(Boolean))];
    if (unique.length) merged.tags = unique;
  }
  const keys = Object.keys(merged);
  if (!keys.length) return "";
  const lines = ["---"];
  for (const key of keys) {
    const val = merged[key];
    if (Array.isArray(val)) {
      lines.push(`${key}:`);
      for (const item of val) lines.push(`  - ${JSON.stringify(String(item))}`);
    } else if (typeof val === "boolean" || typeof val === "number") {
      lines.push(`${key}: ${val}`);
    } else if (val != null) {
      lines.push(`${key}: ${JSON.stringify(String(val))}`);
    }
  }
  lines.push("---", "");
  return `${lines.join("\n")}\n`;
}

function linkMatchesNote(target, relPath) {
  const normalizedTarget = target.replace(/\\/g, "/").replace(/\.md$/i, "").replace(/^\/+/, "").toLowerCase();
  const normalizedRel = relPath.replace(/\.md$/i, "").toLowerCase();
  const stem = basename(relPath, ".md").toLowerCase();
  return normalizedTarget === normalizedRel || normalizedTarget === stem;
}

function makeSnippet(text, index, length = 140) {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, start + length);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function appendUnderHeading(existing, heading, addition) {
  const normalized = existing.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const needle = heading.trim().replace(/^#+\s*/, "").toLowerCase();
  let matchIndex = -1;
  let matchLevel = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i]);
    if (m && m[2].trim().toLowerCase() === needle) {
      matchIndex = i;
      matchLevel = m[1].length;
      break;
    }
  }
  if (matchIndex < 0) {
    const sepNewline = normalized.endsWith("\n") ? "\n" : "\n\n";
    return `${normalized}${sepNewline}## ${heading.trim()}\n\n${addition.trimStart()}\n`;
  }
  let insertAt = lines.length;
  for (let i = matchIndex + 1; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m && m[1].length <= matchLevel) {
      insertAt = i;
      break;
    }
  }
  while (insertAt > matchIndex + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
  const before = lines.slice(0, insertAt).join("\n");
  const after = lines.slice(insertAt).join("\n");
  return after ? `${before}\n${addition.trimStart()}\n\n${after}` : `${before}\n${addition.trimStart()}\n`;
}

export function createObsidianMcp({ vaults = [] } = {}) {
  const resolvedVaults = [];
  const seenPaths = new Set();
  for (const entry of vaults) {
    if (!entry || typeof entry.path !== "string" || !isAbsolute(entry.path)) {
      throw new Error("MCP Obsidian vault path must be an absolute directory.");
    }
    let real;
    try {
      real = realpathSync(entry.path);
      if (!lstatSync(real).isDirectory()) throw new Error("Not a directory");
    } catch {
      throw new Error(`MCP Obsidian vault is unavailable: ${entry.path}`);
    }
    if (seenPaths.has(real)) continue;
    seenPaths.add(real);
    resolvedVaults.push({ name: (entry.name || basename(real) || real).trim(), path: real });
  }
  if (!resolvedVaults.length) {
    throw Object.assign(new Error("Select at least one Obsidian vault."), { code: "MCP_SETUP_REQUIRED" });
  }

  function pickVaults(vaultName, requireSingle = false) {
    if (vaultName) {
      const needle = vaultName.trim().toLowerCase();
      const matched = resolvedVaults.find((v) => v.name.toLowerCase() === needle || v.path.toLowerCase() === needle);
      if (!matched) {
        throw new Error(`Unknown Obsidian vault "${vaultName}". Available vaults: ${resolvedVaults.map((v) => v.name).join(", ")}`);
      }
      return [matched];
    }
    if (requireSingle && resolvedVaults.length > 1) {
      throw new Error(`Multiple Obsidian vaults are configured (${resolvedVaults.map((v) => v.name).join(", ")}). Specify the "vault" argument.`);
    }
    return resolvedVaults;
  }

  async function walkVault(vault, folderRel = "") {
    let startDir = vault.path;
    if (folderRel) {
      const cleanFolder = normalizeRelativeInput(folderRel, { requireMarkdown: false });
      const resolved = await resolveExistingPathInVault(vault.path, cleanFolder);
      startDir = resolved.realPath;
    }
    const notes = [];
    const visitedDirs = new Set();
    async function visit(dir) {
      if (notes.length >= MAX_NOTES_WALK) return;
      let dirReal;
      try {
        dirReal = await realpath(dir);
      } catch {
        return;
      }
      if (!isInsideRoot(vault.path, dirReal) || visitedDirs.has(dirReal)) return;
      if (hasBlockedSegment(relative(vault.path, dirReal))) return;
      visitedDirs.add(dirReal);

      let entries;
      try {
        entries = await readdir(dirReal, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (notes.length >= MAX_NOTES_WALK) break;
        if (BLOCKED_DIRS.has(entry.name.toLowerCase())) continue;
        const full = join(dirReal, entry.name);
        if (entry.isDirectory()) {
          await visit(full);
          continue;
        }
        if (entry.isSymbolicLink()) {
          let targetReal;
          try {
            targetReal = await realpath(full);
          } catch {
            continue;
          }
          if (!isInsideRoot(vault.path, targetReal) || hasBlockedSegment(relative(vault.path, targetReal))) continue;
          let st;
          try {
            st = await stat(targetReal);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            await visit(targetReal);
          } else if (st.isFile() && extname(targetReal).toLowerCase() === ".md") {
            const relPath = relative(vault.path, targetReal).split(sep).join("/");
            notes.push({
              vault: vault.name,
              vaultRoot: vault.path,
              absPath: targetReal,
              relPath,
              title: basename(relPath, ".md"),
              folder: dirname(relPath) === "." ? "" : dirname(relPath),
              updatedAt: Math.round(st.mtimeMs),
              sizeBytes: st.size,
            });
          }
          continue;
        }
        if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
          let st;
          try {
            st = await stat(full);
          } catch {
            continue;
          }
          const relPath = relative(vault.path, full).split(sep).join("/");
          notes.push({
            vault: vault.name,
            vaultRoot: vault.path,
            absPath: full,
            relPath,
            title: basename(relPath, ".md"),
            folder: dirname(relPath) === "." ? "" : dirname(relPath),
            updatedAt: Math.round(st.mtimeMs),
            sizeBytes: st.size,
          });
        }
      }
    }
    await visit(startDir);
    return notes;
  }

  async function readBoundedNote(absPath) {
    const info = await stat(absPath);
    if (info.size > MAX_NOTE_BYTES) {
      throw new Error(`Note exceeds maximum readable size (${MAX_NOTE_BYTES} bytes).`);
    }
    return readFile(absPath, "utf8");
  }

  async function callTool(name, args = {}) {
    const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }], isError: false });

    if (name === "obsidian_list_notes") {
      const targetVaults = pickVaults(args.vault);
      const limit = Math.min(200, Math.max(1, Number(args.limit ?? 50)));
      const all = [];
      for (const vault of targetVaults) {
        all.push(...(await walkVault(vault, args.folder || "")));
      }
      all.sort((a, b) => b.updatedAt - a.updatedAt);
      return json({
        vaults: targetVaults.map((v) => v.name),
        total: all.length,
        notes: all.slice(0, limit).map(({ vault, relPath, title, folder, updatedAt, sizeBytes }) => ({
          vault,
          path: relPath,
          title,
          folder,
          updatedAt,
          sizeBytes,
        })),
      });
    }

    if (name === "obsidian_search_notes") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const tagFilter = typeof args.tag === "string" ? args.tag.trim().replace(/^#/, "").toLowerCase() : "";
      if (!query && !tagFilter) throw new Error("Provide a search query or tag.");
      const targetVaults = pickVaults(args.vault);
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 20)));
      const needle = query.toLowerCase();
      const matches = [];
      for (const vault of targetVaults) {
        const notes = await walkVault(vault);
        for (const note of notes) {
          if (note.sizeBytes > MAX_NOTE_BYTES) continue;
          let raw;
          try {
            raw = await readFile(note.absPath, "utf8");
          } catch {
            continue;
          }
          const { frontmatter, body } = parseFrontmatter(raw);
          const tags = extractTags(frontmatter, body);
          if (tagFilter && !tags.some((t) => t.toLowerCase() === tagFilter || t.toLowerCase().startsWith(`${tagFilter}/`))) {
            continue;
          }
          let score = 0;
          let snippet = "";
          if (!needle) {
            score = 1;
            snippet = makeSnippet(body || raw, 0);
          } else {
            const titleIdx = note.title.toLowerCase().indexOf(needle);
            const pathIdx = note.relPath.toLowerCase().indexOf(needle);
            const bodyIdx = raw.toLowerCase().indexOf(needle);
            if (titleIdx >= 0) score += 10;
            if (pathIdx >= 0) score += 5;
            if (bodyIdx >= 0) {
              score += 3;
              snippet = makeSnippet(raw, bodyIdx);
            }
            if (tags.some((t) => t.toLowerCase().includes(needle))) score += 4;
            if (score > 0 && !snippet) snippet = makeSnippet(body || raw, 0);
          }
          if (score > 0) {
            matches.push({
              vault: note.vault,
              path: note.relPath,
              title: note.title,
              tags,
              snippet,
              updatedAt: note.updatedAt,
              score,
            });
          }
        }
      }
      matches.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
      return json({
        query,
        total: matches.length,
        results: matches.slice(0, limit).map(({ score: _score, ...item }) => item),
      });
    }

    if (name === "obsidian_read_note") {
      const targetVaults = pickVaults(args.vault);
      const rawInput = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawInput) throw new Error("Missing note path.");
      const normalized = normalizeRelativeInput(rawInput, { requireMarkdown: true });

      let found = null;
      for (const vault of targetVaults) {
        try {
          const resolved = await resolveExistingPathInVault(vault.path, normalized);
          found = { vault, ...resolved };
          break;
        } catch (error) {
          if (!String(error.message).startsWith("Note not found:")) throw error;
        }
      }
      // Fallback: unambiguous note stem match across target vault(s) if path has no slash.
      if (!found && !rawInput.includes("/") && !rawInput.includes("\\")) {
        const stem = basename(normalized, ".md").toLowerCase();
        const candidates = [];
        for (const vault of targetVaults) {
          const notes = await walkVault(vault);
          for (const note of notes) {
            if (note.title.toLowerCase() === stem) candidates.push({ vault, realPath: note.absPath, relPath: note.relPath });
          }
        }
        if (candidates.length === 1) found = candidates[0];
        else if (candidates.length > 1) {
          throw new Error(`Multiple notes match "${rawInput}": ${candidates.map((c) => `${c.vault.name}/${c.relPath}`).join(", ")}. Specify full relative path.`);
        }
      }
      if (!found) throw new Error(`Note not found: ${rawInput}`);

      const raw = await readBoundedNote(found.realPath);
      const { frontmatter, body } = parseFrontmatter(raw);
      const tags = extractTags(frontmatter, body);
      const links = extractWikilinks(body);

      // Compute incoming backlinks within the same vault.
      const backlinks = [];
      const siblingNotes = await walkVault(found.vault);
      for (const sibling of siblingNotes) {
        if (sibling.relPath === found.relPath || sibling.sizeBytes > MAX_NOTE_BYTES) continue;
        let siblingRaw;
        try {
          siblingRaw = await readFile(sibling.absPath, "utf8");
        } catch {
          continue;
        }
        const { body: siblingBody } = parseFrontmatter(siblingRaw);
        const siblingLinks = extractWikilinks(siblingBody);
        const matched = siblingLinks.find((link) => linkMatchesNote(link.target, found.relPath));
        if (matched) {
          const idx = siblingBody.toLowerCase().indexOf(matched.target.toLowerCase());
          backlinks.push({
            path: sibling.relPath,
            title: sibling.title,
            snippet: idx >= 0 ? makeSnippet(siblingBody, idx) : "",
          });
        }
      }

      return json({
        vault: found.vault.name,
        path: found.relPath,
        title: basename(found.relPath, ".md"),
        frontmatter,
        tags,
        links,
        backlinks,
        content: body,
      });
    }

    if (name === "obsidian_list_tags") {
      const targetVaults = pickVaults(args.vault);
      const limit = Math.min(200, Math.max(1, Number(args.limit ?? 100)));
      const counts = new Map();
      let totalNotes = 0;
      for (const vault of targetVaults) {
        const notes = await walkVault(vault);
        totalNotes += notes.length;
        for (const note of notes) {
          if (note.sizeBytes > MAX_NOTE_BYTES) continue;
          let raw;
          try {
            raw = await readFile(note.absPath, "utf8");
          } catch {
            continue;
          }
          const { frontmatter, body } = parseFrontmatter(raw);
          for (const tag of extractTags(frontmatter, body)) {
            counts.set(tag, (counts.get(tag) ?? 0) + 1);
          }
        }
      }
      const tags = [...counts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, limit);
      return json({ totalNotes, tags });
    }

    if (name === "obsidian_create_note") {
      const [vault] = pickVaults(args.vault, true);
      const normalized = normalizeRelativeInput(args.path, { requireMarkdown: true });
      const content = typeof args.content === "string" ? args.content : "";
      const { absPath, relPath } = await resolveCreatablePathInVault(vault.path, normalized);
      await mkdir(dirname(absPath), { recursive: true });
      // Re-verify parent directory realpath after mkdir before writing.
      const parentReal = await realpath(dirname(absPath));
      if (!isInsideRoot(vault.path, parentReal) || hasBlockedSegment(relative(vault.path, parentReal))) {
        throw new Error("Target directory escapes the authorized vault.");
      }
      const header = serializeFrontmatter(args.frontmatter, args.tags);
      const fullContent = `${header}${content}`;
      try {
        await writeFile(absPath, fullContent, { encoding: "utf8", flag: "wx" });
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new Error(`Note already exists: ${relPath}. Use obsidian_append_note to add content.`);
        }
        throw error;
      }
      return json({ vault: vault.name, path: relPath, created: true, bytes: Buffer.byteLength(fullContent) });
    }

    if (name === "obsidian_append_note") {
      const [vault] = pickVaults(args.vault, true);
      const normalized = normalizeRelativeInput(args.path, { requireMarkdown: true });
      const addition = typeof args.content === "string" ? args.content : "";
      if (!addition.trim()) throw new Error("Content to append must not be empty.");
      const { realPath, relPath } = await resolveExistingPathInVault(vault.path, normalized);
      const existing = await readBoundedNote(realPath);
      const next =
        typeof args.heading === "string" && args.heading.trim()
          ? appendUnderHeading(existing, args.heading, addition)
          : `${existing}${existing.endsWith("\n") ? "" : "\n"}${addition}${addition.endsWith("\n") ? "" : "\n"}`;
      await writeFile(realPath, next, "utf8");
      return json({ vault: vault.name, path: relPath, appended: true, bytes: Buffer.byteLength(next) });
    }

    throw new Error(`Unknown Obsidian MCP tool: ${name}`);
  }

  return {
    listTools: async () => OBSIDIAN_TOOLS,
    callTool,
    close: async () => {},
    pid: () => null,
    stderr: () => "",
  };
}
