import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import config from "../electron-builder.config.cjs";

async function staging(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-builder-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "app");
  const resources = path.join(root, "resources");
  const output = path.join(root, "output");
  await Promise.all([mkdir(app), mkdir(resources)]);
  const env = {
    OFFICEDEX_V2_APP_DIR: app,
    OFFICEDEX_V2_RESOURCES_DIR: resources,
    OFFICEDEX_V2_OUTPUT_DIR: output,
    OFFICEDEX_V2_UPDATE_URL: "https://updates.example.test/desktop",
  };
  return { app, resources, output, env };
}

test("desktop release config uses staged paths and preserves macOS bundle identity", async t => {
  const { app, resources, output, env } = await staging(t);
  const settings = await config({ env });
  assert.equal(settings.appId, "com.wails.OfficeDex");
  assert.equal(settings.productName, "OfficeDex");
  assert.equal(settings.directories.app, app);
  assert.equal(settings.directories.output, output);
  assert.equal(settings.extraMetadata.main, "apps/desktop/main.mjs");
  assert.equal(settings.npmRebuild, false);
  assert.equal(settings.asar, true);
  assert.deepEqual(settings.asarUnpack, [
    "vendor/ripgrep/{rg,rg.exe}",
    "packages/harness-tools/src/authorized-fs.mjs",
    "packages/harness-tools/src/officecli-asset-reader.mjs",
  ]);
  assert.deepEqual(settings.extraResources, [
    { from: resources, to: ".", filter: ["**/*", "!**/._*", "!**/.DS_Store"] },
  ]);
  assert.deepEqual(settings.protocols, [{ name: "OfficeDex", schemes: ["officedex"] }]);
  assert.deepEqual(settings.mac.target, ["dmg", "zip"]);
  assert.equal(settings.mac.extendInfo.CFBundleIconName, "Icon");
  assert.deepEqual(settings.mac.extraResources, [
    { from: path.resolve(import.meta.dirname, "../../../build/darwin/Assets.car"), to: "Assets.car" },
  ]);
  await readFile(settings.mac.extraResources[0].from);
  assert.deepEqual(settings.dmg, { sign: true, writeUpdateInfo: false });
  assert.equal(typeof settings.artifactBuildCompleted, "function");
  assert.equal(settings.mac.hardenedRuntime, true);
  assert.equal(settings.mac.forceCodeSigning, true);
  assert.equal(settings.mac.identity, "ChuXin Tec Co., Ltd. (Z35T9799TW)");
  assert.equal(typeof settings.afterSign, "function");
  assert.ok(settings.mac.binaries.includes("Contents/Resources/offline-kit/offline-kit-runtime"));
  assert.ok(settings.mac.binaries.includes("Contents/Resources/offline-kit/compose-worker"));
  assert.ok(settings.mac.binaries.includes("Contents/Resources/officecli/officecli"));
  assert.deepEqual(settings.mac.extendInfo.CFBundleDocumentTypes.map(type => [
    type.CFBundleTypeExtensions[0], type.CFBundleTypeRole, type.LSHandlerRank,
  ]), [
    ["docx", "Editor", "Alternate"],
    ["xlsx", "Editor", "Alternate"],
    ["pptx", "Editor", "Alternate"],
  ]);
  assert.deepEqual(settings.publish, {
    provider: "generic", url: "https://updates.example.test/desktop", channel: "latest",
  });
  assert.equal(settings.detectUpdateChannel, false);
});

test("desktop release config preserves Windows installer and activation identity", async t => {
  const { env } = await staging(t);
  const { win, nsis } = await config({ env });
  assert.equal(win.executableName, "officedex");
  assert.deepEqual(win.target, ["nsis"]);
  assert.deepEqual(win.fileAssociations.map(association => association.ext), ["docx", "xlsx", "pptx"]);
  assert.equal(nsis.guid, "OfficeDexOfficeDex");
  assert.equal(nsis.menuCategory, "OfficeDex");
  assert.equal(nsis.oneClick, false);
  assert.equal(nsis.perMachine, false);
  assert.equal(nsis.selectPerMachineByDefault, true);
  assert.equal(nsis.allowToChangeInstallationDirectory, true);
  assert.equal(nsis.deleteAppDataOnUninstall, false);
  const include = await readFile(nsis.include, "utf8");
  assert.match(include, /^!define \/redef APP_FILENAME "OfficeDex"$/m);
  assert.match(include, /GetDParameter \$R3/);
  assert.match(include, /GetFullPathName \/SHORT \$R5 "[^"]+\\uninstall\.exe"/);
  assert.ok(include.includes(String.raw`GetFullPathName /SHORT $R9 "$R3\."`));
  assert.match(include, /matchOfficeDexInstall HKLM \$R9 \$R7/);
  assert.match(include, /matchOfficeDexInstall HKCU \$R9 \$R8/);
  assert.match(include, /\$R7 == "1"[\s\S]*?\$R8 == "0"[\s\S]*?setInstallModePerAllUsers/);
  assert.match(include, /\$R7 == "0"[\s\S]*?\$R8 == "1"[\s\S]*?setInstallModePerUser/);
  assert.match(include, /StrCpy \$hasPerMachineInstallation "1"/);
  assert.ok(include.includes('"$appExe" "%1"'));
});

test("desktop release config rejects an ambiguous layout and resources beyond 150 characters", async t => {
  const { app, resources, output, env } = await staging(t);
  const alias = path.join(path.dirname(app), "resource-alias");
  await symlink(resources, alias, "junction");
  env.OFFICEDEX_V2_RESOURCES_DIR = alias;
  assert.equal((await config({ env })).extraResources[0].from, resources);
  env.OFFICEDEX_V2_OUTPUT_DIR = path.join(alias, "output");
  await assert.rejects(config({ env }), /directories must be separate/);
  env.OFFICEDEX_V2_OUTPUT_DIR = "relative";
  await assert.rejects(config({ env }), /OFFICEDEX_V2_OUTPUT_DIR must be an absolute path/);
  env.OFFICEDEX_V2_OUTPUT_DIR = output;

  const subdirectory = path.join(resources, "offline-editor");
  await mkdir(subdirectory);
  await writeFile(path.join(subdirectory, "a".repeat(135)), "");
  await config({ env });
  await writeFile(path.join(subdirectory, "b".repeat(136)), "");
  await assert.rejects(config({ env }), /Resource path exceeds 150 characters/);
});

test("pack-v2-app stageModules + assetFiles keep all browser-served editor modules free of Node banners and node: imports", async t => {
  const { copyFile } = await import("node:fs/promises");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const { assetFiles, stageModules } = await import("../../../scripts/pack-v2-app.mjs");
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const staged = await mkdtemp(path.join(tmpdir(), "officedex-stage-browser-check-"));
  t.after(() => rm(staged, { recursive: true, force: true }));

  // Copy all static assetFiles first (matching stageApp order), then run real esbuild stageModules
  // from apps/host/main.mjs (which imports stream-protocol.ts -> preview-image-validator.mjs!).
  // stageModules MUST NOT overwrite preview-image-validator.mjs with a Node createRequire banner!
  for (const rel of assetFiles) {
    const dst = path.join(staged, rel);
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(path.join(repoRoot, rel), dst);
  }
  await stageModules(staged, { roots: [path.join(repoRoot, "apps/host/main.mjs")] });

  const browserModules = [
    "apps/editor/mount.mjs",
    "apps/editor/svg-slide-host.mjs",
    "apps/editor/sheet-workbook-executor.mjs",
    "apps/editor/print-pages.mjs",
    "apps/editor/frame-clock.mjs",
    "scripts/embedded-frame-clock.mjs",
    "packages/contracts/src/preview-image-validator.mjs",
  ];
  for (const rel of browserModules) {
    const content = await readFile(path.join(staged, rel), "utf8");
    assert.doesNotMatch(
      content,
      /from\s*["']node:|__officedexCreateRequire/,
      `staged browser module ${rel} must not contain Node built-in imports or createRequire banners`,
    );
  }
  const sourceValidator = await readFile(
    path.join(repoRoot, "packages/contracts/src/preview-image-validator.mjs"),
    "utf8",
  );
  const stagedValidator = await readFile(
    path.join(staged, "packages/contracts/src/preview-image-validator.mjs"),
    "utf8",
  );
  assert.equal(stagedValidator, sourceValidator, "preview-image-validator.mjs must remain byte-identical without Node banner");

  // Confirm BOTH staged Node stream-protocol.mjs AND staged browser svg-slide-host.mjs link cleanly
  // against the staged pure ESM preview-image-validator.mjs!
  const stagedHost = await import(pathToFileURL(path.join(staged, "apps/editor/svg-slide-host.mjs")).href);
  const stagedProtocol = await import(pathToFileURL(path.join(staged, "packages/contracts/src/stream-protocol.mjs")).href);
  assert.equal(typeof stagedHost.drawLivePresentationSlide, "function");
  assert.equal(typeof stagedHost.installPresentationSvgSlideHost, "function");
  assert.equal(typeof stagedProtocol.validateSlidePreviewImages, "function");
});
