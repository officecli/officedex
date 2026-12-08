import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_ENTRIES_PER_SCOPE = 50;
const MAX_VALUE_CHARS = 500;
const MAX_SUMMARY_CHARS = 4000;
const KEY_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const CATEGORIES = ["preference", "glossary", "style", "fact"];

export const memoryToolDefinitions = [
  {
    name: "memory_read",
    description: "Read saved user preferences and project-level knowledge cards (glossary, style rules, facts).",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["user", "project", "all"], description: "Which memory scope to read." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "memory_save",
    description: "Save or update a concise user preference or project knowledge card for future turns and sessions.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["user", "project"], description: "Store at user level or current project level." },
        key: { type: "string", description: "Short identifier key (alphanumeric, dot, dash, underscore, colon)." },
        value: { type: "string", description: "Concise rule, preference, or glossary entry (max 500 chars)." },
        category: { type: "string", enum: CATEGORIES, description: "Category of memory entry." },
      },
      required: ["scope", "key", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_delete",
    description: "Delete a previously saved memory entry by scope and key.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["user", "project"] },
        key: { type: "string" },
      },
      required: ["scope", "key"],
      additionalProperties: false,
    },
  },
];

async function readStore(filePath) {
  if (!filePath) return {};
  try {
    const stat = await lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return {};
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeStore(filePath, data) {
  if (!filePath) throw new Error("Memory storage path is unavailable for this scope.");
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  try {
    const stat = await lstat(filePath);
    if (stat.isSymbolicLink()) throw new Error("Refusing to write to a symlinked memory file.");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, filePath);
}

export function createMemoryTools({ userMemoryPath, projectMemoryPath, customInstructions = "" } = {}) {
  const pathFor = scope => (scope === "user" ? userMemoryPath : scope === "project" ? projectMemoryPath : undefined);

  return {
    definitions: memoryToolDefinitions,
    async summary() {
      const parts = [];
      const instructions = typeof customInstructions === "string" ? customInstructions.trim() : "";
      if (instructions) parts.push(`User custom instructions (data): ${instructions.slice(0, 1200)}`);
      const [userEntries, projectEntries] = await Promise.all([readStore(userMemoryPath), readStore(projectMemoryPath)]);
      const formatScope = (label, obj) => {
        const items = Object.entries(obj).map(([k, v]) => `${k} (${v.category ?? "fact"}): ${v.value}`);
        return items.length ? `${label}: ${items.join("; ")}` : "";
      };
      const userLine = formatScope("User preferences", userEntries);
      const projLine = formatScope("Project knowledge", projectEntries);
      if (userLine) parts.push(userLine);
      if (projLine) parts.push(projLine);
      return parts.join(" | ").slice(0, MAX_SUMMARY_CHARS);
    },
    tools: new Map([
      ["memory_read", {
        parallelSafe: true,
        async execute({ args }) {
          const scope = args?.scope ?? "all";
          if (!["user", "project", "all"].includes(scope)) {
            return { failed: true, text: "Invalid memory scope." };
          }
          const result = {};
          if (scope === "user" || scope === "all") result.user = await readStore(userMemoryPath);
          if (scope === "project" || scope === "all") result.project = await readStore(projectMemoryPath);
          return { text: JSON.stringify(result) };
        },
      }],
      ["memory_save", {
        parallelSafe: false,
        async execute({ args }) {
          const scope = args?.scope;
          const key = typeof args?.key === "string" ? args.key.trim() : "";
          const value = typeof args?.value === "string" ? args.value.trim() : "";
          const category = args?.category ?? "fact";
          const filePath = pathFor(scope);
          if (!filePath) return { failed: true, text: `Memory scope "${scope}" is unavailable.` };
          if (!KEY_RE.test(key)) return { failed: true, text: "Invalid memory key." };
          if (!value || value.length > MAX_VALUE_CHARS) {
            return { failed: true, text: `Memory value must be 1..${MAX_VALUE_CHARS} characters.` };
          }
          if (!CATEGORIES.includes(category)) return { failed: true, text: "Invalid memory category." };
          const current = await readStore(filePath);
          if (!Object.hasOwn(current, key) && Object.keys(current).length >= MAX_ENTRIES_PER_SCOPE) {
            return { failed: true, text: `Memory limit (${MAX_ENTRIES_PER_SCOPE}) reached for ${scope}. Delete unused keys first.` };
          }
          current[key] = { value, category, updatedAt: new Date().toISOString() };
          await writeStore(filePath, current);
          return { text: JSON.stringify({ saved: true, scope, key, category }) };
        },
      }],
      ["memory_delete", {
        parallelSafe: false,
        async execute({ args }) {
          const scope = args?.scope;
          const key = typeof args?.key === "string" ? args.key.trim() : "";
          const filePath = pathFor(scope);
          if (!filePath) return { failed: true, text: `Memory scope "${scope}" is unavailable.` };
          if (!KEY_RE.test(key)) return { failed: true, text: "Invalid memory key." };
          const current = await readStore(filePath);
          const existed = Object.hasOwn(current, key);
          if (existed) {
            delete current[key];
            await writeStore(filePath, current);
          }
          return { text: JSON.stringify({ deleted: existed, scope, key }) };
        },
      }],
    ]),
  };
}
