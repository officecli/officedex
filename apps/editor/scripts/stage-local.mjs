import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The resource digest is recorded in the SDK vendor manifest at bada2ae.
const digest = "83a567e3e16cc763831dc2eac66e43a05909cb3d5dcd4d3e0c1e3060ae02dc2b";
const sdkDist = process.env.OFFICEDEX_EDITOR_DIST;
if (!path.isAbsolute(sdkDist ?? "")) throw new Error("Set OFFICEDEX_EDITOR_DIST to the rc.22 editor build");
const release = JSON.parse(await readFile(path.join(sdkDist, "release.json"), "utf8"));
const expectedPackage = process.env.OFFICEDEX_EDITOR_PACKAGE;
if (!expectedPackage) throw new Error("Set OFFICEDEX_EDITOR_PACKAGE to the expected SDK package name");
if (release.page?.package !== expectedPackage || release.page.version !== "0.3.0-rc.22") {
  throw new Error("Expected a locally built rc.22 editor");
}
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-p104-resources-"));
let retain = false;
try {
  const archive = path.join(work, "resources.tgz");
  const smoke = process.argv[2] === "--smoke";
  const cached = process.argv[smoke ? 3 : 2];
  if (cached) {
    const info = await lstat(cached);
    if (!info.isFile()) throw new Error("Expected a regular resource archive");
    if (info.size > 67108864) throw new Error("Resource archive exceeds size limit");
    await copyFile(cached, archive);
  } else {
    const base = process.env.OFFICEDEX_EDITOR_RESOURCES_URL;
    if (!base) throw new Error("Pass a local archive or set OFFICEDEX_EDITOR_RESOURCES_URL");
    const url = new URL(`${digest}.tar.gz`, base.endsWith("/") ? base : `${base}/`);
    if (url.protocol !== "https:") throw new Error("Expected an HTTPS editor resource URL");
    execFileSync("curl", ["--fail", "--silent", "--show-error", "--max-time", "120",
      "--max-filesize", "67108864", "--output", archive, url.href], { stdio: "inherit" });
  }
  if (createHash("sha256").update(await readFile(archive)).digest("hex") !== digest) {
    throw new Error("Candidate resource SHA-256 mismatch");
  }
  const resources = path.join(work, "resources");
  await mkdir(resources);
  execFileSync("tar", ["-xzf", archive, "-C", resources]);
  await rm(archive);
  const catalog = JSON.parse(await readFile(path.join(resources, "catalog.json"), "utf8"));
  if (catalog.format !== 1 || !["document", "presentation", "sheet"].every(s => catalog.suites?.[s])) {
    throw new Error("Missing required editor suite in resource catalog");
  }
  for (const [name, checksum] of Object.entries(catalog.files)) {
    if (path.isAbsolute(name) || name.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
      throw new Error("Invalid catalog path");
    }
    const hash = createHash("sha256").update(await readFile(path.join(resources, name))).digest("base64");
    if (`sha256-${hash}` !== checksum) throw new Error(`Invalid resource: ${name}`);
  }
  await mkdir(path.join(work, "bundle"));
  const bridge = path.join(work, "bundle/offline-editor.js");
  await copyFile(path.join(sdkDist, "bundle/offline-editor.js"), bridge);
  const identity = { page: release.page.version,
    bundleSha256: createHash("sha256").update(await readFile(bridge)).digest("hex"),
    resources: "0.3.0-rc.26", resourceArchiveSha256: digest };
  await writeFile(path.join(work, "officedex-editor.json"), JSON.stringify(identity, null, 2) + "\n");
  if (smoke) {
    execFileSync(process.execPath, [fileURLToPath(new URL("../smoke/run.mjs", import.meta.url)), "--probe-compact"], {
      env: { ...process.env, OFFICEDEX_EDITOR_DIST: work }, stdio: "inherit",
    });
  } else {
    console.log(work);
    retain = true;
  }
} finally {
  if (!retain) await rm(work, { recursive: true, force: true });
}
