import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { dmgReleaseHooks } from "../apps/desktop/dmg-release.cjs";
import desktopConfig from "../apps/desktop/electron-builder.config.cjs";

const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
const electronBuilder = createRequire(packaging.resolve("electron-builder/package.json"));
const builder = createRequire(electronBuilder.resolve("app-builder-lib/package.json"));
const { Packager } = builder("./out/packager");
const { Platform } = builder("./out/core");
const { AppInfo } = builder("./out/appInfo");
const { PublishManager } = builder("./out/publish/PublishManager");
const { createBlockmap } = builder("./out/targets/differentialUpdateInfoBuilder");
const { load } = builder("js-yaml");
const teamId = "Z35T9799TW";
const signature = `Authority=Developer ID Application: OfficeDex (${teamId})\nTeamIdentifier=${teamId}\n`;

test("macOS release checks credentials before packing, with no preflight for --dir or Windows", () => {
  const calls = [];
  const hooks = dmgReleaseHooks({ teamId, tools: () => {
    calls.push("credentials");
    return { getNotarizeOptions: () => undefined };
  } });
  hooks.beforePack({ electronPlatformName: "darwin", targets: [{ name: "dir" }] });
  hooks.beforePack({ electronPlatformName: "win32", targets: [{ name: "nsis" }] });
  assert.deepEqual(calls, []);
  assert.throws(
    () => hooks.beforePack({ electronPlatformName: "darwin", targets: [{ name: "dmg" }, { name: "zip" }] }),
    /requires Apple notarization credentials/,
  );
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "officedex-dmg-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "OfficeDex-2.0.0-mac-arm64.dmg");
  const before = Buffer.from("signed image before attaching the Apple ticket");
  await writeFile(file, before);
  const target = { name: "dmg", outDir: root };
  return { root, file, before, target };
}

test("Builder publishes the final DMG size, digest and blockmap after stapling and assessment", async t => {
  const { root, file, before, target } = await fixture(t);
  const phases = [];
  const hooks = dmgReleaseHooks({
    teamId,
    async run(command, args) {
      const tool = path.basename(command);
      phases.push(`${tool} ${args[0]}`);
      assert.equal(args.at(-1), file);
      if (tool === "spctl") {
        assert.deepEqual(args.slice(0, -1), [
          "--assess", "--type", "open", "--context", "context:primary-signature", "--verbose",
        ]);
      }
      return { stderr: args[0] === "--display" ? signature : "" };
    },
    tools: () => ({
      getNotarizeOptions: appPath => ({ appPath, keychainProfile: "fixture" }),
      async notarize(options) {
        assert.deepEqual(options, { appPath: file, keychainProfile: "fixture" });
        phases.push("notarize and staple");
        await appendFile(file, "\nfixture ticket");
      },
      async createBlockmap(...args) {
        phases.push("blockmap");
        return createBlockmap(...args);
      },
    }),
  });
  const app = path.join(root, "app");
  const resources = path.join(root, "resources");
  await mkdir(app);
  await mkdir(resources);
  await writeFile(path.join(app, "package.json"), JSON.stringify({
    name: "officedex", version: "2.0.0", description: "Fixture", author: "OfficeDex",
  }));
  const config = await desktopConfig({ env: {
    OFFICEDEX_V2_APP_DIR: app, OFFICEDEX_V2_RESOURCES_DIR: resources,
    OFFICEDEX_V2_OUTPUT_DIR: path.join(root, "output"),
    OFFICEDEX_V2_UPDATE_URL: "https://updates.example.test/",
  } });
  const info = new Packager({ projectDir: app, config: { ...config, ...hooks } });
  await info.validateConfig();
  info._appInfo = new AppInfo(info, null);
  await info.addPackagerEventHandlers();
  const publish = new PublishManager(info, { publish: "never" });
  const packager = {
    info, platform: Platform.MAC, platformSpecificBuildOptions: {},
    appInfo: { version: "2.0.0" },
    config,
    expandMacro: value => value,
    async getResource() { return null; },
  };
  const zip = path.join(root, "OfficeDex-2.0.0-mac-arm64.zip");
  await writeFile(zip, "fixture ZIP");
  await info.emitArtifactBuildCompleted({
    file: zip, target: { name: "zip", outDir: root }, packager, isWriteUpdateInfo: true,
  });
  await info.emitArtifactBuildCompleted({ file, target, packager, isWriteUpdateInfo: false });
  await publish.awaitTasks();
  assert.deepEqual(phases, [
    "codesign --display", "codesign --verify", "notarize and staple",
    "codesign --verify", "xcrun stapler", "spctl --assess", "blockmap",
  ]);
  const final = await readFile(file);
  const feed = load(await readFile(path.join(root, "latest-mac.yml"), "utf8"));
  assert.equal(feed.path, path.basename(zip));
  assert.deepEqual(feed.files[1], {
    url: path.basename(file), size: final.length, sha512: createHash("sha512").update(final).digest("base64"),
  });
  assert.notEqual(feed.files[1].size, before.length);
  const blockmap = JSON.parse(gunzipSync(await readFile(`${file}.blockmap`)));
  assert.equal(blockmap.files[0].sizes.reduce((sum, size) => sum + size, 0), final.length);
});

test("a failed release gate removes the image and sidecar without enabling update metadata", async t => {
  for (const failure of ["signing", "notarization", "assessment", "blockmap"]) {
    await t.test(failure, async t => {
      const { file, target } = await fixture(t);
      await writeFile(`${file}.blockmap`, "stale sidecar");
      const event = { file, target, isWriteUpdateInfo: false };
      const hooks = dmgReleaseHooks({
        teamId,
        async run(command) {
          if (command.endsWith("/spctl") && failure === "assessment") throw new Error("Gatekeeper rejected image");
          return { stderr: failure === "signing" ? signature.replaceAll(teamId, "WRONGTEAM") : signature };
        },
        tools: () => ({
          getNotarizeOptions: () => ({ keychainProfile: "fixture" }),
          async notarize() {
            if (failure === "notarization") throw new Error("Apple rejected image");
          },
          async createBlockmap() {
            assert.equal(failure, "blockmap");
            throw new Error("Cannot write blockmap");
          },
        }),
      });
      await assert.rejects(hooks.artifactBuildCompleted(event), /Developer ID|rejected image|Cannot write blockmap/);
      assert.equal(event.isWriteUpdateInfo, false);
      assert.equal(event.updateInfo, undefined);
      await assert.rejects(readFile(file), { code: "ENOENT" });
      await assert.rejects(readFile(`${file}.blockmap`), { code: "ENOENT" });
    });
  }
});
