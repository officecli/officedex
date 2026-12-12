import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const marker = ["shimo", "office", "desktop"].join("-");
const issues = [];
const list = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).split("\0").filter(Boolean);
for (const file of new Set(list)) {
  const local = resolve(root, file);
  const st = lstatSync(local, { throwIfNoEntry: false });
  if (!st) continue;
  if (/^(?:officecli|offline-kit-runtime)(?:[-_](?:v?\d|darwin|macos|win|linux|aarch64|arm64|x86_64|amd64|x64)[\w.-]*)?(?:\.exe|\.zip|\.tgz|\.tar\.gz)?$/i.test(basename(file)) ||
      /(?:^|\/)officesdk-core-runtime-[^/]*\.(?:zip|tgz|tar\.gz)$/i.test(file)) {
    issues.push(`${file}: external executable or archive`);
  }
  if (!st.isFile()) continue;
  const bytes = readFileSync(local);
  let text = "";
  if (!bytes.includes(0)) text = bytes.toString("utf8");
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) text = bytes.toString("utf16le");
  else if (bytes[0] === 0xfe && bytes[1] === 0xff && bytes.length % 2 === 0) text = bytes.swap16().toString("utf16le");
  if (text.toLowerCase().includes(marker)) {
    issues.push(`${file}: restricted source identifier`);
  }
}
const notice = readFileSync(resolve(root, "THIRD_PARTY_NOTICES.md"), "utf8");
for (const required of ["Copyright (c) 2026 DeepSeek", "Permission is hereby granted",
  "SOFTWARE IS PROVIDED", "offline-kit-runtime", "OfficeCLI", "closed-source"]) {
  if (!notice.includes(required)) issues.push(`Missing third party notice: ${required}`);
}
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else console.log(`Verified third-party boundaries across ${list.length} working-tree paths.`);
