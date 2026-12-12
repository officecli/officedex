import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repository = process.env.OFFICEDEX_SDK_REPOSITORY;
if (!/^[\w-]+\/[\w.-]+$/.test(repository ?? "")) throw Error("Set OFFICEDEX_SDK_REPOSITORY");
if (!process.env.RUNNER_TEMP) throw Error("Run only in a disposable CI checkout with RUNNER_TEMP");

// Read only the three tarballs. Never check out or execute the mirror's code.
function api(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", `repos/${repository}/${path}`], {
      maxBuffer: 24 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], timeout: 90_000,
    }));
  } catch {
    throw Error("Cannot read the private SDK mirror");
  }
}

const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const files = api("contents/vendor/npm");
const directory = await mkdtemp(join(process.env.RUNNER_TEMP, "ci-sdk-"));
for (const name of ["editor-sdk-core", "sdk-sheet", "simple-i18n"]) {
  const entry = lock.packages[`node_modules/@shimo/${name}`];
  if (!/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(entry.version)) throw Error(`Invalid SDK version: ${name}`);
  const filename = `shimo-${name}-${entry.version}.tgz`;
  const file = files.find(item => item.name === filename && item.type === "file");
  if (!file || !/^[a-f0-9]{40}$/.test(file.sha)) throw Error(`Missing SDK archive: ${name}`);
  const blob = api(`git/blobs/${file.sha}`);
  const bytes = Buffer.from(blob.content, "base64");
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== entry.integrity) {
    throw Error(`SDK integrity mismatch: ${name}`);
  }
  const archive = join(directory, filename);
  await writeFile(archive, bytes, { flag: "wx", mode: 0o600 });
  entry.resolved = pathToFileURL(archive).href;
}
// Only the disposable CI checkout is rewritten, after every digest matches.
await writeFile("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);
