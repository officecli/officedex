// Path values are passed as sandbox-exec parameters, never interpolated as SBPL.
export function seatbeltArgs({ mode, workspace, scratch, runtime, command, args }) {
  if (!["workspace-write", "read-only"].includes(mode)) throw new Error("Invalid Seatbelt mode");
  const profile = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    "(deny network*)",
    "(allow process-fork)",
    '(allow process-exec (literal (param "command")) (literal "/usr/bin/unzip") (literal "/bin/sleep") (require-all (subpath (param "runtime")) (regex #"/Python[.]app/Contents/MacOS/Python$")))',
    "(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))",
    '(allow file-read* file-map-executable (subpath (param "runtime")) (literal "/usr/bin/unzip") (literal "/bin/sleep"))',
    '(allow file-read* (subpath (param "workspace")) (subpath (param "scratch")))',
    '(allow file-read-metadata file-test-existence (path-ancestors (param "runtime")) (path-ancestors (param "workspace")) (path-ancestors (param "scratch")))',
    "(deny file-write*)",
    '(allow file-write-data (literal "/dev/null"))',
  ];
  if (command === "/bin/sh") {
    profile.push('(allow file-read* (literal "/private/var/select/sh"))',
      '(allow process-exec (literal "/bin/bash") (literal "/bin/dash") (literal "/bin/zsh"))');
  }
  if (mode === "workspace-write") {
    profile.push('(allow file-write* (subpath (param "workspace")) (subpath (param "scratch")))');
  }
  return ["-D", `runtime=${runtime}`, "-D", `workspace=${workspace}`, "-D", `scratch=${scratch}`, "-D", `command=${command}`,
    "-p", profile.join("\n"), command, ...args];
}
