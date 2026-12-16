import { readFile, rename as moveFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./support/v2-desktop";
import { editorTool, officeXml, realEditor } from "./support/v2-editing";

async function rename(page: Page, id: string, name: string) {
  await page.locator(`.dx-source-header-actions [data-act="file-menu"][data-id="${id}"]`).click({ timeout: 8_000 });
  const renameAction = /^(Rename|重命名)$/;
  await page.getByRole("menuitem", { name: renameAction }).click({ timeout: 8_000 });
  const dialog = page.getByRole("dialog");
  await dialog.locator("input[name=name]").fill(name);
  await dialog.getByRole("button", { name: renameAction }).click();
  await expect(dialog).toBeHidden();
}

const suites = { docx: "document", pptx: "presentation", xlsx: "sheet" } as const;
for (const ext of ["docx", "pptx", "xlsx"] as const) {
  test(`N26-01 ${ext}: rename preserves live edits and save/retry`, async ({ page, hostRequest, openFixture }, info) => {
    const opened = await openFixture(`qa26/original.${ext}`);
    const record = () => hostRequest<{ path: string; name: string; id: string; failure?: { kind: string } }>(
      "GET", `/v1/files/${encodeURIComponent(opened.id)}`,
    );
    const source = (await record()).path;
    const original = await readFile(source);
    const editor = await realEditor(page, opened.name, suites[ext]);
    const edit = async (retry: boolean, current: Awaited<ReturnType<typeof realEditor>>) => {
      const marker = `QA26${ext.toUpperCase()}${retry ? "RETRY" : "AUTO"}`;
      if (ext === "pptx") {
        const notes = current.frame.getByRole("textbox", { name: /^(?:Speaker notes|\u6f14\u8bb2\u8005\u5907\u6ce8)$/i });
        await notes.fill(marker);
        await page.locator(`[data-act="save"][data-id="${opened.id}"]`).focus();
      } else if (ext === "docx") {
        await editorTool(page, current.id, { tool: "word.replaceSelection", args: { text: marker } });
      } else {
        await editorTool(page, current.id, { tool: "sheet.setData", args: { row: 1, column: 1, data: [[{ value: retry ? 19 : 17 }]] } });
      }
    };
    const saved = async (file: string, retry: boolean) => {
      const bytes = await readFile(file);
      if (ext === "xlsx") return officeXml(bytes, /^xl\/worksheets\/sheet\d+\.xml$/)
        .match(/<c\b[^>]*r="B2"[^>]*>[\s\S]*?<v>([^<]*)<\/v>/)?.[1];
      return officeXml(bytes, ext === "docx" ? /^word\/document\.xml$/ : /^ppt\/notesSlides\/notesSlide\d+\.xml$/)
        .includes(`QA26${ext.toUpperCase()}${retry ? "RETRY" : "AUTO"}`);
    };
    const saveButton = page.locator(`[data-act="save"][data-id="${opened.id}"]`);
    const retrySave = page.locator(`[data-act="retry-save"][data-id="${opened.id}"]`);
    await rename(page, opened.id, `after.${ext}`);
    const renamed = path.join(path.dirname(source), `after.${ext}`);
    expect(await record()).toMatchObject({ id: opened.id, path: renamed });
    expect(await stat(source).catch(() => null)).toBeNull();
    expect(await readFile(renamed)).toEqual(original);
    const renamedEditor = await realEditor(page, `after.${ext}`, suites[ext]);
    expect(renamedEditor.id).toBe(editor.id);
    await edit(false, renamedEditor);
    await saveButton.click();
    await expect.poll(async () => {
      if (await retrySave.isVisible()) return await saveButton.getAttribute("title") ?? "Retry Save appeared";
      return saved(renamed, false);
    }, { message: "Save after rename must persist the edit to the renamed file", timeout: 10_000 })
      .toBe(ext === "xlsx" ? "17" : true);
    await expect(page.getByText(new RegExp(`^(Saved|已保存) · after\\.${ext}$`))).toBeVisible({ timeout: 8_000 });

    await edit(true, renamedEditor);
    const held = `${renamed}.qa26-held`;
    await moveFile(renamed, held);
    try {
      await saveButton.click();
      await expect(retrySave).toBeVisible({ timeout: 12_000 });
      expect((await record()).failure?.kind).toBe("save");
    } finally {
      await moveFile(held, renamed);
    }
    await rename(page, opened.id, `final.${ext}`);
    const final = path.join(path.dirname(source), `final.${ext}`);
    expect(await record()).toMatchObject({ id: opened.id, path: final });
    expect((await realEditor(page, `final.${ext}`, suites[ext])).id).toBe(editor.id);
    await retrySave.click();
    await expect.poll(async () => {
      const result = await saved(final, true);
      if (result === (ext === "xlsx" ? "19" : true)) return result;
      return await page.locator(".dx-failure-details pre").last().textContent({ timeout: 300 }).catch(() => result);
    }, { timeout: 15_000 }).toBe(ext === "xlsx" ? "19" : true);
    await expect(retrySave).toHaveCount(0);
    expect((await realEditor(page, `final.${ext}`, suites[ext])).id).toBe(editor.id);
    expect(await stat(source).catch(() => null)).toBeNull();
    expect(await stat(renamed).catch(() => null)).toBeNull();
    if (ext === "xlsx") expect(officeXml(await readFile(final), /^xl\/worksheets\/sheet\d+\.xml$/)).toContain("SUM(B2:B3)");
    await page.screenshot({ path: info.outputPath(`${ext}-renamed-saved.png`) });
  });
}
