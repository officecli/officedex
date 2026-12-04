import { execFile } from "node:child_process";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = 8 * MAX_FILE_BYTES;
const MAX_ENTRIES = 1024;
const MAX_DEPTH = 32;
const MAX_MATCHES = 100;
const MAX_QUERY_BYTES = 1024;
const TIMEOUT_MS = 10_000;
const incomplete = new Set(["NOT_FOUND", "ACCESS_DENIED", "LIMIT_EXCEEDED"]);

function queryOf(args) {
  if (!args || typeof args !== "object" || !Object.hasOwn(args, "query") || Object.keys(args).length !== 1) {
    throw new Error("Search expects only a query.");
  }
  const { query } = args;
  if (typeof query !== "string" || !query.trim() || !query.isWellFormed() ||
      Buffer.byteLength(query) > MAX_QUERY_BYTES || /[\0\r\n]/.test(query)) {
    throw new Error("Search expects a bounded, single-line literal query.");
  }
  return query;
}

async function runRipgrep(query, input, signal) {
  const { rgPath } = await import("@vscode/ripgrep").catch(() => {
    throw new Error("The bundled workspace search executable is unavailable.");
  });
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = execFile(rgPath, [
      "--no-config", "--fixed-strings", "--case-sensitive", "--color=never",
      "--encoding=none", "--line-number", "--no-heading", "--no-filename",
      "--max-columns=1024", `--max-count=${MAX_MATCHES + 1}`, `--regexp=${query}`, "--", "-",
    ], {
      env: {}, signal, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 512 * 1024,
    }, (error, stdout) => {
      if (signal.aborted) reject(signal.reason);
      else if (!error || error.code === 1) resolve(stdout);
      else reject(new Error("Workspace text search could not run."));
    });
    // Ripgrep can stop reading stdin as soon as it has enough matches.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/**
 * @param {{
 *   fs: Pick<Awaited<ReturnType<typeof import("./authorized-fs.mjs").createAuthorizedFs>>, "list" | "read">,
 *   rootId: string
 * }} options
 */
export function createWorkspaceSearch({ fs, rootId }) {
  return async function search(args, { signal } = {}) {
    const query = queryOf(args);
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const ranges = [];
    const input = [];
    let remaining = MAX_INPUT_BYTES;
    let entries = 0;
    let nextLine = 1;
    let truncated = false;

    async function scan(directory, depth) {
      active.throwIfAborted();
      const { entries: children, truncated: partial } = await fs.list({ rootId, path: directory, limit: 200, signal: active });
      truncated ||= partial;
      for (const child of children) {
        active.throwIfAborted();
        if (++entries > MAX_ENTRIES || remaining <= 1) {
          truncated = true;
          return;
        }
        // Search follows ripgrep's default of omitting hidden files and directories.
        if (child.name.startsWith(".")) continue;
        const path = directory === "." ? child.name : `${directory}/${child.name}`;
        if (Buffer.byteLength(path) > 1024) {
          truncated = true;
          continue;
        }
        try {
          if (child.type === "directory") {
            if (depth < MAX_DEPTH - 1) await scan(path, depth + 1);
            else truncated = true;
            continue;
          }
          const { content, bytes } = await fs.read({
            rootId, path, maxBytes: Math.min(MAX_FILE_BYTES, remaining - 1), signal: active,
          });
          if (!bytes || content.includes("\0")) continue;
          remaining -= bytes;
          const separator = content.endsWith("\n") ? "" : "\n";
          remaining -= separator.length;
          const text = content + separator;
          let lines = 0;
          for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
          ranges.push({ path, first: nextLine, last: nextLine + lines - 1 });
          nextLine += lines;
          input.push(text);
        } catch (error) {
          if (error.code === "INVALID_ENCODING") continue;
          if (!incomplete.has(error.code)) throw error;
          truncated = true;
        }
      }
    }

    try {
      await scan(".", 0);
      active.throwIfAborted();
      if (!input.length) return { matches: [], truncated };
      // Pass only checked file contents. The subprocess never opens a workspace path.
      const stdout = await runRipgrep(query, input.join(""), active);
      const matches = [];
      let index = 0;
      for (const line of stdout.split("\n")) {
        if (!line) continue;
        const colon = line.indexOf(":");
        const number = Number(line.slice(0, colon));
        while (ranges[index] && number > ranges[index].last) index++;
        const range = ranges[index];
        if (colon <= 0 || !Number.isSafeInteger(number) || !range || number < range.first) {
          throw new Error("Workspace text search returned invalid output.");
        }
        if (matches.length === MAX_MATCHES) {
          truncated = true;
          break;
        }
        matches.push({ path: range.path, line: number - range.first + 1, text: line.slice(colon + 1).replace(/\r$/, "") });
      }
      return { matches, truncated };
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new Error("Workspace text search timed out.");
      throw error;
    }
  };
}
