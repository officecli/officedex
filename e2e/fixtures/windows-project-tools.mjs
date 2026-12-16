import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Windows has neither the Seatbelt filesystem worker nor scoped script execution.
// Only expose the two files used by the crash/replay fixture, never a caller path.
export function recoveryTools(workspace) {
  return async ({ root }) => {
    if (root !== workspace || await realpath(root) !== workspace) throw new Error("Unexpected recovery workspace");
    return new Map([
      ["fs_read", { async execute({ args }, { signal }) {
        const source = join(workspace, "source.txt");
        const info = await lstat(source);
        if (args.path !== "source.txt" || !info.isFile() || info.nlink !== 1) throw new Error("Unexpected recovery input");
        const content = await readFile(source, { encoding: "utf8", signal });
        return { text: JSON.stringify({ content, bytes: Buffer.byteLength(content) }) };
      } }],
      ["fs_write", { async execute({ args }, { signal }) {
        if (args.path !== "recovered.txt" || args.overwrite) throw new Error("Unexpected recovery output");
        await writeFile(join(workspace, "recovered.txt"), args.content, { flag: "wx", signal });
        return { text: JSON.stringify({ bytes: Buffer.byteLength(args.content) }) };
      } }],
    ]);
  };
}

// The real agent binds and resolves the approval. Never run a shell or connect to the internet.
export function lookupTools({ exception }) {
  if (!exception?.network) throw new Error("Expected a network lookup");
  return {
    prepare({ args }) {
      return { escalation: {
        identity: "fixture-lookup", text: "Allow network access for this lookup?",
        approvalScope: { network: true, readPaths: [], writePaths: [], runtime: args.runtime },
        details: [{ label: "Outbound network", value: "Any reachable destination for this run." },
          { label: "Script source", value: JSON.stringify(args.script) }],
      } };
    },
    execute(action, { approved, validateGrant }) {
      if (!approved || !action.escalation) throw new Error("Expected an approved lookup");
      validateGrant();
      return { text: JSON.stringify({ code: 0, stderr: "",
        stdout: "URL\nhttps://www.dota2.com/news/updates\nERR URLError(SSLCertVerificationError)\n" }) };
    },
  };
}
