import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const localEnv = join(root, ".env.desktop.local");
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

for (const [name, kind] of [
  ["OFFICEDEX_ELECTRON_BINARY", "file"],
  ["OFFICEDEX_KIT_BINARY", "file"],
  ["OFFICEDEX_EDITOR_DIST", "directory"],
  ["OFFICEDEX_DEV_USER_DATA_DIR", "profile"],
]) {
  const value = process.env[name];
  const info = value && isAbsolute(value) && statSync(value, { throwIfNoEntry: false });
  if (!value || !isAbsolute(value) || (kind === "file" && !info?.isFile()) ||
      (kind === "directory" && !info?.isDirectory()) || (kind === "profile" && info && !info.isDirectory())) {
    throw new Error(`Set ${name} to an absolute ${kind} path in .env.desktop.local or your shell before launching the desktop.`);
  }
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = spawnSync(env.OFFICEDEX_ELECTRON_BINARY, [join(root, "apps/desktop/main.mjs"), ...process.argv.slice(2)], {
  cwd: root, env, stdio: "inherit",
});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
