import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebTools, webToolDefinitions } from "../../../packages/harness-tools/src/web-tools.mjs";
import { createSkillTools } from "../../../packages/harness-tools/src/skill-tools.mjs";
import { createMemoryTools } from "../../../packages/harness-tools/src/memory-tools.mjs";
import { createPlanTools, createResearchSubagent, researchSubagentDefinition } from "../../../packages/harness-tools/src/planning-tools.mjs";
import { fsToolDefinitions } from "../../../packages/harness-tools/src/fs-tools.mjs";
import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";

const defaultSkillsRoot = fileURLToPath(new URL("../../../skills", import.meta.url));
const READ_ONLY_FS_TOOLS = new Set(["fs_list", "fs_read", "fs_search"]);

export function createGeneralCapabilities({
  userData,
  complete,
  resolveFsGrant,
  createFsTools,
  skillRoots = [defaultSkillsRoot],
  fetchImpl,
  hostedSearch,
  customInstructions = "",
} = {}) {
  const webTools = createWebTools({ fetchImpl, hostedSearch });
  const skills = createSkillTools({
    skillRoots: [...skillRoots, ...(userData ? [path.join(userData, "skills")] : [])],
  });
  const plan = createPlanTools();

  function projectRootFor(folderId) {
    if (!resolveFsGrant || !folderId) return;
    try {
      return resolveFsGrant(folderId)?.root;
    } catch {
      return undefined;
    }
  }

  function memoryFor(folderId) {
    const projectRoot = projectRootFor(folderId);
    return createMemoryTools({
      userMemoryPath: userData ? path.join(userData, "memory", "user.json") : undefined,
      projectMemoryPath: projectRoot ? path.join(projectRoot, ".officedex", "memory.json") : undefined,
      customInstructions,
    });
  }

  async function readOnlyFsFor(folderId) {
    if (!resolveFsGrant || !createFsTools || !folderId) return { definitions: [], tools: new Map() };
    let grant;
    try {
      grant = resolveFsGrant(folderId);
    } catch {
      return { definitions: [], tools: new Map() };
    }
    if (!grant) return { definitions: [], tools: new Map() };
    const allFs = await createFsTools(grant);
    const definitions = fsToolDefinitions.filter(d => READ_ONLY_FS_TOOLS.has(d.name));
    const tools = new Map(definitions.map(d => [d.name, allFs.get(d.name)]).filter(([, v]) => Boolean(v)));
    return { definitions, tools };
  }

  const allToolNames = new Set([
    ...webToolDefinitions.map(d => d.name),
    ...skills.definitions.map(d => d.name),
    ...memoryFor(undefined).definitions.map(d => d.name),
    ...plan.definitions.map(d => d.name),
    "research_subagent",
  ]);

  return {
    names: Array.from(allToolNames),
    listSkills: skills.list,
    selectedInstructions: skills.selectedInstructions,
    owns(name) {
      return allToolNames.has(name);
    },
    async promptContext({ folderId }) {
      const mem = memoryFor(folderId);
      const [skillSummary, memSummary] = await Promise.all([skills.summary(), mem.summary()]);
      return [skillSummary, memSummary].filter(Boolean);
    },
    available({ input }) {
      const readOnly = editPolicy(input?.text ?? "", "review").readOnly;
      const offline = Boolean(input?.offlineContinuation);
      const mem = memoryFor(undefined);
      const defs = [
        ...(offline ? [] : webToolDefinitions),
        ...skills.definitions,
        ...mem.definitions.filter(d => !readOnly || d.name === "memory_read"),
        ...plan.definitions,
        ...(complete ? [researchSubagentDefinition] : []),
      ];
      return defs;
    },
    review(call, { input }) {
      if (!allToolNames.has(call.name)) return undefined;
      if (input?.offlineContinuation && (call.name === "web_search" || call.name === "web_fetch")) {
        throw new Error("Web tools are disabled during offline continuation.");
      }
      if ((call.name === "memory_save" || call.name === "memory_delete") && editPolicy(input?.text ?? "", "review").readOnly) {
        throw new Error("This request does not permit modifying saved memory.");
      }
      return undefined;
    },
    async execute(call, turn, context) {
      if (webTools.has(call.name)) {
        return webTools.get(call.name).execute(call, context);
      }
      if (skills.tools.has(call.name)) {
        return skills.tools.get(call.name).execute(call, context);
      }
      const mem = memoryFor(turn?.folderId);
      if (mem.tools.has(call.name)) {
        return mem.tools.get(call.name).execute(call, context);
      }
      if (plan.tools.has(call.name)) {
        return plan.tools.get(call.name).execute(call, context);
      }
      if (call.name === "research_subagent") {
        const fsRead = await readOnlyFsFor(turn?.folderId);
        const offline = Boolean(turn?.input?.offlineContinuation);
        const roTools = new Map([
          ...(offline ? [] : webTools.entries()),
          ...skills.tools.entries(),
          ["memory_read", mem.tools.get("memory_read")],
          ...fsRead.tools.entries(),
        ]);
        const roDefs = [
          ...(offline ? [] : webToolDefinitions),
          ...skills.definitions,
          mem.definitions.find(d => d.name === "memory_read"),
          ...fsRead.definitions,
        ].filter(Boolean);
        const subagent = createResearchSubagent({
          complete,
          readOnlyTools: roTools,
          readOnlyDefinitions: roDefs,
        });
        return subagent.tools.get("research_subagent").execute(call, context);
      }
      throw new Error(`Unknown general capability tool: ${call.name}`);
    },
  };
}
