import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { checkSdkPayload } from "./sdk-distribution.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = async file => JSON.parse(await readFile(join(root, file), "utf8"));
const [app, shell, lock] = await Promise.all(["package.json", "apps/shell/package.json", "package-lock.json"].map(json));

for (const name of ["editor-sdk-core", "sdk-sheet", "simple-i18n"]) {
  test(`vendored ${name} is locked, self-contained and free of source maps`, async () => {
    const pkg = `@shimo/${name}`;
    const archive = `vendor/${name}.tgz`;
    const entry = lock.packages[`node_modules/${pkg}`];
    assert.equal(app.dependencies[pkg], `file:${archive}`);
    assert.equal(shell.dependencies[pkg], `file:../../${archive}`);
    assert.equal(entry.resolved, `file:${archive}`);
    const bytes = await readFile(join(root, archive));
    assert.equal(entry.integrity, `sha512-${createHash("sha512").update(bytes).digest("base64")}`);

    const tar = (...args) => execFileSync("tar", args, { cwd: root, encoding: "utf8" });
    const files = tar("-tzf", archive).trim().split(/\r?\n/);
    for (const file of files) {
      assert.match(file, /^package\/(?:LICENSE|[\w./-]+\.(?:d\.ts|js|json|css|svg|png|wasm|woff2?))$/);
      assert.ok(!file.split("/").some(p => ["..", "node_modules", "src", "test", "tests"].includes(p)), file);
    }
    const manifest = JSON.parse(tar("-xOzf", archive, "package/package.json"));
    assert.equal(manifest.name, pkg);
    assert.equal(manifest.version, entry.version);
    assert.equal(manifest.private, true);
    for (const key of ["scripts", "publishConfig", "repository", "maintainers", "bin", "dependencies"]) {
      assert.ok(!(key in manifest), `Unexpected ${key} in ${pkg}`);
    }
    if (name === "simple-i18n") {
      assert.equal(manifest.license, "MIT");
      assert.match(tar("-xOzf", archive, "package/LICENSE"), /Copyright \(c\) 2020 FallenMax/);
    }
    // Inspect the bytes actually going into Git, not the developer's node_modules.
    const payload = gunzipSync(bytes);
    checkSdkPayload(`${name}/archive.js`, payload);
    const text = payload.toString("utf8");
    assert.ok(!/["']?sourcesContent["']?\s*:\s*\[|webpack:\/\//.test(text), "Embedded source map");
    assert.ok(!/\/Users\/[\w.-]+\//.test(text), "Developer path in package");
    assert.ok(!/https?:\/\/[^/\s]+@|(?:[\w-]+\.)+shimo\.(?:im|run)\b/i.test(text), "Private reference in package");
  });
}
