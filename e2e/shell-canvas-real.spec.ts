import { copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FileMeta } from "../apps/shell/src/shared/uiPort";
import { expect, test } from "./support/v2-desktop";

const workbook = fileURLToPath(new URL("./fixtures/qa26/original.xlsx", import.meta.url));
const skeleton = ".shell-canvas .shell-skeleton-paper";

test.describe("Shell with the real Electron Host", () => {
  test.afterEach(async ({ hostRequest }, info) => {
    const files = await hostRequest("GET", "/v1/files");
    await info.attach("host-library", { body: JSON.stringify(files, null, 2), contentType: "application/json" });
  });

  test("opens a workbook from disk and mounts the real editor in the canvas", async ({ app, page, hostRequest, userData }) => {
    const file = path.join(path.dirname(userData), "sales-report.xlsx");
    await copyFile(workbook, file);
    await app.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
    }, file);

    await page.locator("#dx-sidebar [data-act=local]").click();
    await expect(page.locator("#shell")).toHaveAttribute("data-page", "local");
    const [opened] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/v1/files/open-disk" &&
        response.request().method() === "POST"),
      page.locator(".dx-page-header [data-act=open-picker]").click(),
    ]);
    expect(opened.ok()).toBe(true);
    const record: FileMeta = await opened.json();
    const folders = await hostRequest<{ id: string; isDefault?: boolean }[]>("GET", "/v1/folders");
    const defaultFolder = folders.find(folder => folder.isDefault);
    expect(defaultFolder).toBeDefined();
    expect(record).toMatchObject({ type: "sheet", name: "sales-report.xlsx", folderId: defaultFolder!.id });
    expect(await hostRequest<FileMeta[]>("GET", "/v1/files")).toEqual(expect.arrayContaining([expect.objectContaining({
      id: record.id, type: "sheet", name: "sales-report.xlsx", folderId: defaultFolder!.id,
    })]));
    await expect(page.getByRole("tab", { name: /sales-report/i })).toBeVisible({ timeout: 30_000 });

    // The iframe appears before the grid finishes mounting. Require the Kit
    // readiness marker and a visible grid in the real editor.
    const editor = page.locator('.shell-canvas[data-file-type="sheet"] iframe[title="sales-report.xlsx"]');
    await expect(editor).toBeVisible({ timeout: 30_000 });
    const frame = editor.contentFrame();
    await expect(frame.locator("html")).toHaveAttribute("data-ready", "sheet", { timeout: 60_000 });
    await expect(frame.locator("#canvas canvas:visible").first()).toBeVisible();
    await expect(frame.locator("html[data-error]")).toHaveCount(0);
    await expect(page.locator(skeleton)).toHaveCount(0);
  });

  test("boots the real shell with none of the preview workspace in it", async ({ page, hostRequest }) => {
    await expect(page.locator('#shell[data-loaded="true"]')).toBeVisible();
    await expect(page.getByText("MO product launch", { exact: true })).toHaveCount(0);
    await expect(page.getByText("MO launch plan.docx", { exact: true })).toHaveCount(0);
    await expect(page.getByText("MO sales forecast.xlsx", { exact: true })).toHaveCount(0);
    expect(await hostRequest("GET", "/v1/files")).toEqual([]);

    await expect(page.locator("#shell")).toHaveAttribute("data-page", "home");
    await expect(page.locator(".dx-home-composer textarea[data-draft=home]")).toBeVisible();
    await expect(page.locator(".dx-quick-start [data-act=create-local]").first()).toBeVisible();
    await expect(page.getByRole("tab")).toHaveCount(0);

    await page.locator("#dx-sidebar [data-act=local]").click();
    await expect(page.locator("#shell")).toHaveAttribute("data-page", "local");
    await expect(page.getByText("MO launch plan.docx", { exact: true })).toHaveCount(0);
  });
});
