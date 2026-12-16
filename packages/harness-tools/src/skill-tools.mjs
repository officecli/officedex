import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

const MAX_SKILL_BYTES = 32 * 1024;
const SKILL_NAME_RE = /^[a-zA-Z0-9._-]{1,80}$/;

export const skillToolDefinitions = [
  {
    name: "skill_list",
    description: "List available domain and workflow skills with their short descriptions.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "skill_read",
    description: "Load the full SKILL.md instructions for a named skill before executing that workflow. Pass only a top-level skill name from skill_list (never a nested file path such as <skill>/references/... or <skill>/scripts/...).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Top-level skill name returned by skill_list (no slashes or subpaths)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

function parseFrontmatter(content, fallbackName) {
  let name = fallbackName;
  let description = "";
  let body = content;
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (match) {
    body = match[2];
    for (const line of match[1].split(/\r?\n/)) {
      const sep = line.indexOf(":");
      if (sep <= 0) continue;
      const key = line.slice(0, sep).trim().toLowerCase();
      const val = line.slice(sep + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = val;
      if (key === "description" && val) description = val;
    }
  }
  if (!description) {
    const firstLine = body.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith("#"));
    description = firstLine ? firstLine.slice(0, 160) : "Workflow skill instructions.";
  }
  return { name, description, body: body.trim() };
}

function isInsideRoot(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

export async function discoverSkills(skillRoots = [], userSkillRoots = []) {
  const discovered = new Map();
  for (const root of [...skillRoots, ...userSkillRoots]) {
    const internal = name => !userSkillRoots.includes(root) && name.startsWith("aippt-jssdk-");
    if (typeof root !== "string" || !root) continue;
    let rootReal;
    try {
      rootReal = await realpath(root);
    } catch {
      continue;
    }
    let entries;
    try {
      entries = await readdir(rootReal, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name) || internal(entry.name)) continue;
      const skillFile = path.join(rootReal, entry.name, "SKILL.md");
      try {
        const stat = await lstat(skillFile);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const fileReal = await realpath(skillFile);
        if (!isInsideRoot(rootReal, fileReal)) continue;
        const raw = await readFile(fileReal, "utf8");
        const parsed = parseFrontmatter(raw.slice(0, MAX_SKILL_BYTES), entry.name);
        if (SKILL_NAME_RE.test(parsed.name) && !internal(parsed.name) && !discovered.has(parsed.name)) {
          discovered.set(parsed.name, {
            name: parsed.name,
            description: parsed.description,
            path: fileReal,
            instructions: parsed.body,
          });
        }
      } catch {
        // Ignore unreadable or missing SKILL.md
      }
    }
  }
  return discovered;
}

export function createSkillTools({ skillRoots = [], userSkillRoots = [] } = {}) {
  let cache;
  async function catalog(refresh = false) {
    if (!cache || refresh) cache = discoverSkills(skillRoots, userSkillRoots);
    return cache;
  }

  return {
    definitions: skillToolDefinitions,
    async list() {
      return Array.from((await catalog(true)).values(), ({ name, description }) => ({ name, description }));
    },
    async selectedInstructions(names) {
      const map = await catalog(true);
      return names.map(name => {
        const skill = map.get(name);
        if (!skill?.instructions) throw new Error(`Skill unavailable: ${name}`);
        return { name, instructions: skill.instructions };
      });
    },
    async summary() {
      const map = await catalog();
      if (!map.size) return "";
      const lines = Array.from(map.values()).map(s => `- ${s.name}: ${s.description}`);
      return `Available skills (call skill_read before following a skill): ${lines.join(" | ")}`;
    },
    tools: new Map([
      ["skill_list", {
        parallelSafe: true,
        async execute() {
          const map = await catalog();
          const skills = Array.from(map.values()).map(({ name, description }) => ({ name, description }));
          return { text: JSON.stringify({ skills }) };
        },
      }],
      ["skill_read", {
        parallelSafe: true,
        async execute({ args }) {
          const name = typeof args?.name === "string" ? args.name.trim() : "";
          const map = await catalog();
          if (!SKILL_NAME_RE.test(name)) {
            const slash = name.indexOf("/");
            if (slash > 0 && !name.includes("\\") && !name.includes("..")) {
              const base = name.slice(0, slash);
              const sub = name.slice(slash + 1);
              if (SKILL_NAME_RE.test(base) && sub && map.has(base)) {
                return {
                  text: JSON.stringify({
                    error: "subpath_not_supported",
                    skill: base,
                    requested: name,
                    message: `skill_read only loads the top-level SKILL.md for "${base}". Nested files under "${base}/..." are not exposed through skill_read; do not retry subpaths with skill_read.`,
                  }),
                };
              }
            }
            return { failed: true, text: "Invalid skill name. Call skill_list to inspect available skills." };
          }
          const skill = map.get(name);
          if (!skill) {
            return { failed: true, text: `Skill "${name}" not found. Call skill_list to inspect available skills.` };
          }
          return { text: JSON.stringify({ name: skill.name, description: skill.description, instructions: skill.instructions }) };
        },
      }],
    ]),
  };
}
