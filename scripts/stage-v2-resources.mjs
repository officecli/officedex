#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib } from "node:zlib";
import { maxPackedResourceBytes, packedResourcePath } from "../packages/kit-host/src/resources.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const kitVersion = "0.3.0-rc.45";
import { assertPortableExecutable } from "./pe-executable.mjs";
import { assertMacBinary } from "./macho-executable.mjs";
import { presentationBundle, presentationHost, verifyPresentationRuntime } from "./presentation-runtime.mjs";
import { MAX_RELATIVE_PATH } from "./verify-packaged-runtime.mjs";
import { releaseLicenseFiles } from "./bundle-licenses.mjs";

const script = fileURLToPath(import.meta.url);
const compress = promisify(brotliCompress);
const repo = path.dirname(path.dirname(script));
const required = ["out", "platform", "arch", "kit", "editor", "officecli", "presentation"];
const usage = "Usage: node scripts/stage-v2-resources.mjs --out <new-dir> --platform <darwin|win32> " +
  "--arch <arm64|x64> --kit <dir> --editor <dir> --officecli <dir> --presentation <dir> " +
  "[--skills <dir>] [--licenses <dir>]";
const skillsToShip = {
  "grill-me": ["SKILL.md"],
  "sheet-data-analysis": ["SKILL.md"],
  "research-report": ["SKILL.md"],
  "doc-to-deck": ["SKILL.md"],
  "aippt-jssdk-design": ["SKILL.md", "policy.json", "registry.json", "snapshot.json", "availability.json"],
  "aippt-jssdk-video": ["SKILL.md"],
  "aippt-jssdk-animation": ["SKILL.md", "registry.json", "snapshot.json", "scripts/validate-animation.mjs"],
};
const svgRuntimeFiles = [
  "package.json",
  "bos/dist/mop-wasm/pkg/mop_wasm_bg.wasm",
  "packages/mop-wasm/mop_wasm_bg.wasm",
  "packages/mop-wasm/mop_wasm.js",
  "tools/execute-svg.mjs",
  "tools/svg-lint.mjs",
  "tools/lib/svg-slide-host.mjs",
  "tools/lib/svg-slide-runtime.mjs",
  "tools/lib/jssdk-vibe-ops.mjs",
  "tools/lib/mop-converter-client.mjs",
  "tools/lib/mop-resource-uris.mjs",
  "tools/lib/mop-picture-color-change.mjs",
  "tools/lib/mop-group-blip-fill.mjs",
  "tools/lib/mop-chart-picture-options.mjs",
  "tools/lib/smartart-import-fallback.mjs",
  "tools/batch-convert-pptx-to-mop.mjs",
  presentationHost,
];
const presentationDevelopmentPaths = [
  "packages/presentation-engine/src", "packages/presentation-engine/node_modules",
  "packages/presentation-office-js/src", "packages/presentation-office-js/node_modules",
  "packages/presentation-office-js/README.md", "packages/presentation-office-js/reference-cache",
  "packages/presentation-office-js/differential", "packages/presentation-office-js/scripts",
  "packages/presentation-office-js/baseline", "packages/deps/smartart/src",
  "packages/deps/smartart/node_modules", "packages/svg-slide/src", "mop/runtime/test",
];

function parseArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i].startsWith("--") && args[i].slice(2);
    const value = args[i + 1];
    if (![...required, "skills", "licenses"].includes(flag) || Object.hasOwn(result, flag) ||
      !value || value.startsWith("--")) throw new Error(`Invalid option: ${args[i]}\n${usage}`);
    result[flag] = value;
  }
  return result;
}

function checkPath(relative) {
  if (relative.length > MAX_RELATIVE_PATH) throw new Error(`Resource path exceeds ${MAX_RELATIVE_PATH} characters: ${relative}`);
  if (relative.split("/").some(name => !name || /^\.+$/.test(name) || /[<>:"\\|?*\x00-\x1f]|[ .]$/.test(name) ||
    /^\._|^\.DS_Store$|^\.git$/i.test(name) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))) {
    throw new Error(`Invalid resource path: ${relative}`);
  }
}

async function directory(source) {
  const absolute = path.resolve(source);
  if (!(await lstat(absolute)).isDirectory()) throw new Error(`Expected a real artifact directory: ${absolute}`);
  return realpath(absolute);
}

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// The supplied paths are artifact roots. Reject links at every level, including parents of catalog entries.
async function regular(root, relative) {
  checkPath(relative);
  const parts = relative.split("/");
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const info = await lstat(file);
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile() || !info.size) {
      throw new Error(`Expected a nonempty regular artifact file: ${file}`);
    }
  }
  return file;
}

async function json(root, relative) {
  return JSON.parse(await readFile(await regular(root, relative), "utf8"));
}

async function sha256(file, encoding) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

function overlap(a, b) {
  const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  return within(a, b) || within(b, a);
}

export async function stageV2Resources(options) {
  for (const key of required) {
    if (typeof options[key] !== "string" || !options[key]) throw new Error(`--${key} is required\n${usage}`);
  }
  const { platform, arch } = options;
  if (!["darwin", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) throw new Error(`Unsupported target ${platform}-${arch}`);
  const windows = platform === "win32";
  const executable = name => name + (windows ? ".exe" : "");
  const kit = await directory(options.kit);
  const editor = await directory(options.editor);
  const officecli = await directory(options.officecli);
  const presentation = await directory(options.presentation);
  const skills = await directory(options.skills ?? path.join(repo, "skills"));
  const licenses = options.licenses ? await directory(options.licenses) : repo;

  const requested = path.resolve(options.out);
  const parent = await realpath(path.dirname(requested));
  const out = path.join(parent, path.basename(requested));
  if ([kit, editor, officecli, presentation, skills, ...(options.licenses ? [licenses] : [])].some(source => overlap(source, out))) {
    throw new Error("The output directory must be separate from the artifact inputs");
  }
  async function assertNewOutput() {
    if (await exists(out)) throw new Error(`Output already exists: ${out}`);
  }
  await assertNewOutput();

  const kitRelease = await json(kit, "release.json");
  if (kitRelease?.version !== kitVersion || String(kitRelease.compat?.protocolVersion) !== "5") {
    throw new Error(`Expected Offline Kit ${kitVersion} with protocol 5`);
  }
  const editorIdentity = await json(editor, "officedex-editor.json");
  if (editorIdentity?.page !== kitVersion || !/^[a-f0-9]{64}$/.test(editorIdentity.bundleSha256 ?? "")) {
    throw new Error(`Expected Offline Editor ${kitVersion} with a staged bundle SHA-256`);
  }
  for (const name of presentationDevelopmentPaths) {
    if (await exists(path.join(presentation, name))) throw new Error(`Unexpected development payload in presentation artifact: ${name}`);
  }
  const { diagrams, metadata } = await presentationBundle(presentation, { platform, arch });
  const { sourceRevision } = metadata;
  const presentationMetadata = { name: metadata.name, platform, arch };
  if (typeof sourceRevision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceRevision)) {
    presentationMetadata.sourceRevision = sourceRevision;
  }
  const blankDeck = "tools/fixtures/blank-presentation";
  await regular(presentation, `${blankDeck}/content.json`);
  if (windows) {
    const officeRelease = await json(officecli, "version.json");
    if (officeRelease?.platform !== "windows" || officeRelease.arch !== (arch === "x64" ? "amd64" : arch) ||
        typeof officeRelease.version !== "string" || !officeRelease.version.trim()) {
      throw new Error(`Expected OfficeCLI version.json for Windows ${arch}`);
    }
  }
  for (const [skill, markers] of Object.entries(skillsToShip)) {
    for (const marker of markers) await regular(skills, `${skill}/${marker}`);
  }

  const temporary = await mkdtemp(path.join(parent, ".officedex-v2-resources-"));
  try {
    const names = new Map();
    function claim(relative) {
      checkPath(relative);
      for (let name = relative; name !== "."; name = path.posix.dirname(name)) {
        const key = name.normalize("NFC").toLowerCase();
        if (names.has(key) && names.get(key) !== name) throw new Error(`Case-colliding resource paths: ${names.get(key)} and ${name}`);
        names.set(key, name);
      }
    }

    async function copy(source, relative, native = false) {
      claim(relative);
      const destination = path.join(temporary, relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(source, destination);
      if (windows && (native || /\.(exe|dll|node)$/i.test(relative))) await assertPortableExecutable(destination, arch);
      if (!windows && (native || /\.(dylib|node)$/i.test(relative))) {
        await assertMacBinary(destination, arch);
        if (native) await chmod(destination, 0o755);
      }
      return destination;
    }

    async function copyTree(source, relative) {
      claim(relative);
      for (const entry of await readdir(source, { withFileTypes: true })) {
        if (/^(?:\._|\.DS_Store$)/i.test(entry.name)) continue;
        // Package-manager launchers can embed absolute paths from the build machine.
        if (entry.name === ".bin" && relative.endsWith("/node_modules")) continue;
        const from = path.join(source, entry.name);
        const to = `${relative}/${entry.name}`;
        if (entry.isDirectory()) await copyTree(from, to);
        else if (entry.isFile()) await copy(from, to);
        else throw new Error(`Unexpected link or special file in artifact: ${from}`);
      }
    }

    for (const name of [executable("offline-kit-runtime"), executable("compose-worker"), "modoc.js"]) {
      await copy(await regular(kit, name), `offline-kit/${name}`, name !== "modoc.js");
    }
    await copy(await regular(kit, "LICENSE.md"), "licenses/OfflineKit-LICENSE.md");

    const bundle = await copy(await regular(editor, "bundle/offline-editor.js"), "offline-editor/bundle/offline-editor.js");
    if (await sha256(bundle, "hex") !== editorIdentity.bundleSha256) {
      throw new Error("Offline Editor bundle does not match its staged identity");
    }
    const catalogPath = await copy(await regular(editor, "resources/catalog.json"), "offline-editor/resources/catalog.json");
    const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
    if (catalog?.format !== 1 || !catalog.files || typeof catalog.files !== "object" || Array.isArray(catalog.files) ||
        !["document", "presentation", "sheet"].every(suite => catalog.suites?.[suite]) || !Object.keys(catalog.files).length) {
      throw new Error("Invalid editor resource catalog or missing required suite");
    }
    const packedDigests = new Set();
    for (const [name, expected] of Object.entries(catalog.files)) {
      if (name === "catalog.json" || /^officedex-br(?:\/|$)/i.test(name) || typeof expected !== "string" || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(expected)) {
        throw new Error(`Invalid editor resource checksum: ${name}`);
      }
      const destination = await copy(await regular(editor, `resources/${name}`), `offline-editor/resources/${name}`);
      if (`sha256-${await sha256(destination, "base64")}` !== expected) throw new Error(`Editor resource hash mismatch: ${name}`);
      const { size } = await lstat(destination);
      if (size < 32768 || size > maxPackedResourceBytes) continue;
      if (!packedDigests.has(expected)) {
        const compressed = await compress(await readFile(destination), {
          params: { [zlib.BROTLI_PARAM_QUALITY]: 5 },
        });
        if (compressed.length >= size * 0.9) continue;
        const packed = path.join(temporary, "offline-editor/resources", packedResourcePath(expected));
        await mkdir(path.dirname(packed), { recursive: true });
        await writeFile(packed, compressed, { flag: "wx" });
        packedDigests.add(expected);
      }
      await rm(destination);
    }
    const cli = executable("officecli");
    await copy(await regular(officecli, cli), `officecli/${cli}`, true);
    if (windows) await copy(await regular(officecli, "version.json"), "officecli/version.json");
    for (const name of [...svgRuntimeFiles, "dist-ssr/manifest.json"]) {
      await copy(await regular(presentation, name), `presentation/${name}`);
    }
    const runtimeMetadataPath = "presentation/runtime.json";
    claim(runtimeMetadataPath);
    await writeFile(path.join(temporary, runtimeMetadataPath), JSON.stringify(presentationMetadata, null, 2) + "\n");
    for (const name of await readdir(path.join(presentation, "dist-ssr"))) {
      if (/^[\w-]+\.js$/.test(name)) {
        await copy(await regular(presentation, `dist-ssr/${name}`), `presentation/dist-ssr/${name}`);
      }
    }
    await copyTree(path.join(presentation, blankDeck), `presentation/${blankDeck}`);
    await copyTree(path.join(presentation, diagrams), `presentation/${diagrams}`);
    // The SVG round trip and template export still share this converter.
    const converter = `tools/bin/${executable("mop-convert")}`;
    await copy(await regular(presentation, converter), `presentation/${converter}`, true);
    for (const skill of Object.keys(skillsToShip)) await copyTree(await directory(path.join(skills, skill)), `skills/${skill}`);
    for (const [name, source] of Object.entries(releaseLicenseFiles)) {
      await copy(await regular(licenses, options.licenses ? name : source), `licenses/${name}`);
    }

    await verifyPresentationRuntime(path.join(temporary, "presentation"), { platform, arch });
    await assertNewOutput();
    await rename(temporary, out);
    return out;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    const args = process.argv.slice(2);
    console.log(args.length === 1 && args[0] === "--help" ? usage : await stageV2Resources(parseArgs(args)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
