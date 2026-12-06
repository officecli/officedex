import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./release-font-inventory.mjs";

const hex = /^[a-f0-9]{64}$/;
const materialFile = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\.(?:md|txt)$/;
const identifier = /^[A-Za-z0-9@][A-Za-z0-9._/@:-]{0,159}$/;
const nonempty = value => typeof value === "string" && Boolean(value.trim());
const exactFields = (entry, fields) => entry && typeof entry === "object" &&
  Object.keys(entry).length === fields.length && fields.every(field => Object.hasOwn(entry, field));
const directory = new URL("../third_party/license-evidence/", import.meta.url);
const record = new URL("../third_party/release-license-reviews.json", import.meta.url);

export async function loadLicenseReviews(data, evidenceDirectory = directory) {
  if (data === undefined) data = JSON.parse(await readFile(record, "utf8"));
  if (!exactFields(data, ["format", "entries"]) || data.format !== 1 || !Array.isArray(data.entries)) {
    throw new Error("Invalid release license review registry");
  }
  const reviews = new Map();
  for (const entry of data.entries) {
    if (!exactFields(entry, ["component", "sha256", "review", "reviewer", "basis", "evidence"]) ||
        typeof entry.component !== "string" || !identifier.test(entry.component) ||
        typeof entry.sha256 !== "string" || !hex.test(entry.sha256) ||
        !nonempty(entry.review) || !nonempty(entry.reviewer) || !nonempty(entry.basis) ||
        !Array.isArray(entry.evidence) || !entry.evidence.length) throw new Error("Invalid release license review entry");
    const key = `${entry.component} ${entry.sha256}`;
    if (reviews.has(key)) throw new Error(`Duplicate release license review: ${entry.component}`);
    const files = new Set();
    for (const evidence of entry.evidence) {
      if (!exactFields(evidence, ["file", "sha256"]) || typeof evidence.file !== "string" ||
          !materialFile.test(evidence.file) || typeof evidence.sha256 !== "string" ||
          !hex.test(evidence.sha256) || files.has(evidence.file)) {
        throw new Error(`Invalid evidence record: ${entry.component}`);
      }
      files.add(evidence.file);
    }
    reviews.set(key, { ...entry, evidenceDirectory });
  }
  return reviews;
}

export async function readLicenseMaterial({ evidenceDirectory }, { file, sha256: digest }) {
  const path = evidenceDirectory instanceof URL ? new URL(file, evidenceDirectory) : join(evidenceDirectory, file);
  const info = await lstat(path);
  if (!info.isFile() || !info.size || info.size > 4 * 1024 * 1024) {
    throw new Error(`Missing or invalid license evidence: ${file}`);
  }
  const bytes = await readFile(path);
  if (sha256(bytes) !== digest || !bytes.toString("utf8").trim()) {
    throw new Error(`License evidence digest mismatch: ${file}`);
  }
  return bytes;
}
