const { execFile } = require("node:child_process");
const { readdir, realpath } = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { dmgReleaseHooks } = require("./dmg-release.cjs");

const run = promisify(execFile);
const repo = path.join(__dirname, "../..");
const teamId = "Z35T9799TW";
const releaseIdentity = `ChuXin Tec Co., Ltd. (${teamId})`;
const maxResourcePath = 150;
const macHelpers = [
  "Contents/Resources/offline-kit/offline-kit-runtime",
  "Contents/Resources/offline-kit/compose-worker",
  "Contents/Resources/officecli/officecli",
  "Contents/Resources/presentation/tools/bin/mop-convert",
];
const documents = [
  ["docx", "Word Document", "org.openxmlformats.wordprocessingml.document"],
  ["xlsx", "Excel Workbook", "org.openxmlformats.spreadsheetml.sheet"],
  ["pptx", "PowerPoint Presentation", "org.openxmlformats.presentationml.presentation"],
];

async function outputPath(location) {
  try {
    return await realpath(location);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path.join(await outputPath(path.dirname(location)), path.basename(location));
  }
}

module.exports = async function desktopBuilderConfig({ env = process.env } = {}) {
  const directory = name => {
    const value = env[name];
    if (!value || !path.isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
    return path.normalize(value);
  };
  const [app, resources, output] = await Promise.all([
    realpath(directory("OFFICEDEX_V2_APP_DIR")),
    realpath(directory("OFFICEDEX_V2_RESOURCES_DIR")),
    outputPath(directory("OFFICEDEX_V2_OUTPUT_DIR")),
  ]);
  const { electronVersion } = await import("../../scripts/electron-licenses.mjs");
  const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..");
  };
  for (const [first, second] of [[app, resources], [app, output], [resources, output]]) {
    if (within(first, second) || within(second, first)) {
      throw new Error("The staged app, staged resources, and output directories must be separate");
    }
  }
  for (const entry of await readdir(resources, { recursive: true, withFileTypes: true })) {
    const relative = path.relative(resources, path.join(entry.parentPath, entry.name));
    if (!entry.isDirectory() && relative.length > maxResourcePath) {
      throw new Error(`Resource path exceeds ${maxResourcePath} characters: ${relative}`);
    }
  }

  return {
    appId: "com.wails.OfficeDex",
    productName: "OfficeDex",
    electronVersion,
    directories: { app, output, buildResources: path.join(repo, "build") },
    extraMetadata: { main: "apps/desktop/main.mjs" },
    npmRebuild: false,
    asar: true,
    asarUnpack: [
      "vendor/ripgrep/{rg,rg.exe}",
      "packages/harness-tools/src/authorized-fs.mjs",
      "packages/harness-tools/src/officecli-asset-reader.mjs",
    ],
    extraResources: [{ from: resources, to: ".", filter: ["**/*", "!**/._*", "!**/.DS_Store"] }],
    protocols: [{ name: "OfficeDex", schemes: ["officedex"] }],
    artifactName: "${productName}-${version}-${os}-${arch}.${ext}",
    // Publication is a separate step. The generic provider lets Builder emit
    // electron-updater metadata during a local build with --publish never.
    publish: {
      provider: "generic",
      url: env.OFFICEDEX_V2_UPDATE_URL || "https://raw.githubusercontent.com/officecli/officedex-dist/main",
      channel: "latest",
    },
    detectUpdateChannel: false,
    mac: {
      target: ["dmg", "zip"],
      icon: path.join(repo, "build/icon.icns"),
      extraResources: [{ from: path.join(repo, "build/darwin/Assets.car"), to: "Assets.car" }],
      hardenedRuntime: true,
      forceCodeSigning: true,
      identity: releaseIdentity,
      strictVerify: true,
      binaries: macHelpers,
      extendInfo: {
        CFBundleIconName: "Icon",
        CFBundleDocumentTypes: documents.map(([extension, name, contentType]) => ({
          CFBundleTypeExtensions: [extension],
          CFBundleTypeName: name,
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: [contentType],
        })),
      },
    },
    dmg: { sign: true, writeUpdateInfo: false },
    ...dmgReleaseHooks({ teamId }),
    win: {
      target: ["nsis"],
      executableName: "officedex",
      icon: path.join(repo, "build/windows/icon.ico"),
      forceCodeSigning: true,
      fileAssociations: documents.map(([ext, description]) => ({
        ext, name: `OfficeDex.${ext}`, description, role: "Editor",
      })),
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      selectPerMachineByDefault: true,
      allowToChangeInstallationDirectory: true,
      deleteAppDataOnUninstall: false,
      guid: "OfficeDexOfficeDex",
      menuCategory: "OfficeDex",
      include: path.join(__dirname, "installer.nsh"),
    },
    async afterPack({ appOutDir, electronPlatformName, targets }) {
      const { auditReleaseLicenses, assertReleaseLicenses, licenseLayout } = await import("../../scripts/release-licenses.mjs");
      const bundle = electronPlatformName === "darwin" ? path.join(appOutDir, "OfficeDex.app") : appOutDir;
      const result = await auditReleaseLicenses(licenseLayout(bundle));
      // A directory build carries the review report. Distributable targets
      // require all matching components to have evidence.
      if (targets.some(target => target.name !== "dir")) assertReleaseLicenses(result);
    },
    async afterSign({ appOutDir, electronPlatformName }) {
      if (electronPlatformName !== "darwin") return;
      const bundle = path.join(appOutDir, "OfficeDex.app");
      await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
      for (const target of [bundle, ...macHelpers.map(file => path.join(bundle, file))]) {
        const { stderr } = await run("/usr/bin/codesign", ["--display", "--verbose=4", target]);
        if (!stderr.split(/\r?\n/).includes(`TeamIdentifier=${teamId}`)) {
          throw new Error(`Expected OfficeDex release TeamIdentifier ${teamId} on ${target}`);
        }
      }
    },
  };
};
