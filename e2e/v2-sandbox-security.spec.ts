import { expect, test } from "@playwright/test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runSandbox } from "../packages/sandbox/src/run.mjs";

test("macOS project grants confine a report export to one approved invocation", async () => {
  test.skip(process.platform !== "darwin", "The /bin/sh project grant uses macOS Seatbelt.");
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), "officedex-v2-dev-export-"));
  const workspace = path.join(fixture, "project");
  const destination = path.join(fixture, "approved.txt");
  try {
    await mkdir(workspace);
    await writeFile(destination, "original\n");
    const stat = await lstat(workspace, { bigint: true });
    const grant = { root: workspace, rootIdentity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
      excludedPaths: [], protectedPaths: [] };
    const command = { grant, runtime: "/bin", command: "/bin/sh",
      args: ["-c", 'printf "%s\\n" "$1" > "$2"', "report", "approved", destination] };
    const denied = await runSandbox(command);
    expect(denied.code).not.toBe(0);
    expect(await readFile(destination, "utf8")).toBe("original\n");
    let approvals = 0;
    const permitted = await runSandbox({ ...command, exception: { writePaths: [destination] },
      approveOnce: () => { approvals++; return true; } });
    expect(approvals).toBe(1);
    expect(permitted.code).toBe(0);
    expect(await readFile(destination, "utf8")).toBe("approved\n");
    const again = await runSandbox({ ...command, args: [...command.args.slice(0, -2), "second", destination] });
    expect(again.code).not.toBe(0);
    expect(await readFile(destination, "utf8")).toBe("approved\n");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Windows rejects out-of-runtime commands and unsupported project exceptions before execution", async () => {
  test.skip(process.platform !== "win32", "Windows project grants must fail closed.");
  const fixture = await mkdtemp(path.join(await realpath(tmpdir()), "officedex-v2-dev-export-"));
  try {
    const workspace = path.join(fixture, "project");
    const other = path.join(fixture, "other");
    const destination = path.join(fixture, "outside.txt");
    await Promise.all([mkdir(workspace), mkdir(other), writeFile(destination, "original")]);
    const stat = await lstat(workspace, { bigint: true });
    const command = { command: process.execPath, runtime: path.dirname(process.execPath),
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'changed')", destination] };
    await expect(runSandbox({ ...command, workspace, runtime: other })).rejects.toThrow("Executable outside the trusted runtime");
    let approvals = 0;
    const grant = { root: workspace, rootIdentity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
    await expect(runSandbox({ ...command, grant, exception: { writePaths: [destination] },
      approveOnce: () => { approvals++; return true; } })).rejects.toThrow("Windows sandbox cannot enforce");
    expect(approvals).toBe(0);
    expect(await readFile(destination, "utf8")).toBe("original");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
