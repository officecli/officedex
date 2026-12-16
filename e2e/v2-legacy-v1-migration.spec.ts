import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateLegacy } from "../test/fixtures/v2/legacy.mjs";
import { test as desktop, expect } from "./support/v2-desktop";

async function legacyHashes(profile: string) {
  const hashes: Record<string, string> = {};
  async function collect(file: string) {
    const contents = await readFile(join(profile, file));
    hashes[file] = createHash("sha256").update(contents).digest("hex");
  }
  async function walk(directory: string) {
    for (const item of await readdir(join(profile, directory), { withFileTypes: true })) {
      const file = join(directory, item.name);
      if (item.isDirectory()) await walk(file);
      else await collect(file);
    }
  }
  for (const item of await readdir(profile, { withFileTypes: true })) {
    if (["officedex.sqlite", "settings.json"].includes(item.name)) await collect(item.name);
    if (["workspace", "timeline", "pptx-templates", "document-recovery"].includes(item.name)) await walk(item.name);
  }
  return hashes;
}

for (const profile of ["empty", "heavy", "corruptRecovery"] as const) {
  const test = desktop.extend({
    // The recovery dialog takes focus before the optional usage notice.
    dismissUsageNotice: profile !== "corruptRecovery",
    userData: async ({}, use) => {
      const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-upgrade-"));
      try {
        const data = generateLegacy(root)[profile];
        const before = await legacyHashes(data);
        await use(data);
        expect(await legacyHashes(data)).toEqual(before);
      } finally { await rm(root, { recursive: true, force: true }); }
    },
  });
  test(`Electron opens the migrated ${profile} profile`, async ({ hostRequest, userData, page }) => {
    // The shell loads in parallel with the Host. Only the Host's response
    // guarantees migrateLegacy has published the marker and opened the library.
    const files = await hostRequest<{ pinned: boolean }[]>("GET", "/v1/files");
    const marker = JSON.parse(await readFile(join(userData, "v2", ".migration-v1-done.json"), "utf8"));
    expect(marker.statistics.documents).toBe({ empty: 0, heavy: 10, corruptRecovery: 2 }[profile]);
    expect(files.length).toBe(marker.statistics.documents);
    if (profile === "heavy") {
      expect(files.filter(file => file.pinned)).toHaveLength(2);
      expect(await hostRequest("GET", "/v1/folders")).toEqual(expect.arrayContaining([expect.objectContaining({ missing: true })]));
      expect(await hostRequest("GET", "/v1/pptx-templates")).toEqual(expect.arrayContaining([expect.objectContaining({ id: "tpl-inventory" })]));
      const settings = await hostRequest("GET", "/v1/settings");
      expect(settings).toMatchObject({ usageAnalyticsEnabled: false });
      expect(JSON.stringify(settings)).not.toContain("sk-test-fixture");
      const projection = await hostRequest("GET", "/v1/sessions/conversation-1/projection");
      expect(JSON.stringify(projection)).toContain("Create synthetic pptx 1.");
    }
    if (profile === "corruptRecovery") {
      expect(await hostRequest("GET", "/v1/files/drafts")).toHaveLength(2);
      const dialog = page.getByRole("dialog").filter({ hasText: "recovery-1.docx" });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("recovery-2.xlsx");
    }
  });
}
