#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const builder = fileURLToPath(new URL("./build-v2-desktop.mjs", import.meta.url));
const usage = "Usage: node scripts/dist-win.mjs --output <dir> --kit <dir> --editor <dir> " +
  "--officecli <dir> --presentation <compiled-dir> [--arch x64|arm64] [--version <version>] " +
  "[--electron-dist <dir>] [--dir | --installer]";

export function windowsBuildArgs(args, platform = process.platform) {
  if (args.includes("--zip") || args.includes("--inputs") || args.includes("--only")) {
    throw new Error(`Windows v2 uses NSIS or --dir with explicit release artifacts.\n${usage}`);
  }
  if (args.includes("--installer") && args.includes("--dir")) {
    throw new Error("Choose --installer or --dir");
  }
  if (platform !== "win32") throw new Error("Run the Windows Electron build on Windows");
  return [builder, ...args.filter(arg => arg !== "--installer")];
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") console.log(usage);
    else {
      const result = spawnSync(process.execPath, windowsBuildArgs(args), { stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status === null) throw new Error(`Windows build stopped by ${result.signal}`);
      process.exitCode = result.status;
    }
  } catch (error) {
    console.error(`dist-win: ${error.message}`);
    process.exitCode = 1;
  }
}
