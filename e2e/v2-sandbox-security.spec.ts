import { expect, test } from "@playwright/test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runSandbox } from "../packages/sandbox/src/run.mjs";

test("macOS project grants confine a report export to one approved invocation", async () => {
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
