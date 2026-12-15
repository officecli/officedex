import { isDeepStrictEqual, parseArgs } from "node:util";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseLicenseFiles } from "./bundle-licenses.mjs";
import { artifactTreeDigest, looseDependencyNotices, renderNotices } from "./dependency-licenses.mjs";
import { verifyElectronNotices } from "./electron-licenses.mjs";
import { artifactDigest } from "./license-artifact-digest.mjs";
import { scanReleaseFonts, sha256, walkReleaseFiles } from "./release-font-inventory.mjs";
import { loadLicenseReviews, readLicenseMaterial } from "./reviewed-license-evidence.mjs";
import { checkSdkPayload } from "./sdk-distribution.mjs";

const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));

const lightningSource = "https://github.com/parcel-bundler/lightningcss/tree/1d680fa14e9a089c92dc0929f869d6757ae91c30";
const lightningLicense = "5eba353fe5076ac3432177f8ab1cf75e3afcd0584251e37c3bfead5f447d040e";
const lightningBindings = {
  "lightningcss-darwin-arm64": "1dde3ce400bf90531521ab4c13ba0c8b09a3faa5211c4b9442f2908d784f1df9",
  "lightningcss-darwin-x64": "b9b4c965079fabadd966ca3fdcafa330252d8bd126d31e42e3701e2885108166",
  "lightningcss-win32-arm64-msvc": "a2e857f84767de7e39da00d908696824ffaeea38251f49b048b2d8cf42dfdb6c",
  "lightningcss-win32-x64-msvc": "d043df0f0675e7fffed4cf8b8c33e28639ec9f21d445c21e7fe4985e4a9b5a91",
};
const lightningModules = {
  "browserslistToTargets.js": "18b2c767c8623273e0c5ead5bb8e09f3f843d8401aaa6518dbdd20337849f37b",
  "composeVisitors.js": "0d5aeaeaf42ccc6c64d10add07aa243102cdc8c6c25c3e2ebb1b01c46a1356f5",
  "flags.js": "646027f1c0977cf151916b221edf51c2b4287ff5b5028c60243f6b014e9a388d",
  "index.js": "8b7f10ff14d65a382bd7041a747df4a0d4b7c4e22b2842bcaca2588cd86bb045",
  "index.mjs": "e1a8e4ea3242b6e95d13aeddb3ef95ff9d3282852e23257618f784566484e452",
};
const maxInputBytes = 256 * 1024 * 1024;

async function regular(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || !stat.size || stat.size > maxInputBytes) {
    throw new Error(`Missing or invalid license input: ${path}`);
  }
  return readFile(path);
}

export function licenseLayout(app) {
  const platform = app.toLowerCase().endsWith(".app") ? "darwin" : "win32";
  const resources = join(app, platform === "darwin" ? "Contents/Resources" : "resources");
  return { resources, platform };
}

function appAccess({ resources, appTree }) {
  if (appTree) return {
    readApp: path => regular(join(appTree, path)),
    visitApp: visit => walkReleaseFiles(appTree, visit),
  };
  const asar = packaging("@electron/asar");
  const archive = join(resources, "app.asar");
  const readApp = async (path, allowEmpty = false) => {
    const stat = asar.statFile(archive, path, false);
    if (!Number.isSafeInteger(stat.size) || stat.size < (allowEmpty ? 0 : 1) || stat.size > maxInputBytes) {
      throw new Error(`Invalid ASAR file size: ${path}`);
    }
    return stat.unpacked ? regular(join(resources, "app.asar.unpacked", path)) : asar.extractFile(archive, path, false);
  };
  return {
    readApp,
    async visitApp(visit) {
      const entries = asar.listPackage(archive).map(name => name.replaceAll("\\", "/").replace(/^\//, ""));
      const expected = new Set();
      for (const path of entries) {
        if (path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid ASAR path");
        const stat = asar.statFile(archive, path, false);
        if ("link" in stat) throw new Error(`ASAR link is not a release input: ${path}`);
        if ("files" in stat) continue;
        if (stat.unpacked) expected.add(path);
        await visit(path, () => readApp(path, true));
      }
      const unpacked = join(resources, "app.asar.unpacked");
      if (expected.size || await lstat(unpacked).catch(error => {
        if (error.code !== "ENOENT") throw error;
      })) {
        await walkReleaseFiles(unpacked, async path => {
          if (!expected.delete(path)) throw new Error(`Undeclared unpacked ASAR file: ${path}`);
        });
        if (expected.size) throw new Error("Missing unpacked ASAR files");
      }
    },
  };
}

function readEntries(bytes) {
  const entries = JSON.parse(bytes);
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing bundled dependency inventory");
  const seen = new Set();
  for (const { name, version, notices, license, sha256: digest } of entries) {
    if (typeof name !== "string" || !name || typeof version !== "string" || !version ||
        !notices || typeof notices !== "object" || Array.isArray(notices) ||
        Object.values(notices).some(text => typeof text !== "string" || !text.trim()) ||
        ((!Object.keys(notices).length || license === "MPL-2.0") &&
          (typeof digest !== "string" || !/^[a-f\d]{64}$/.test(digest))) ||
        seen.has(`${name}@${version}`)) throw new Error("Invalid bundled dependency inventory");
    seen.add(`${name}@${version}`);
  }
  return entries;
}

function reviewComponent(reviews, { component, digest, missing }) {
  const review = reviews.get(`${component} ${digest}`);
  return review ?
    { component, sha256: digest, review: review.review, reviewer: review.reviewer, basis: review.basis,
      evidence: review.evidence.map(({ file, sha256 }) => ({ file, sha256, bundledFile: `evidence-${sha256.slice(0, 16)}-${file}` })) } :
    { component, sha256: digest, missing };
}

async function lightningCssSource(entry) {
  const { name, version, directory, notices } = entry;
  if (version !== "1.33.0" || sha256(notices.LICENSE ?? "") !== lightningLicense) return;
  if (name === "lightningcss") {
    const modules = [];
    await walkReleaseFiles(join(directory, "node"), async (path, read) => {
      if (/\.[cm]?js$/.test(path)) modules.push([path, sha256(await read())]);
    });
    if (isDeepStrictEqual(Object.fromEntries(modules), lightningModules)) return lightningSource;
  } else if (Object.hasOwn(lightningBindings, name)) {
    const binary = name.replace("lightningcss-", "lightningcss.") + ".node";
    if (artifactDigest(await regular(join(directory, binary)), binary) === lightningBindings[name]) return lightningSource;
  }
}

const optionalStat = path => lstat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
});

async function dependencyEvidence({ resources, readApp, write, reviews }) {
  const bundled = readEntries(await readApp("BUNDLED_DEPENDENCY_LICENSES.json"));
  const notice = await readApp("BUNDLED_DEPENDENCY_LICENSES.txt");
  if (!notice.equals(Buffer.from(renderNotices(bundled)))) throw new Error("Bundled dependency text disagrees with build inventory");

  const directory = join(resources, "presentation/node_modules");
  const modules = await optionalStat(directory);
  if (modules && !modules.isDirectory()) throw new Error(`Expected a regular directory: ${directory}`);
  const loose = modules ? await looseDependencyNotices(directory, { includeLocations: true }) : [];
  if (modules && !loose.length) throw new Error("Presentation runtime dependency inventory is empty");
  const noticeFile = join(resources, "licenses/PRESENTATION_DEPENDENCY_LICENSES.txt");
  if (!modules && !write && await optionalStat(noticeFile)) {
    throw new Error(`Stale presentation dependency notices: ${noticeFile}`);
  }
  const components = [];
  for (const entry of [...bundled, ...loose]) {
    const component = `${entry.name}@${entry.version}`;
    if (!Object.keys(entry.notices).length) {
      const digest = entry.sha256 ?? await artifactTreeDigest(entry.directory, path => path === "node_modules");
      components.push(reviewComponent(reviews, { component, digest, missing: "Provide full license and copyright/third-party notices." }));
    }
    if (entry.license === "MPL-2.0") {
      const source = entry.directory && await lightningCssSource(entry);
      if (source) entry.source = source;
      else {
        const digest = entry.sha256 ?? await artifactTreeDigest(entry.directory, path => path === "node_modules");
        const review = reviewComponent(reviews, {
          component: `${component}:source`, digest, missing: "Identify the corresponding source for this exact MPL-2.0 build.",
        });
        components.push(review);
      }
    }
  }
  if (modules) {
    const text = Buffer.from(renderNotices(loose));
    if (write) await writeFile(noticeFile, text);
    else if (!(await regular(noticeFile)).equals(text)) throw new Error("Presentation dependency notices disagree with bundled packages");
  }
  return components;
}

export async function checkReleaseFontManifest({ resources, visitApp, write = false, reviews = new Map() }) {
  const rules = JSON.parse(await readFile(join(root, "third_party/fonts/release-fonts.json"), "utf8"));
  const fonts = [];
  const components = [];
  for (const entry of await scanReleaseFonts({ visitApp, resources, inspectFile: checkSdkPayload })) {
    const reviewed = rules[entry.sha256];
    const missing = reviewed?.missing ?? (!reviewed ?
      "Supplier: identify this exact font and provide source, copyright and full redistribution license." : null);
    const licenseFile = reviewed?.licenseFile;
    if ((!missing && !licenseFile) || (licenseFile && !Object.hasOwn(releaseLicenseFiles, licenseFile))) {
      throw new Error(`Missing reviewed license reference for font ${entry.sha256}`);
    }
    if (licenseFile) await regular(join(resources, "licenses", licenseFile));
    const review = missing && reviewComponent(reviews, { component: "font", digest: entry.sha256, missing });
    if (review) components.push(review);
    fonts.push({
      ...entry,
      family: reviewed?.family ?? null,
      status: review?.missing ? "unresolved" : "verified",
      license: reviewed?.license ?? null,
      licenseFile: licenseFile ?? null,
      source: reviewed?.source ?? null,
      missing: review?.missing ?? null,
      ...(review?.review ? { review: review.review, evidence: review.evidence } : {}),
    });
  }
  const file = join(resources, "licenses/FONT_LICENSES.json");
  const manifest = { format: 1, fonts };
  if (write) await writeFile(file, JSON.stringify(manifest, null, 2) + "\n");
  else if (!isDeepStrictEqual(JSON.parse(await regular(file)), manifest)) {
    throw new Error("FONT_LICENSES.json differs from the fonts or reviewed evidence in the release payload");
  }
  const blockers = fonts.filter(font => font.missing).map(font =>
    `${font.family ?? "Unknown font"} ${font.sha256} at ${font.locations[0]}: ${font.missing}`);
  return { fonts, blockers, components };
}

async function externalComponentEvidence({ resources, readApp, platform, reviews }) {
  const components = [];
  for (const [component, resource, missing, notice] of [
    ["offline-kit", "offline-kit", "Provide the supplier grant covering redistribution and the shipped use case, and complete notices.", "OfflineKit-LICENSE.md"],
    ["offline-editor", "offline-editor", "Provide redistribution evidence and third-party notices for this precompiled editor."],
    ["presentation", "presentation", "Provide redistribution evidence and third-party notices for this precompiled runtime and converter."],
  ]) {
    const payload = await artifactTreeDigest(join(resources, resource), path => component === "presentation" && path === "node_modules");
    const digest = notice ? sha256(JSON.stringify([payload, sha256(await regular(join(resources, "licenses", notice)))])) : payload;
    components.push(reviewComponent(reviews, { component, digest, missing }));
  }
  const rg = `vendor/ripgrep/${platform === "win32" ? "rg.exe" : "rg"}`;
  const digest = artifactDigest(await readApp(rg), rg);
  components.push(reviewComponent(reviews, {
    component: "vscode-ripgrep-native", digest,
    missing: "Provide complete linked dependency notices for these native binary bytes.",
  }));
  return components;
}

export async function auditReleaseLicenses({ resources, platform, appTree, write = false }, {
  readReviews = loadLicenseReviews, verifyRuntimeNotices = verifyElectronNotices,
} = {}) {
  if (write && !appTree) throw new Error("Generate notices only against staged inputs before signing");
  const licenses = join(resources, "licenses");
  if (!(await lstat(licenses)).isDirectory()) throw new Error("Missing regular release license directory");
  const { readApp, visitApp } = appAccess({ resources, appTree });
  for (const [name, path] of Object.entries(releaseLicenseFiles)) {
    if (!(await regular(join(licenses, name))).equals(await regular(join(root, path)))) {
      throw new Error(`Bundled notice does not match reviewed source: ${name}`);
    }
  }
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    if (!(await readApp(name)).equals(await regular(join(root, name)))) throw new Error(`ASAR ${name} differs from source`);
  }
  await verifyRuntimeNotices(licenses, platform);
  const reviews = await readReviews();
  const dependencies = await dependencyEvidence({ resources, readApp, write, reviews });
  const external = await externalComponentEvidence({ resources, readApp, platform, reviews });
  const { fonts, blockers, components } = await checkReleaseFontManifest({ resources, visitApp, write, reviews });
  const suppliers = [...dependencies, ...external];
  const allBlockers = [...blockers, ...suppliers.filter(entry => entry.missing)
    .map(entry => `${entry.component} ${entry.sha256}: ${entry.missing}`)];
  const matched = [...suppliers, ...components];
  for (const entry of matched) {
    if (!entry.review) continue;
    const review = reviews.get(`${entry.component} ${entry.sha256}`);
    for (const evidence of entry.evidence) {
      const { bundledFile } = evidence;
      const bytes = await readLicenseMaterial(review, evidence);
      const destination = join(licenses, bundledFile);
      if (write) await writeFile(destination, bytes);
      else if (!(await regular(destination)).equals(bytes)) throw new Error(`Bundled license evidence differs: ${bundledFile}`);
    }
  }
  const componentManifest = Buffer.from(JSON.stringify({ format: 1, components: matched }, null, 2) + "\n");
  const manifestPath = join(licenses, "REVIEWED_LICENSES.json");
  if (write) await writeFile(manifestPath, componentManifest);
  else if (!(await regular(manifestPath)).equals(componentManifest)) throw new Error("License review inventory disagrees with current artifacts");
  const report = Buffer.from(allBlockers.length ? allBlockers.join("\n") + "\n" : "No unresolved license evidence.\n");
  const reportPath = join(licenses, "LICENSE_REVIEW_REQUIRED.txt");
  if (write) {
    await writeFile(reportPath, report);
  } else if (!(await regular(reportPath)).equals(report)) {
    throw new Error("Bundled license blocker report disagrees with the release inventory");
  }
  return { fonts, blockers: allBlockers };
}

export function assertReleaseLicenses({ fonts, blockers }) {
  if (blockers.length) throw new Error(`G3.4 release license gate failed (${fonts.length} distinct fonts):\n${blockers.join("\n")}`);
  return { fonts };
}

export async function verifyReleaseLicenses(options) {
  return assertReleaseLicenses(await auditReleaseLicenses(options));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { app: { type: "string" }, resources: { type: "string" },
      "app-tree": { type: "string" }, platform: { type: "string" }, generate: { type: "boolean" } } });
    const options = values.app && !values.resources && !values["app-tree"] && !values.platform && !values.generate ?
      licenseLayout(resolve(values.app)) :
      !values.app && values.resources && values.platform && values["app-tree"] ?
        { resources: resolve(values.resources), platform: values.platform, appTree: resolve(values["app-tree"]), write: values.generate } :
        null;
    if (!options) throw new Error("Usage: release-licenses.mjs --app <OfficeDex.app|win-unpacked> or --app-tree <staged-app> --resources <staged-resources> --platform <darwin|win32> [--generate]");
    const { fonts } = await verifyReleaseLicenses(options);
    console.log(`Verified release licenses for ${fonts.length} distinct fonts`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
