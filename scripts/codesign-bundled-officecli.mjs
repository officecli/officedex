// Signs OfficeCLI and the v2 Offline Kit binaries before re-sealing the app.
//
// Usage:
//   node scripts/codesign-bundled-officecli.mjs --app build/bin/OfficeDex.app [--layout v1|v2] [--identity "Developer ID Application: ..."]
//
// Identity defaults to "-" (ad-hoc) which matches what `wails build` self-signs
// the outer app with when no signing identity is configured.

import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { access, copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hasV2Resources, V2_KIT_BINARIES } from "./verify-packaged-runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_NODE_ENTITLEMENTS = path.join(HERE, "..", "build", "darwin", "node-entitlements.plist");

function parseArgs(argv) {
  const out = { app: "", identity: "-", entitlements: null, nodeEntitlements: DEFAULT_NODE_ENTITLEMENTS, sourceBinary: "", binaryName: "officecli", layout: "auto" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--app") out.app = argv[++i];
    else if (arg === "--identity") out.identity = argv[++i];
    else if (arg === "--entitlements") out.entitlements = argv[++i];
    else if (arg === "--node-entitlements") out.nodeEntitlements = argv[++i];
    else if (arg === "--source") out.sourceBinary = argv[++i];
    else if (arg === "--binary-name") out.binaryName = argv[++i];
    else if (arg === "--layout") out.layout = argv[++i];
  }
  return out;
}

export function codesignEntitlementsForTarget({
  target,
  app,
  defaultEntitlements,
  nodeEntitlements,
}) {
  const mopRuntimePrefix = path.join(app, "Contents", "Resources", "mop-runtime") + path.sep;
  return target.startsWith(mopRuntimePrefix) ? nodeEntitlements : defaultEntitlements;
}

export function buildCodesignTargets({ app, binaryName = "officecli", layout = "v1" }) {
  if (!["v1", "v2"].includes(layout)) throw new Error(`unknown package layout: ${layout}`);
  if (!binaryName || binaryName !== path.basename(binaryName) || [".", ".."].includes(binaryName) ||
      (layout === "v2" && binaryName !== "officecli")) {
    throw new Error("invalid bundled OfficeCLI binary name");
  }
  const resources = path.join(app, "Contents", "Resources");
  return [
    path.join(resources, "officecli", binaryName),
    ...(layout === "v2" ? V2_KIT_BINARIES.map(binary => path.join(resources, "offline-kit", binary)) : []),
    app,
  ];
}

export function buildBundledSigningPlan({ app, binaryName, layout, identity = "-", entitlements = null }) {
  const targets = buildCodesignTargets({ app, binaryName, layout });
  return targets.map((target, index) => {
    const outer = target === app;
    const args = ["--force", "--sign", identity, "--options", "runtime"];
    if (layout === "v2" && identity !== "-") args.push("--timestamp");
    else if (!outer || layout === "v2") args.push("--timestamp=none");
    if (entitlements && (index === 0 || outer)) args.push("--entitlements", entitlements);
    else if (layout === "v2" && outer) args.push("--preserve-metadata=entitlements");
    return { target, args: [...args, target] };
  });
}

export function buildNotarizationSigningPlan({
  app,
  binaries,
  defaultEntitlements = null,
  nodeEntitlements = DEFAULT_NODE_ENTITLEMENTS,
}) {
  const macOSDir = path.join(app, "Contents", "MacOS");
  const mainExecutable = binaries.find((target) => target.startsWith(`${macOSDir}${path.sep}`));
  const innerBinaries = binaries.filter((target) => target !== mainExecutable);
  const executablePlan = [...innerBinaries, ...(mainExecutable ? [mainExecutable] : [])].map((target) => ({
    target,
    entitlements: codesignEntitlementsForTarget({
      target,
      app,
      defaultEntitlements,
      nodeEntitlements,
    }),
    bundle: false,
  }));
  return [
    ...executablePlan,
    { target: app, entitlements: defaultEntitlements, refreshRuntimeManifest: false, bundle: true },
  ];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (process.platform !== "darwin") {
    console.log("[codesign] not on darwin, skipping");
    return;
  }
  if (!args.app) {
    console.error("[codesign] --app <path/to/X.app> is required");
    process.exit(2);
  }

  const resources = path.join(args.app, "Contents", "Resources");
  const layout = args.layout === "auto" ? (await hasV2Resources(resources) ? "v2" : "v1") : args.layout;
  const plan = buildBundledSigningPlan({ ...args, layout });
  const targetBinary = plan[0].target;
  if (args.entitlements) await access(args.entitlements);

  // Wails does not copy extra resources automatically; stage the bundled
  // officecli into Resources/officecli/ if a source path was provided.
  if (args.sourceBinary) {
    try {
      await access(args.sourceBinary);
    } catch {
      console.error(`[codesign] source binary not found at ${args.sourceBinary}`);
      process.exit(2);
    }
    await mkdir(path.dirname(targetBinary), { recursive: true });
    await copyFile(args.sourceBinary, targetBinary);
    console.log(`[codesign] staged ${args.sourceBinary} -> ${targetBinary}`);
  }

  for (const { target } of plan) {
    try {
      await access(target);
    } catch {
      throw new Error(`[codesign] required bundled executable not found at ${target}`);
    }
  }
  // The outer seal covers files added or changed in Resources. Keep the
  // separately signed inner executables intact by signing without --deep.
  for (const { target, args: codesignArgs } of plan) {
    console.log(`[codesign] ${args.identity === "-" ? "(ad-hoc) " : ""}${target}`);
    await run("/usr/bin/codesign", codesignArgs);
  }
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

const scriptPath = fileURLToPath(import.meta.url);
const isMain = process.argv[1] && path.resolve(process.argv[1]) === scriptPath;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
