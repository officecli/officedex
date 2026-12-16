import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { chmod, link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { readTestProfile } from "./support/v2-generation";

test("the generation profile must be private, regular and unlinked", async () => {
  const root = await mkdtemp(join(tmpdir(), "profile check "));
  const file = join(root, "sample.env");
  try {
    await writeFile(file, "SAMPLE=fixture", { mode: 0o600 });
    const icacls = (...args: string[]) => promisify(execFile)("icacls.exe", [file, ...args]);
    if (process.platform === "win32") {
      const { stdout } = await promisify(execFile)("whoami.exe", ["/user", "/fo", "csv", "/nh"]);
      const sid = stdout.match(/S-1-[\d-]+/)![0];
      await icacls("/inheritance:r", "/grant:r", `*${sid}:(F)`);
    }
    await expect(readTestProfile(file)).resolves.toEqual({ SAMPLE: "fixture" });
    await expect(readTestProfile(root)).rejects.toThrow("private regular file");
    const alias = join(root, "alias");
    await link(file, alias);
    await expect(readTestProfile(alias)).rejects.toThrow("private regular file");
    await rm(alias);
    if (process.platform === "win32") await icacls("/grant", "*S-1-1-0:(R)");
    else await chmod(file, 0o644);
    await expect(readTestProfile(file)).rejects.toThrow("private regular file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
