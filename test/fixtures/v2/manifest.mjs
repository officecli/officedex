import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { publicKeyBase64Of, signManifest } from "../../../scripts/manifest-signing.mjs";

/** Write a 1.x updater fixture into a caller-owned directory using a fresh test key. */
export async function generateManifest(root, { mandatory = false, minSupportedVersion = "1.0.20" } = {}) {
  const version = "2.0.0";
  // Schema-only assets with reserved URLs. This fixture does not supply installers.
  const assets = Object.fromEntries(
    [["darwin-arm64", "zip"], ["darwin-amd64", "zip"], ["windows-amd64", "exe"]].map(([platform, extension]) => [
      platform,
      {
        url: `https://updates.example.invalid/releases/download/v${version}/OfficeDex-v${version}-${platform}.${extension}`,
        sha256: "a".repeat(64),
        size: 1,
      },
    ]),
  );
  const bytes = Buffer.from(`${JSON.stringify({
    version,
    notes: "Synthetic OfficeDex upgrade fixture",
    minSupportedVersion,
    mandatory,
    publishedAt: "2026-01-01T00:00:00.000Z",
    assets,
  }, null, 2)}\n`, "utf8");

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyBase64 = publicKeyBase64Of(publicKey);
  const signature = signManifest(bytes, privateKey);
  const manifestPath = resolve(root, "manifest.json");
  const signaturePath = `${manifestPath}.sig`;
  const publicKeyPath = resolve(root, "public-key.txt");

  await mkdir(root, { recursive: true });
  await writeFile(manifestPath, bytes);
  await writeFile(signaturePath, signature);
  await writeFile(publicKeyPath, `${publicKeyBase64}\n`);
  return { manifestPath, signaturePath, publicKeyPath, publicKeyBase64 };
}
