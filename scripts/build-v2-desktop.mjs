import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stageApp } from "./pack-v2-app.mjs";
import { electronVersion, stageElectronNotices } from "./electron-licenses.mjs";
import { auditReleaseLicenses, assertReleaseLicenses } from "./release-licenses.mjs";
import { kitVersion, stageV2Resources } from "./stage-v2-resources.mjs";
import { runtimeProbeEnv, verifyRelocatableRuntime } from "./relocatable-runtime.mjs";
import { tmpdir } from "node:os";

const root = fileURLToPath(new URL("../", import.meta.url));
const tools = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
const { values } = parseArgs({ options: {
  output: { type: "string" }, version: { type: "string" }, kit: { type: "string" }, editor: { type: "string" },
  officecli: { type: "string" }, presentation: { type: "string" }, arch: { type: "string", default: process.arch },
  "electron-dist": { type: "string" }, dir: { type: "boolean" },
  "kit-edition": { type: "string", default: "commercial" },
} });
const kitEdition = values["kit-edition"];
if (kitEdition !== "commercial" && !(values.dir && kitEdition === "community")) {
  throw new Error("Use --kit-edition commercial for releases; community is only available with --dir");
}
for (const name of ["output", "kit", "editor", "officecli", "presentation"]) {
  if (!values[name]) throw new Error(`Missing --${name}`);
}
if (!["darwin", "win32"].includes(process.platform)) throw new Error("Build on macOS or Windows");
if (!values.dir && values.arch !== process.arch) {
  throw new Error("Build the release on a matching architecture to run the bundled runtime checks");
}
const output = resolve(values.output);
const version = values.version ?? tools("./package.json").version;
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { env, cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`);
}

// Keep signed artifacts and exact pack inputs together for subsequent update verification.
await mkdir(output, { recursive: true });
const work = await mkdtemp(join(output, "build-"));
const app = join(work, "app");
const resources = join(work, "resources");
const dist = join(work, "dist");
const vite = dirname(tools.resolve("vite/package.json", { paths: [join(root, "apps/shell")] }));
run(process.execPath, [join(vite, "bin/vite.js"), "build",
  join(root, "apps/shell")]);
await stageApp(app, { version, platform: process.platform, arch: values.arch });
await stageV2Resources({ out: resources, platform: process.platform, arch: values.arch,
  kit: values.kit, editor: values.editor, officecli: values.officecli, presentation: values.presentation });
await stageElectronNotices(join(resources, "licenses"), {
  platform: process.platform, arch: values.arch, electronDist: values["electron-dist"],
});
const licenseAudit = await auditReleaseLicenses({ resources, platform: process.platform, appTree: app, write: true });
if (values.dir && licenseAudit.blockers.length) {
  console.warn(`Local --dir build has ${licenseAudit.blockers.length} license blockers. See ${join(resources, "licenses/LICENSE_REVIEW_REQUIRED.txt")}`);
} else assertReleaseLicenses(licenseAudit);
const runtime = await verifyRelocatableRuntime(resources, {
  arch: values.arch, expectedKitVersion: kitVersion, expectedKitEdition: kitEdition,
});
console.log(runtime.probed ? `Relocated runtime versions (${kitEdition}): ${JSON.stringify(runtime.versions)}` : runtime.reason);
if (values.arch === process.arch) {
  const cliHome = await mkdtemp(join(tmpdir(), "officedex-v2-cli-release-"));
  try {
    const binary = join(resources, "officecli", process.platform === "win32" ? "officecli.exe" : "officecli");
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "capabilities/get", params: {} });
    const probe = spawnSync(binary, ["agent-bridge"], { encoding: "utf8", timeout: 15000,
      env: runtimeProbeEnv(cliHome), input: `Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}` });
    const response = probe.stdout?.split("\r\n\r\n")[1];
    const caps = response && JSON.parse(response).result;
    const svg = caps?.pptx_svg_design;
    const presentation = caps?.pptx_presentation_runtime;
    if (probe.status !== 0 || svg?.v1 !== true || svg.backend !== "svg-design" || svg.contract !== "svg-design/v1" ||
        presentation?.ssr_bundle_v1 !== true || presentation?.vite_free !== true) {
      throw new Error("The bundled OfficeCLI must support svg-design/v1 and the Vite-free presentation SSR bundle v1");
    }
  } finally { await rm(cliHome, { recursive: true, force: true }); }
}
run(process.execPath, [tools.resolve("electron-builder/cli.js"), "--projectDir", app,
  "--config", join(root, "apps/desktop/electron-builder.config.cjs"), process.platform === "darwin" ? "--mac" : "--win",
  ...(values.dir ? ["dir"] : []), `--${values.arch}`, "--publish", "never", `-c.electronVersion=${electronVersion}`,
  ...(values["electron-dist"] ? [`-c.electronDist=${resolve(values["electron-dist"])}`] : [])],
{ ...process.env, OFFICEDEX_V2_APP_DIR: app, OFFICEDEX_V2_RESOURCES_DIR: resources, OFFICEDEX_V2_OUTPUT_DIR: dist });
console.log(dist);
