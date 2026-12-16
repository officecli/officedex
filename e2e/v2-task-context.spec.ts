import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ElectronApplication, Page } from "playwright";
import { expect, test } from "./support/v2-desktop";

const screenshots = "test-results/task-context-acceptance";
const fixtures = fileURLToPath(new URL("./fixtures/qa26/", import.meta.url));
const names = [
  "Launch brief.docx", "Cost estimates.xlsx", "Planning session.pptx", "Customer interviews.docx",
  "Weekly metrics.xlsx", "Product review.pptx", "Research notes.docx", "Sales forecast.xlsx",
  "Design review.pptx", "Meeting notes.docx", "Project timeline.xlsx", "Quarterly report.docx",
];

async function pick(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
  }, file);
}

async function screenshot(page: Page, name: string) {
  await page.mouse.move(1, 1);
  await page.screenshot({ path: path.join(screenshots, name), animations: "disabled", scale: "css" });
}

test.use({ dismissUsageNotice: false });

test.beforeEach(async ({ page, hostRequest, app }) => {
  await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();
  await mkdir(screenshots, { recursive: true });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1320, 940));
  const project = await hostRequest<{ id: string; path: string }>("POST", "/v1/folders", { name: "Product launch" });
  for (const name of names) {
    const file = path.join(project.path, name);
    await copyFile(path.join(fixtures, `original${path.extname(name)}`), file);
    await hostRequest("POST", "/v1/files", { path: file, folderId: project.id });
  }
  await page.reload();
  await expect(page.locator('#shell[data-loaded="true"]')).toBeVisible();
});

test("Home applies context live, preserves order and keeps controls visible at 960x640", async ({ app, page, userData }) => {
  const composer = page.locator('[data-composer="home"]');
  const plus = composer.locator("[data-act=context]");
  const input = composer.locator("[data-draft]");
  const chips = composer.locator(".dx-reference-chip");
  const panel = page.getByRole("dialog", { name: "Task context" });
  const search = panel.getByRole("searchbox");
  const upload = panel.getByRole("button", { name: "Upload from computer…" });
  const output = panel.getByRole("button", { name: /Output format/ });
  const footer = panel.locator("footer");
  const rows = panel.locator(".dx-context-file");
  const more = panel.getByRole("button", { name: "Show 4 more files…" });
  await plus.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "none");
  await expect(search).toHaveCSS("box-shadow", "none");
  await expect(panel.locator(".dx-popover-head")).toHaveCount(0);
  await expect(upload).toBeVisible();
  await expect(output).toContainText("Auto");
  await expect(footer).toContainText(/Shared with .+/);
  await expect(footer).toContainText("0 selected");
  await expect(rows).toHaveCount(8);
  await expect(more).toBeVisible();
  const order = await rows.allTextContents();
  const target = rows.nth(2).getByRole("checkbox");
  await expect(target).toHaveCSS("appearance", "none");
  const positionInPanel = () => target.evaluate(el => {
    const box = el.getBoundingClientRect();
    const panel = el.closest(".dx-popover")!.getBoundingClientRect();
    return [box.x - panel.x, box.y - panel.y];
  });
  const position = await positionInPanel();
  await target.check();
  await expect(chips).toHaveCount(1);
  await expect(target).toBeChecked();
  expect(await rows.allTextContents()).toEqual(order);
  expect(await positionInPanel()).toEqual(position);
  const approval = composer.locator("[data-act=approval-picker]");
  await expect(async () => {
    const panelBox = (await panel.boundingBox())!;
    const plusBox = (await plus.boundingBox())!;
    const approvalBox = (await approval.boundingBox())!;
    expect(panelBox.x).toBeCloseTo(plusBox.x, 0);
    for (const button of [plusBox, approvalBox]) {
      expect(panelBox.y >= button.y + button.height || panelBox.y + panelBox.height <= button.y).toBe(true);
    }
  }).toPass({ timeout: 3000 });
  await plus.click({ trial: true });
  await expect(footer).toContainText("1 selected");
  await expect(panel.getByText("Clear (1)")).toBeVisible();
  await screenshot(page, "01-home-default.png");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(chips).toHaveCount(1);
  await plus.click();
  await expect(target).toBeChecked();
  await input.click();
  await expect(panel).toBeHidden();
  await expect(chips).toHaveCount(1);

  await plus.click();
  const hidden = names.find(name => !order.some(row => row.includes(name)))!;
  await search.fill(hidden);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText([hidden]);
  await search.fill("Product launch");
  await expect(rows).toHaveCount(12);
  const matches = await rows.allTextContents();
  await target.uncheck();
  expect(await rows.allTextContents()).toEqual(matches);
  await target.check();
  await search.clear();
  await more.click();
  await expect(rows).toHaveCount(12);
  await panel.getByText("Clear (1)").click();
  await expect(chips).toHaveCount(0);
  await expect(footer).toContainText("0 selected");
  await search.fill("Quarterly report");
  await expect(rows).toHaveCount(1);
  await search.clear();
  await output.click();
  for (const name of ["Auto", "New Word", "New Excel", "New PowerPoint"]) {
    await expect(panel.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(footer).toBeInViewport({ ratio: 1 });
  await screenshot(page, "02-output-expanded.png");
  await panel.getByRole("button", { name: "New PowerPoint" }).click();
  await expect(output).toHaveAttribute("aria-expanded", "false");
  await expect(output).toContainText("New PowerPoint");
  await expect(chips.locator(".dx-reference-label")).toHaveText("New PowerPoint");

  const local = path.join(userData, "Travel expenses.xlsx");
  await copyFile(path.join(fixtures, "original.xlsx"), local);
  await pick(app, local);
  await upload.click();
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  await expect(chips).toContainText(["Travel expenses.xlsx", "New PowerPoint"]);
  await plus.click();
  await expect(panel.getByText("Local files (1)")).toBeVisible();
  await panel.locator("[data-act=context-remove-attachment]").click();
  await expect(chips.locator(".dx-reference-label")).toHaveText("New PowerPoint");
  await expect(panel.getByText("Local files (1)")).toHaveCount(0);

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setMinimumSize(960, 640);
    win.setContentSize(960, 640);
  });
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([960, 640]);
  await more.click();
  const list = panel.locator(".dx-context-list");
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  for (const control of [upload, output, search, footer]) await expect(control).toBeInViewport({ ratio: 1 });
  for (const box of [panel, panel.locator(".dx-popover-body"), panel.locator(".dx-context-popover-body")]) {
    expect(await box.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  }
  await output.click();
  for (const control of [upload, output, search, footer]) await expect(control).toBeInViewport({ ratio: 1 });
});

test("Dex remembers the current document opt-out and shows all three groups", async ({ app, page, userData }) => {
  const current = path.join(userData, "Launch checklist.docx");
  await copyFile(path.join(fixtures, "original.docx"), current);
  await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), current);
  await expect(page.frameLocator('iframe[title="Launch checklist.docx"]').locator("html")).toHaveAttribute("data-ready", "document");
  const composer = page.locator('[data-composer="dex"]');
  if (!await composer.isVisible()) await page.locator("button.dx-dex[data-act=dex]").click();
  const plus = composer.locator("[data-act=context]");
  const panel = page.getByRole("dialog", { name: "Task context" });
  const output = panel.locator("[data-act=context-output-toggle]");
  const checkbox = panel.getByRole("checkbox", { name: /Launch checklist/ });
  await plus.click();
  await expect(checkbox).toBeChecked();
  await expect(output).toContainText("Edit current document");
  await checkbox.uncheck();
  await expect(output).toContainText("Auto");
  await page.keyboard.press("Escape");
  await plus.click();
  await expect(checkbox).not.toBeChecked();
  await expect(output).toContainText("Auto");
  await checkbox.check();
  const local = path.join(userData, "Team budget.xlsx");
  await copyFile(path.join(fixtures, "original.xlsx"), local);
  await pick(app, local);
  await panel.locator("[data-act=add-picker]").click();
  await expect(panel).toBeHidden();
  await plus.click();
  await expect(checkbox).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "Team budget.xlsx" })).toBeChecked();
  await expect(panel.locator("h4")).toHaveText(["Current", "Local files (1)", "Workspace files (8 / 12)"]);
  await expect(panel.locator("footer")).toContainText("2 selected");
  await screenshot(page, "03-dex-current-and-local.png");
  const search = panel.getByRole("searchbox");
  const list = panel.locator(".dx-context-list");
  await search.fill("no-such-file-xyz");
  await expect(list.getByRole("checkbox")).toHaveCount(0);
  await expect(list.locator(".dx-context-empty")).toBeVisible();
  await expect(list).toHaveText("No matching files");
  await search.clear();
  await expect(list.locator(".dx-context-empty")).toHaveCount(0);
  await expect(checkbox).toBeChecked();
});
