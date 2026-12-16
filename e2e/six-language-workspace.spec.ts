import { chooseWorkspaceValue } from "./support/workspace-choice";
import { expect, test } from "./support/v2-desktop";
import { configureLiveGeneration, editorReady, generatedFile, openNativeFile, partText, submitOffice } from "./support/v2-generation";
import { editorTool, fixture, realEditor, sendEditorPrompt, journal } from "./support/v2-editing";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const cases = [
  ["zh", "zh-CN", "创建一个每周预算 Excel 表格，包含交通、食品和总计。", /预算|交通|食品/],
  ["en", "en-US", "Create a weekly budget workbook with transport, food and a total.", /budget|transport|food/i],
  ["ja", "ja-JP", "週間予算の表を作成し、交通費、食費、合計を含めてください。", /週間|予算|食費/],
  ["de", "de-DE", "Erstelle eine Tabelle für das Wochenbudget mit Fahrtkosten, Lebensmitteln und einer Summe.", /budget|fahrtkosten|lebensmittel/i],
  ["es", "es-ES", "Crea una hoja de presupuesto semanal con transporte, alimentos y un total.", /semanal|presupuesto|alimentos/i],
  ["fr", "fr-FR", "Crée un classeur de budget hebdomadaire avec les transports, les repas et un total.", /hebdomadaire|repas|transports/i],
] as const;

for (const [locale, tag, prompt, expected] of cases) {
  test(`creates and opens a workbook in ${locale}`, async ({ page, hostRequest }) => {
    await configureLiveGeneration(hostRequest);
    await page.locator("#dx-sidebar [data-act=settings]").click();
    await chooseWorkspaceValue(page.locator("[data-pref=language]"), locale);
    await page.locator("#dx-global-controls [data-act=home]").click();
    const id = await submitOffice(page, "xlsx", `${prompt} (.xlsx)`);
    const artifact = await generatedFile(page, hostRequest, id, "xlsx");
    const receipt = { en: "Created", zh: "已创建", ja: "作成しました", de: "wurde erstellt", fr: "a été créé", es: "Se ha creado" };
    expect(artifact.task.messages.some(m => m.role === "agent" && m.text.includes(receipt[locale]))).toBe(true);
    const activity = { en: "Creating", zh: "正在生成", ja: "作成しています", de: "wird erstellt", fr: "Création", es: "Creando" };
    expect(artifact.task.steps.some(s => s.label.includes(activity[locale]))).toBe(true);
    expect(await partText(artifact.file.path, /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/)).toMatch(expected);
    const frame = await editorReady(page, artifact.file, "xlsx");
    await expect(frame.locator("html")).toHaveAttribute("lang", tag);
  });
}

test("English UI, Chinese request, Japanese report", async ({ page, app, hostRequest, userData }) => {
  await configureLiveGeneration(hostRequest);
  const file = path.join(userData, "workspace", "月次報告.docx");
  const parts = unzipSync(await readFile(fixture("qa27/approved.docx")));
  const entry = "word/document.xml";
  const source = strFromU8(parts[entry]).replace("Gamma approved.", "今月の売上は前月比で二割増加しました。")
    .replace("Delta unchanged.", "新規顧客の獲得が増収の主な要因です。");
  parts[entry] = strToU8(source);
  await writeFile(file, zipSync(parts));
  await openNativeFile(app, hostRequest, file);
  const writer = await realEditor(page, path.basename(file), "document");
  expect(await editorTool(page, writer.id, { tool: "word.readContext", args: {} })).toMatchObject({ text: expect.stringContaining("新規顧客") });
  await sendEditorPrompt(page, "在这份报告最后一段的末尾补一句摘要，概括营收变化及原因。直接修改原文件。", { approvalMode: "Approve for me" });
  await expect.poll(async () => {
    const current = strFromU8(unzipSync(await readFile(file))[entry]);
    return current !== source && (current.match(/[\u3040-\u30ff]/g)?.length ?? 0) > (source.match(/[\u3040-\u30ff]/g)?.length ?? 0);
  }, { timeout: 90_000 }).toBe(true);
  await expect.poll(async () => (await journal(userData)).filter(e => e.type === "assistant.message")
    .some(e => /摘要|已|补充|添加|追加|修改/.test(String(e.payload.text))), { timeout: 45_000 }).toBe(true);
});

test("switches an open document and its preview without restarting", async ({ app, page, openFixture }) => {
  // Desktop uses the bundled Writer locale when present, otherwise the
  // repository's document-fr.json. They translate the Home tab differently.
  const catalog = JSON.parse(await readFile(path.join(process.env.OFFICEDEX_EDITOR_DIST!, "resources/catalog.json"), "utf8"));
  const bundledFrench = Boolean(catalog.suites.document.locales["fr-FR"]);
  const file = await openFixture("qa27/approved.docx");
  await realEditor(page, file.name, "document");
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "Open saved preview in new window" }).click();
  const preview = await opened;
  const previewEditor = preview.frameLocator("iframe").locator('html[data-ready="document"]');
  await expect(previewEditor).toHaveAttribute("lang", "en-US");
  await page.locator("#dx-sidebar [data-act=settings]").click();
  await chooseWorkspaceValue(page.locator("[data-pref=language]"), "fr");
  await expect(previewEditor).toHaveAttribute("lang", "fr-FR");
  await expect(preview.frameLocator("iframe").getByText(bundledFrench ? /^Nombre de mots:/ : /^Mots:/)).toBeVisible();
  expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map(item => item.label))).toContain("Fichier");
  await app.evaluate(({ app }, filename) => app.emit("open-file", { preventDefault() {} }, filename), file.path);
  const writer = await realEditor(page, file.name, "document");
  await expect(writer.frame.locator("html")).toHaveAttribute("lang", "fr-FR");
  const home = writer.frame.frameLocator("iframe").getByRole("tab", {
    name: bundledFrench ? "Démarrer" : "Accueil", exact: true, selected: true,
  });
  await expect(home).toBeVisible({ timeout: 15_000 });
});
