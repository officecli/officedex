import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";

const packaging = createRequire(new URL("./v2-packaging/package.json", import.meta.url));
export const electronVersion = "44.12.0";
const archiveDigests = {
  "darwin-arm64": "07c94a871a820a849a80d346d278ead039f3d8824ba31343defe9c72fb1c7f17",
  "darwin-x64": "c0b10a6c4b3ae8ea1c455c62d18cb6aeb86591c9219d2edb087bc17e3915d13a",
  "win32-arm64": "190d8a87703c2dad7a1940733d2c0ca599e025f52ef47a5eb36abe2d958e5c35",
  "win32-x64": "33a8872e1b50a4e82ed68f7d248bd2f42f5d0eb57b4cd345bead1953d59c3191",
};
const electronDigest = "5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d";
const chromiumDigests = {
  darwin: "b1bac1d5a44b7da252514919fdc635f3dfae490022472157169d0026b0ecb20c",
  win32: "fcfd0b89ff781ce5f10d8b133e135b64417bfb06d9649a3d10173e3b8937315b",
};
const notices = [["LICENSE", "Electron-LICENSE.txt"], ["LICENSES.chromium.html", "LICENSES.chromium.html"]];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function readNotices(dir, packaged) {
  return Promise.all(notices.map(([source, destination]) => readFile(join(dir, packaged ? destination : source))));
}

function verify(bytes, platform) {
  for (const [index, [, name]] of notices.entries()) {
    if (!bytes[index] || sha256(bytes[index]) !== [electronDigest, chromiumDigests[platform]][index]) {
      throw new Error(`${name}: expected original ${platform} Electron ${electronVersion} release notice`);
    }
  }
}

export async function verifyElectronNotices(directory, platform) {
  if (!Object.hasOwn(chromiumDigests, platform)) throw new Error("Unsupported Electron notice platform");
  verify(await readNotices(directory, true), platform);
}

export async function stageElectronNotices(directory, { platform, arch, electronDist }) {
  const target = `${platform}-${arch}`;
  if (!Object.hasOwn(archiveDigests, target)) throw new Error("Unsupported Electron notice target");
  const filename = `electron-v${electronVersion}-${target}.zip`;
  const file = electronDist && resolve(electronDist);
  const info = file && await stat(file);
  const siblingArchive = info?.isDirectory() && join(file, filename);
  let archive = info?.isFile() ? file : null;
  if (siblingArchive && await stat(siblingArchive).catch(error => {
    if (error.code !== "ENOENT") throw error;
  })) archive = siblingArchive;

  let bytes;
  if (info?.isDirectory() && !archive) {
    bytes = await readNotices(file, false).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (!bytes) {
    // The pinned Builder uses this downloader and its local Electron cache.
    archive ??= await packaging("@electron/get").downloadArtifact({
      version: electronVersion, platform, arch, artifactName: "electron",
    });
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest("hex") !== archiveDigests[target]) {
      throw new Error(`Expected official Electron archive ${filename}`);
    }
    const entries = unzipSync(await readFile(archive), {
      filter: entry => notices.some(([name]) => entry.name === name) && entry.originalSize <= 32 * 1024 * 1024,
    });
    bytes = notices.map(([source]) => entries[source]);
  }
  verify(bytes, platform);
  await mkdir(directory, { recursive: true });
  await Promise.all(notices.map(([, destination], index) => writeFile(join(directory, destination), bytes[index])));
}
