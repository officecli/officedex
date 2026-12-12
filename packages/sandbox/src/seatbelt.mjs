const shells = ["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh"];
const directoryCheckShell = "/bin/dash";
const shellUtilities = [
  "/bin/[", "/bin/cat", "/bin/cp", "/bin/date", "/bin/echo", "/bin/ls", "/bin/mkdir", "/bin/mv", "/bin/rm", "/bin/sleep", "/bin/test",
  "/usr/bin/awk", "/usr/bin/basename", "/usr/bin/comm", "/usr/bin/cut", "/usr/bin/diff", "/usr/bin/dirname", "/usr/bin/env",
  "/usr/bin/find", "/usr/bin/grep", "/usr/bin/head", "/usr/bin/join", "/usr/bin/mktemp", "/usr/bin/nl", "/usr/bin/paste",
  "/usr/bin/printf", "/usr/bin/sed", "/usr/bin/sort", "/usr/bin/stat", "/usr/bin/tail", "/usr/bin/touch", "/usr/bin/tr",
  "/usr/bin/uname", "/usr/bin/uniq", "/usr/bin/wc", "/usr/bin/which", "/usr/bin/xargs",
];
const rootCheck = `if [ "$(/usr/bin/stat -f '%d:%i:%B' .)" != "$1" ]; then
  printf '%s\\n' 'The sandbox project directory changed.' >&2
  exit 125
fi
shift
exec "$@"`;

const literal = path => `(literal "${path}")`;

// Filesystem paths are supplied as sandbox-exec parameters.
export function seatbeltArgs({
  mode, workspace, scratch, runtime, command, args, cwdIdentity, excludedPaths = [], protectedPaths = [], exception,
}) {
  if (!["workspace-write", "read-only", "danger-full-access"].includes(mode) ||
      (mode === "danger-full-access" && !cwdIdentity)) throw new Error("Invalid Seatbelt mode");
  const bindings = { runtime, workspace, scratch, command };
  const shell = shells.includes(command);
  const helpers = [
    "/usr/bin/unzip", "/bin/sleep",
    ...(shell ? shellUtilities : []),
    ...(shell ? shells : []),
    ...(cwdIdentity ? [directoryCheckShell, "/usr/bin/stat"] : []),
  ];
  const tools = [...new Set(helpers)].map(literal).join(" ");
  const profile = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    "(deny network*)",
    "(allow process-fork)",
    `(allow process-exec (literal (param "command")) ${tools} (require-all (subpath (param "runtime")) (regex #"/Python[.]app/Contents/MacOS/Python$")))`,
    "(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))",
    `(allow file-read* file-map-executable (subpath (param "runtime")) ${tools})`,
    '(allow file-read* (subpath (param "workspace")) (subpath (param "scratch")))',
    '(allow file-read-metadata file-test-existence (path-ancestors (param "runtime")) (path-ancestors (param "workspace")) (path-ancestors (param "scratch")))',
    "(deny file-write*)",
    '(allow file-write-data (literal "/dev/null"))',
  ];
  if (shell) profile.push('(allow file-read* (literal "/private/var/select/sh"))');
  if (mode === "workspace-write") {
    profile.push('(allow file-write* (subpath (param "workspace")) (subpath (param "scratch")))');
  }
  if (mode === "danger-full-access") profile.push("(allow file-read* file-write* network-outbound)");
  if (exception?.network) profile.push("(allow network-outbound)");

  function addRules(paths, effect, operations, protectAncestors) {
    for (const item of paths) {
      const { path, directory = true } = typeof item === "string" ? { path: item } : item;
      const key = `path${Object.keys(bindings).length}`;
      bindings[key] = path;
      const ref = `(param "${key}")`;
      profile.push(`(${effect} ${operations} (${directory ? "subpath" : "literal"} ${ref}))`);
      if (effect === "allow") {
        profile.push(`(allow file-read-metadata file-test-existence (${directory ? "subpath" : "literal"} ${ref}) (path-ancestors ${ref}))`);
      }
      if (protectAncestors) profile.push(`(deny file-write-unlink (path-ancestors ${ref}))`);
    }
  }

  addRules(exception?.readPaths ?? [], "allow", "file-read*", false);
  addRules(exception?.writePaths ?? [], "allow", "file-write*", false);
  addRules(excludedPaths, "deny", "file-read* file-write*", true);
  addRules(protectedPaths, "deny", "file-write*", true);
  profile.push('(deny file-write* (subpath (param "runtime")) (path-ancestors (param "runtime")))',
    '(deny file-write-unlink (literal (param "workspace")) (path-ancestors (param "workspace")))',
    "(deny file-write-mode file-write-owner file-write-acl file-write-flags file-write-setugid)");

  const child = cwdIdentity
    ? [directoryCheckShell, "-c", rootCheck, "officedex-sandbox", cwdIdentity, command, ...args]
    : [command, ...args];
  return [
    ...Object.entries(bindings).flatMap(([key, value]) => ["-D", `${key}=${value}`]),
    "-p", profile.join("\n"), ...child,
  ];
}
