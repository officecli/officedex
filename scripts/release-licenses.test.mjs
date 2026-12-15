import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { brotliCompressSync } from "node:zlib";
import { zipSync } from "fflate";
import { packedResourcePath } from "../packages/kit-host/src/resources.mjs";
import { releaseLicenseFiles } from "./bundle-licenses.mjs";
import { bundledModuleNotices, looseDependencyNotices, renderNotices } from "./dependency-licenses.mjs";
import { stageElectronNotices, verifyElectronNotices } from "./electron-licenses.mjs";
import { artifactDigest } from "./license-artifact-digest.mjs";
import { fontsInFile, sha256, walkReleaseFiles } from "./release-font-inventory.mjs";
import { assertReleaseLicenses, auditReleaseLicenses, checkReleaseFontManifest } from "./release-licenses.mjs";
import { loadLicenseReviews } from "./reviewed-license-evidence.mjs";

const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));

function sfnt() {
  const font = Buffer.alloc(92);
  font.write("OTTO");
  font.writeUInt16BE(4, 4);
  font.writeUInt16BE(64, 6);
  font.writeUInt16BE(2, 8);
  for (const [i, tag] of ["CFF ", "cmap", "head", "name"].entries()) {
    const record = 12 + 16 * i;
    font.write(tag, record);
    font.writeUInt32BE(76 + 4 * i, record + 8);
    font.writeUInt32BE(4, record + 12);
  }
  return font;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "officedex-release-licenses-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, bytes) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  return { root, put };
}

test("identifies font bytes independent of the filename and records unknown named files", () => {
  const font = sfnt();
  const identity = { sha256: sha256(font), format: "otf" };
  assert.deepEqual(fontsInFile("renamed.bin", font), [identity]);
  assert.deepEqual(fontsInFile("officecli.exe", Buffer.concat([Buffer.alloc(15), font, Buffer.alloc(20)])), [identity]);
  assert.deepEqual(fontsInFile("sheet.js", Buffer.from(`const url=\`data:font/otf;base64,\${encode(x)}\`;const x="${font.toString("base64")}"`)), [identity]);
  assert.deepEqual(fontsInFile("writer.css", Buffer.from(`src:url(data:font/otf;base64,${font.toString("base64")})`)), [identity]);
  assert.deepEqual(fontsInFile("font.ttf.0.bin", Buffer.from("unknown")), [{ sha256: sha256("unknown"), format: "unrecognized" }]);
});

test("manifests tie inline, native and packed font bytes to their locations and fail closed", async t => {
  const { root, put } = await fixture(t);
  const resources = join(root, "resources");
  const font = sfnt();
  const style = Buffer.from(`@font-face{src:url(data:font/otf;base64,${font.toString("base64")})}`);
  const digest = "sha256-" + createHash("sha256").update(style).digest("base64");
  const catalog = "resources/offline-editor/resources";
  const packed = join(catalog, packedResourcePath(digest));
  await put(`${catalog}/catalog.json`, JSON.stringify({ format: 1, files: { "nested/style.css": digest } }));
  await put(packed, brotliCompressSync(style));
  await put("resources/officecli/officecli", Buffer.concat([Buffer.alloc(12), font]));
  await put("app/main.js", `export const font="${font.toString("base64")}"`);
  await put("app/document.pptx", zipSync({ "ppt/fonts/font.fntdata": font }));
  await mkdir(join(resources, "licenses"));
  const options = { resources, visitApp: visit => walkReleaseFiles(join(root, "app"), visit) };
  const report = await checkReleaseFontManifest({ ...options, write: true });
  assert.deepEqual(report.fonts[0].locations, [
    "app.asar/document.pptx!/ppt/fonts/font.fntdata", "app.asar/main.js", "officecli/officecli", "offline-editor/resources/nested/style.css",
  ]);
  assert.equal(report.fonts[0].status, "unresolved");
  assert.throws(() => assertReleaseLicenses(report), /G3.4.*\nUnknown font/);
  assert.deepEqual(await checkReleaseFontManifest(options), report);

  report.fonts[0].status = "verified";
  await put("resources/licenses/FONT_LICENSES.json", JSON.stringify({ format: 1, fonts: report.fonts }));
  await assert.rejects(checkReleaseFontManifest(options), /differs from the fonts/);
  await put(packed, brotliCompressSync(Buffer.from("altered")));
  await assert.rejects(checkReleaseFontManifest(options), /hash mismatch/);
  await rm(join(root, packed));
  await assert.rejects(checkReleaseFontManifest(options), { code: "ENOENT" });
});

test("collects notices only for bundled modules and exposes dependencies without a notice", async t => {
  const { root, put } = await fixture(t);
  for (const name of ["used", "absent", "unused"]) {
    await put(`node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0", license: "MIT" }));
    await put(`node_modules/${name}/sub/index.js`, "export {}");
    if (name !== "absent") await put(`node_modules/${name}/LICENSE`, `Notice for ${name}`);
  }
  const files = ["used", "absent"].map(name => join(root, `node_modules/${name}/sub/index.js`));
  const bundled = await bundledModuleNotices(files);
  assert.deepEqual(bundled.map(entry => entry.name), ["absent", "used"]);
  assert.deepEqual(bundled[0].notices, {});
  assert.match(renderNotices(bundled), /used@1.0.0.*\nLICENSE\nNotice for used/);
  assert.deepEqual((await looseDependencyNotices(join(root, "node_modules"))).map(entry => entry.name), ["absent", "unused", "used"]);
});

test("rejects replacement Electron notices and mismatched target archives", async t => {
  const { root, put } = await fixture(t);
  await put("dist/LICENSE", "substitute");
  await put("dist/LICENSES.chromium.html", "substitute");
  const out = join(root, "licenses");
  await assert.rejects(stageElectronNotices(out, { platform: "darwin", arch: "arm64", electronDist: join(root, "dist") }),
    /expected original darwin Electron/);
  await assert.rejects(readFile(join(out, "Electron-LICENSE.txt")), { code: "ENOENT" });
  await put("dist/electron-v44.12.0-darwin-arm64.zip", "substitute");
  await assert.rejects(stageElectronNotices(out, { platform: "darwin", arch: "arm64", electronDist: join(root, "dist") }),
    /Expected official Electron archive/);
  await assert.rejects(verifyElectronNotices(out, "darwin"), { code: "ENOENT" });
});

async function releaseFixture(t) {
  const { root, put } = await fixture(t);
  const resources = join(root, "resources");
  const appTree = join(root, "app");
  const options = { resources, appTree, platform: "darwin" };
  const evidenceDirectory = join(root, "evidence");
  const registry = { format: 1, entries: [] };
  const checks = {
    readReviews: () => loadLicenseReviews(registry, evidenceDirectory),
    verifyRuntimeNotices: async () => {},
  };
  for (const [name, path] of Object.entries(releaseLicenseFiles)) {
    const text = await readFile(new URL(`../${path}`, import.meta.url));
    await put(`resources/licenses/${name}`, text);
    if (path === "LICENSE" || path === "THIRD_PARTY_NOTICES.md") await put(`app/${path}`, text);
  }
  const notices = [{ name: "demo", version: "1.0.0", license: "MIT", notices: { LICENSE: "Demo notice." } }];
  await put("app/BUNDLED_DEPENDENCY_LICENSES.json", JSON.stringify(notices));
  await put("app/BUNDLED_DEPENDENCY_LICENSES.txt", renderNotices(notices));
  await put("app/vendor/ripgrep/rg", "test version");
  await put("app/demo.otf", sfnt());
  await put("resources/licenses/OfflineKit-LICENSE.md", "fixture supplier notice");
  await put("resources/offline-kit/compose-worker", "worker");
  await put("resources/offline-editor/resources/catalog.json", '{"format":1,"files":{}}');
  await put("resources/presentation/runtime.json", "{}");

  const generate = () => auditReleaseLicenses({ ...options, write: true }, checks);
  return { put, resources, appTree, options, registry, checks, notices, generate };
}

test("absent presentation dependencies omit notices and verification rejects stale ones", async t => {
  const { resources, options, checks, generate } = await releaseFixture(t);
  const file = join(resources, "licenses/PRESENTATION_DEPENDENCY_LICENSES.txt");
  const audit = await generate();
  await assert.rejects(lstat(file), { code: "ENOENT" });
  assert.deepEqual(await auditReleaseLicenses(options, checks), audit);
  await writeFile(file, "stale");
  await assert.rejects(auditReleaseLicenses(options, checks), /Stale presentation dependency notices/);
});

test("empty, unreadable or linked presentation dependencies are not absent", async t => {
  const { resources, generate } = await releaseFixture(t);
  const directory = join(resources, "presentation/node_modules");
  await mkdir(directory);
  await assert.rejects(generate, /inventory is empty/);
  if (process.platform !== "win32" && process.getuid() !== 0) {
    await chmod(directory, 0);
    try {
      await assert.rejects(generate, { code: "EACCES" });
    } finally {
      await chmod(directory, 0o700);
    }
  }
  await rm(directory, { recursive: true });
  await symlink(join(resources, "licenses"), directory, "junction");
  await assert.rejects(generate, /Expected a regular directory/);
});

test("loose presentation packages still require matching notices and MPL source evidence", async t => {
  const { put, resources, options, checks, notices, generate } = await releaseFixture(t);
  await put("resources/presentation/node_modules/demo/package.json", JSON.stringify({ ...notices[0], license: "MPL-2.0" }));
  await put("resources/presentation/node_modules/demo/LICENSE", notices[0].notices.LICENSE);
  const audit = await generate();
  assert.ok(audit.blockers.some(reason => reason.includes("demo@1.0.0:source")));
  await writeFile(join(resources, "licenses/PRESENTATION_DEPENDENCY_LICENSES.txt"), "wrong");
  await assert.rejects(auditReleaseLicenses(options, checks), /notices disagree/);
});

test("release gate accepts only registry evidence matching the shipped component and material bytes", async t => {
  const { put, resources, appTree, options, registry, checks, notices, generate } = await releaseFixture(t);
  await put("resources/presentation/node_modules/demo/package.json", JSON.stringify(notices[0]));
  await put("resources/presentation/node_modules/demo/LICENSE", notices[0].notices.LICENSE);
  const first = await generate();
  assert.equal(first.blockers.length, 5);
  const { components } = JSON.parse(await readFile(join(resources, "licenses/REVIEWED_LICENSES.json")));
  for (const { component, sha256: digest } of components) {
    const text = `Synthetic review of ${component}`;
    const file = `${component}.txt`;
    await put(`evidence/${file}`, text);
    registry.entries.push({
      component, sha256: digest, review: "fixture-reviewed", reviewer: "fixture reviewer",
      basis: "Synthetic test material", evidence: [{ file, sha256: sha256(text) }],
    });
  }
  registry.entries.push({
    ...registry.entries[0], sha256: "f".repeat(64), evidence: [{ file: "not-shipped.txt", sha256: "0".repeat(64) }],
  });
  const cleared = await generate();
  assert.deepEqual(cleared.blockers, []);
  assert.equal(cleared.fonts[0].status, "verified");
  assert.deepEqual(assertReleaseLicenses(cleared), { fonts: cleared.fonts });
  assert.deepEqual(await auditReleaseLicenses(options, checks), cleared);

  const { createPackageWithOptions } = packaging("@electron/asar");
  await createPackageWithOptions(appTree, join(resources, "app.asar"), { unpack: "**/rg" });
  assert.deepEqual(await auditReleaseLicenses({ resources, platform: "darwin" }, checks), cleared);

  const reviewed = JSON.parse(await readFile(join(resources, "licenses/REVIEWED_LICENSES.json")));
  const material = reviewed.components.find(component => component.component === "offline-kit").evidence[0];
  await put(`resources/licenses/${material.bundledFile}`, "tampered");
  await assert.rejects(auditReleaseLicenses(options, checks), /Bundled license evidence differs/);
  await put("evidence/offline-kit.txt", "tampered");
  await assert.rejects(generate, /License evidence digest mismatch/);
  await put("resources/licenses/OfflineKit-LICENSE.md", "changed supplier notice");
  const changed = await generate();
  assert.equal(changed.blockers.length, 1);
  assert.match(changed.blockers[0], /^offline-kit [a-f0-9]{64}:/);
  await put("resources/licenses/OfflineKit-LICENSE.md", "fixture supplier notice");
  await put("evidence/offline-kit.txt", "Synthetic review of offline-kit");
  await put("resources/offline-kit/compose-worker", "different worker");
  assert.equal((await generate()).blockers.length, 1);
  await assert.rejects(loadLicenseReviews({ format: 1, entries: [{ component: "offline-kit", approved: true }] }),
    /Invalid release license review entry/);
});

test("native license digest ignores signing metadata while retaining its PE section bytes", () => {
  const pe = 64;
  const optional = pe + 24;
  const cert = optional + 144;
  const sections = optional + 240;
  const unsigned = Buffer.alloc(512);
  unsigned.writeUInt16LE(0x5a4d);
  unsigned.writeUInt32LE(pe, 60);
  unsigned.writeUInt32LE(0x4550, pe);
  unsigned.writeUInt16LE(1, pe + 6);
  unsigned.writeUInt16LE(240, pe + 20);
  unsigned.writeUInt16LE(0x20b, optional);
  unsigned.writeUInt32LE(16, optional + 108);
  unsigned.writeUInt32LE(32, sections + 16);
  unsigned.writeUInt32LE(448, sections + 20);
  const signed = Buffer.concat([unsigned, Buffer.alloc(16)]);
  signed.writeUInt32LE(23, optional + 64);
  signed.writeUInt32LE(512, cert);
  signed.writeUInt32LE(16, cert + 4);
  signed.writeUInt32LE(16, 512);
  signed.writeUInt16LE(2, 518);
  assert.equal(artifactDigest(signed, "binary.exe"), artifactDigest(unsigned, "binary.exe"));
  signed[453] = 1;
  assert.notEqual(artifactDigest(signed, "binary.exe"), artifactDigest(unsigned, "binary.exe"));
  signed.writeUInt32LE(448, cert);
  signed.writeUInt32LE(80, cert + 4);
  assert.throws(() => artifactDigest(signed, "binary.exe"), /Invalid native signature layout/);
});
