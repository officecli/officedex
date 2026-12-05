const { execFile } = require("node:child_process");
const { rm } = require("node:fs/promises");
const { createRequire } = require("node:module");
const path = require("node:path");
const { promisify } = require("node:util");

function builderTools() {
  const packaging = createRequire(path.resolve(__dirname, "../../scripts/v2-packaging/package.json"));
  const electronBuilder = createRequire(packaging.resolve("electron-builder/package.json"));
  const builder = createRequire(electronBuilder.resolve("app-builder-lib/package.json"));
  const { MacTargetHelper } = builder("./out/mac/MacTargetHelper");
  return {
    getNotarizeOptions: file => MacTargetHelper.getNotarizeOptions(file),
    notarize: builder("@electron/notarize").notarize,
    createBlockmap: builder("./out/targets/differentialUpdateInfoBuilder").createBlockmap,
  };
}

function dmgReleaseHooks({ teamId, run = promisify(execFile), tools = builderTools }) {
  function notarizeOptions(file, getNotarizeOptions) {
    const options = getNotarizeOptions(file);
    if (!options) {
      throw new Error("A macOS DMG release requires Apple notarization credentials (APPLE_KEYCHAIN_PROFILE, APPLE_API_KEY, or APPLE_ID)");
    }
    return options;
  }

  return {
    beforePack({ electronPlatformName, targets }) {
      if (electronPlatformName === "darwin" && targets.some(target => target.name === "dmg")) {
        notarizeOptions("OfficeDex.dmg", tools().getNotarizeOptions);
      }
    },
    async artifactBuildCompleted(event) {
      const { file, target, packager, safeArtifactName } = event;
      if (target?.name !== "dmg" || path.extname(file ?? "") !== ".dmg") return;
      try {
        // Builder 26.18 calls this hook after dmg.sign and before artifactCreated.
        // Delay the blockmap and its cached digest until stapling is complete.
        if (event.isWriteUpdateInfo || event.updateInfo) {
          throw new Error("DMG update metadata must be disabled until notarization completes");
        }
        const { getNotarizeOptions, notarize, createBlockmap } = tools();
        const options = notarizeOptions(file, getNotarizeOptions);
        const { stderr } = await run("/usr/bin/codesign", ["--display", "--verbose=4", file]);
        const identity = stderr.split(/\r?\n/);
        if (!identity.includes(`TeamIdentifier=${teamId}`) ||
            !identity.some(line => line.startsWith("Authority=Developer ID Application: "))) {
          throw new Error(`Expected an OfficeDex Developer ID signature (team ${teamId}) on ${file}`);
        }
        await run("/usr/bin/codesign", ["--verify", "--strict", file]);
        await notarize(options); // @electron/notarize submits the DMG and staples its own ticket.
        await run("/usr/bin/codesign", ["--verify", "--strict", file]);
        await run("/usr/bin/xcrun", ["stapler", "validate", file]);
        await run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose", file]);
        event.updateInfo = await createBlockmap(file, target, packager, safeArtifactName);
        event.isWriteUpdateInfo = true;
      } catch (error) {
        // Leave no release-named image or sidecar after a failed finalization.
        await Promise.allSettled([rm(file, { force: true }), rm(`${file}.blockmap`, { force: true })]);
        throw error;
      }
    },
  };
}

module.exports = { dmgReleaseHooks };
