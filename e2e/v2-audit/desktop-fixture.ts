import { expect, test as base, type Page, type ElectronApplication } from "@playwright/test";
import { _electron } from "playwright";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const kinds = { docx: "document", xlsx: "sheet", pptx: "presentation" } as const;
export type Kind = keyof typeof kinds;
type Desktop = {
  page: Page;
  app: ElectronApplication;
  open: (kind: Kind) => Promise<void>;
};

export const test = base.extend<{ desktop: Desktop }>({
  desktop: async ({}, use) => {
    for (const name of ["OFFICEDEX_ELECTRON_BINARY", "OFFICEDEX_KIT_BINARY", "OFFICEDEX_EDITOR_DIST"]) {
      expect(path.isAbsolute(process.env[name] ?? ""), `Set ${name} to an absolute artifact path`).toBe(true);
    }
    const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-audit-"));
    let app: ElectronApplication | undefined;
    try {
      for (const kind of Object.keys(kinds)) {
        await copyFile(path.join(root, `e2e/fixtures/qa26/original.${kind}`), path.join(work, `sample.${kind}`));
      }
      await copyFile(path.join(work, "sample.pptx"), path.join(work, "chat.pptx"));
      app = await _electron.launch({
        executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
        // This audit checks English tooltips and accessible names, regardless of the host locale.
        args: ["--lang=en-US", path.join(root, "apps/desktop/main.mjs"), path.join(work, "sample.docx")],
        env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "0", OFFICEDEX_TEST_TABS: "0",
          OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "apps/desktop/test/fixtures/workspace-host.cjs"),
          OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
      });
      const page = await app.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      const ready = async (kind: Kind) => {
        const owner = page.locator(`iframe[title="sample.${kind}"]`);
        await expect(owner).toBeVisible();
        await owner.contentFrame().locator(`html[data-ready="${kinds[kind]}"]`).waitFor({ state: "attached" });
      };
      await ready("docx");
      const running = app;
      const open = async (kind: Kind) => {
        const tab = page.locator(`[data-act="open-tab"][data-id="sample.${kind}"]`);
        if (await tab.count()) await tab.click();
        else await running.evaluate(({ app }, file) =>
          app.emit("open-file", { preventDefault() {} }, file), path.join(work, `sample.${kind}`));
        await ready(kind);
      };
      await use({ app, page, open });
    } finally {
      try { await app?.close(); } finally { await rm(work, { recursive: true, force: true }); }
    }
  },
});
