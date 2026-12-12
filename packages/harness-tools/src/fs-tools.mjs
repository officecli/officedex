import { createAuthorizedFs } from "./authorized-fs.mjs";
import { createWorkspaceSearch } from "./workspace-search.mjs";

const path = { type: "string", description: "Path relative to the current project folder." };
const fields = {
  fs_list: { path },
  fs_read: { path },
  fs_write: { path, content: { type: "string" }, overwrite: { type: "boolean" } },
  fs_search: { query: { type: "string" } },
};

function definition(name, description, required) {
  return { name, description, parameters: {
    type: "object", properties: fields[name], required, additionalProperties: false,
  } };
}

export const fsToolDefinitions = [
  definition("fs_list", "List entries in a project directory. Use . for the project root.", []),
  definition("fs_read", "Read a UTF-8 text file in this project.", ["path"]),
  definition("fs_write", "Write UTF-8 text in this project after review. Set overwrite to replace an existing file.", ["path", "content"]),
  definition("fs_search", "Find a literal text string in project files and return matching lines.", ["query"]),
];

export async function createFsTools({ root, excludedPaths = [], protectedPaths = [], rootIdentity }) {
  const rootId = "project";
  const fs = await createAuthorizedFs({ roots: [
    { id: rootId, path: root, writable: true, excludedPaths, protectedPaths, rootIdentity },
  ] });
  const search = createWorkspaceSearch({ fs, rootId });
  const operations = {
    fs_list: (args, signal) => fs.list({ ...args, rootId, signal }),
    fs_read: (args, signal) => fs.read({ ...args, rootId, signal }),
    fs_write: (args, signal) => fs.write({ ...args, rootId, signal }),
    fs_search: (args, signal) => search(args, { signal }),
  };

  return new Map(fsToolDefinitions.map(({ name, parameters }) => [name, {
    parallelSafe: name !== "fs_write",
    async execute({ args }, { signal }) {
      if (!args || typeof args !== "object" || Array.isArray(args) ||
          Object.keys(args).some(key => !Object.hasOwn(parameters.properties, key)) ||
          parameters.required.some(key => !Object.hasOwn(args, key))) {
        throw new Error(`Invalid arguments for ${name}.`);
      }
      const result = await operations[name](args, signal);
      return { text: JSON.stringify(result) };
    },
  }]));
}
