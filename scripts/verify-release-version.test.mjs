import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyReleaseVersion } from "./verify-release-version.mjs";

async function createFixture(t, { packageVersion = "2.0.0", appVersion = "2.0.0" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "officedex-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packagePath = path.join(root, "package.json");
  const appPath = path.join(root, "OfficeDex.app");
  await mkdir(path.join(appPath, "Contents"), { recursive: true });
  await writeFile(packagePath, `${JSON.stringify({ version: packageVersion })}\n`);
  await writeFile(path.join(appPath, "Contents", "Info.plist"), `<?xml version="1.0"?>
<plist><dict>
<key>CFBundleVersion</key><string>${appVersion}</string>
<key>CFBundleShortVersionString</key><string>${appVersion}</string>
</dict></plist>
`);
  return { packagePath, appPath };
}

test("accepts matching staged package, tag, and macOS bundle versions", async t => {
  const fixture = await createFixture(t);
  const result = await verifyReleaseVersion({
    expected: "2.0.0",
    packagePath: fixture.packagePath,
    appPath: fixture.appPath,
    tag: "v2.0.0",
  });
  assert.equal(result.expected, "2.0.0");
});

test("names every mismatched version carrier", async t => {
  const fixture = await createFixture(t, { packageVersion: "0.5.43", appVersion: "0.5.43" });
  await assert.rejects(
    verifyReleaseVersion({
      expected: "2.0.0",
      packagePath: fixture.packagePath,
      appPath: fixture.appPath,
      tag: "v0.5.43",
    }),
    (error) => {
      assert.match(error.message, /package\.json.*0\.5\.43/i);
      assert.match(error.message, /CFBundleShortVersionString.*0\.5\.43/i);
      assert.match(error.message, /CFBundleVersion.*0\.5\.43/i);
      assert.match(error.message, /tag.*v0\.5\.43/i);
      return true;
    },
  );
});
