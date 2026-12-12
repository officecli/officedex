import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const releaseLicenseFiles = {
  "OfficeDex-GPL-3.0.txt": "LICENSE",
  "OfficeDex-NOTICE.txt": "NOTICE",
  "THIRD_PARTY_NOTICES.md": "THIRD_PARTY_NOTICES.md",
  "OfficeCLI-MIT.txt": "third_party/officecli/LICENSE",
  "STIXTwoMath-Regular.OFL.txt": "third_party/fonts/STIXTwoMath-Regular.OFL.txt",
  "Adobe-Source.OFL.txt": "third_party/fonts/Adobe-Source.OFL.txt",
  "Go-Regular.BSD.txt": "third_party/fonts/Go-Regular.BSD.txt",
};

export async function bundleLicenses({ rootDir, target }) {
  if (!rootDir || !target) throw new Error("rootDir and target are required");
  const destination = target.endsWith(".app")
    ? path.join(target, "Contents", "Resources", "licenses")
    : path.join(target, "licenses");

  await rm(destination, { force: true, recursive: true });
  await mkdir(destination, { recursive: true });

  for (const [name, source] of Object.entries(releaseLicenseFiles)) {
    await cp(path.join(rootDir, source), path.join(destination, name));
  }

  return destination;
}

function parseTarget(argv) {
  const index = argv.indexOf("--target");
  if (index === -1 || !argv[index + 1]) throw new Error("Usage: bundle-licenses.mjs --target <path>");
  return argv[index + 1];
}

const scriptPath = fileURLToPath(import.meta.url);
const isMain = process.argv[1] && path.resolve(process.argv[1]) === scriptPath;
if (isMain) {
  const rootDir = path.resolve(path.dirname(scriptPath), "..");
  bundleLicenses({ rootDir, target: path.resolve(parseTarget(process.argv.slice(2))) })
    .then((destination) => console.log(`Bundled release licenses into ${destination}`))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
