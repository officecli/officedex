import { expect, test } from "./support/v2-desktop";
import type { Locator } from "@playwright/test";
import type { AgentTaskSummary } from "../apps/shell/src/shared/uiPort";

async function expectHoverTip(target: Locator, text: RegExp) {
  const page = target.page();
  // A native focus or pointer change can cancel Electron's pending tooltip.
  await expect(async () => {
    await page.mouse.move(1, 1);
    await target.hover({ timeout: 1_500 });
    await expect(page.getByRole("tooltip")).toHaveText(text, { timeout: 1_200 });
  }).toPass({ timeout: 6_000 });
}

test("shows failed conversation status and describes the project chat actions", async ({ page, hostRequest }) => {
  const project = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Tooltip project" });
  const chat = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Tooltip task", folderId: project.id });
  // Keep the normal Host rows and supply a failed outcome without starting a paid model run.
  await page.route(/\/v1\/sessions(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const rows: AgentTaskSummary[] = await response.json();
    await route.fulfill({ response, json: rows.map(row => (row.conversationId ?? row.id) === chat.id
      ? { ...row, outcome: "failed", status: "done" } : row) });
  });
  await page.reload();
  const tip = page.getByRole("tooltip");
  const tree = page.locator(`[data-project="${project.id}"]`);
  const expand = tree.locator("[data-act=toggle-project]");
  if (await expand.getAttribute("aria-expanded") !== "true") await expand.click();
  const newChat = tree.locator("[data-act=new-chat]");
  await tree.hover();
  await newChat.focus();
  await expect(tip).toHaveText("New conversation in Tooltip project");
  await expect(tip.locator("kbd")).toHaveCount(0);
  const row = tree.locator(`[data-act=open-chat][data-id="${chat.id}"]`);
  const status = row.locator("[data-status=failed]");
  await expectHoverTip(status, /Failed/);
  await row.focus();
  await expect(row).toHaveAccessibleDescription(/Failed/);
  await row.press("Escape");
  await expect(tip).toHaveCount(0);
  await row.click();
  const assets = page.locator("[data-act=toggle-assets]");
  await expectHoverTip(assets, /^Assets \(\d+\)$/);
  await assets.click();
  await assets.focus();
  await assets.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(tip).toHaveText("Return to conversation");
});

test("New chat shortcut and tooltip follow the current conversation and Home draft", async ({ page, hostRequest }, info) => {
  const project = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Reports" });
  const chat = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Review", folderId: project.id });
  await page.reload();
  const sidebar = page.locator("#dx-sidebar");
  const globalNew = sidebar.locator("[data-act=new-conversation]");
  const tree = sidebar.locator(`[data-project="${project.id}"]`);
  const projectNew = tree.locator("[data-act=new-chat]");
  const picker = page.locator("[data-act=home-project-picker]");
  const input = page.locator(".dx-home-composer textarea[data-draft]");
  const keycap = page.getByRole("tooltip").locator("kbd");
  const shortcut = process.platform === "darwin" ? "Meta+n" : "Control+n";
  const label = process.platform === "darwin" ? "⌘N" : "Ctrl+N";

  await sidebar.locator(`[data-act=open-recent-chat][data-id="${chat.id}"]`).click();
  await expect(page.locator(".dx-conversation-title")).toHaveText("Review");
  await expectHoverTip(projectNew, /New conversation in Reports/);
  await expect(keycap).toHaveText(label);
  await expect(globalNew).not.toHaveAttribute("aria-keyshortcuts");
  await page.screenshot({ path: info.outputPath("project-new-chat-tooltip.png") });

  await page.keyboard.press(shortcut);
  await expect(input).toBeFocused();
  await expect(picker).toContainText("Reports");
  await input.fill("Keep this draft");
  await input.press(shortcut);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await expect(picker).toContainText("Reports");
  await expect(tree.locator("[data-status=draft]")).toHaveCount(2);
  await tree.locator("[data-act=open-chat]").filter({ hasText: "Draft" }).last().click();
  await expect(input).toHaveValue("Keep this draft");

  await globalNew.click();
  await expect(picker).toContainText("Choose project");
  await expectHoverTip(globalNew, /New chat/);
  await expect(keycap).toHaveText(label);
  await expect(projectNew).not.toHaveAttribute("aria-keyshortcuts");
  await sidebar.locator("[data-act=local]").click();
  await page.keyboard.press(shortcut);
  await expect(input).toBeFocused();
  await expect(picker).toContainText("Choose project");
});

test("shows actionable tooltips and platform shortcuts in the Electron workspace", async ({ page, app }, info) => {
  test.setTimeout(60_000);
  await expect(page.locator("#shell")).toHaveAttribute("data-loaded", "true");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  await page.bringToFront();
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  const tip = page.getByRole("tooltip");
  const project = page.locator("#dx-sidebar [data-act=new-project]");
  await expectHoverTip(project, /^New project$/);
  await expect(tip.locator("kbd")).toHaveCount(0);
  const search = page.locator("#dx-sidebar [data-act=search-conversations]");
  await expectHoverTip(search, /Search conversations/);
  await expect(tip.locator("kbd")).toHaveText(process.platform === "darwin" ? "⌘K" : "Ctrl+K");
  const screenshot = info.outputPath("search-tooltip.png");
  await page.screenshot({ path: screenshot });
  await info.attach("search-tooltip", { path: screenshot, contentType: "image/png" });
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await project.focus();
  await expect(tip).toHaveText("New project", { timeout: 5000 });
  await page.locator("#dx-sidebar [data-act=new-conversation]").focus();
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await expect(tip.locator("kbd")).toBeVisible();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await expect(page.locator("#dx-modal [role=combobox]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#dx-modal")).toHaveCount(0);
});

test("document controls distinguish actions with and without a shortcut", async ({ page, openFixture }) => {
  const file = await openFixture("qa26/original.docx");
  await expect(page.frameLocator(`iframe[title="${file.name}"]`).locator('html[data-ready="document"]')).toBeAttached();
  const tip = page.getByRole("tooltip");
  const bar = page.locator(".dx-source-header-actions");
  const save = bar.locator("[data-act=save]");
  await save.hover();
  await expect(tip.locator("kbd")).toHaveText(process.platform === "darwin" ? "⌘S" : "Ctrl+S");
  const close = page.locator(`[data-act=close-file][data-id="${file.id}"]`);
  await close.focus();
  await expect(tip.locator("kbd")).toHaveText(process.platform === "darwin" ? "⌘W" : "Ctrl+W");
  for (const action of ["share", "pop-out-document", "file-menu"]) {
    const button = page.locator(`[data-act="${action}"]`).first();
    await button.hover();
    await expect(tip).toHaveText((await button.getAttribute("aria-label"))!);
    await expect(tip.locator("kbd")).toHaveCount(0);
  }
  await bar.locator("[data-act=file-menu]").click();
  const print = page.getByRole("menuitem", { name: "Print", exact: true });
  const chord = process.platform === "darwin" ? "⌘P" : "Ctrl+P";
  await expect(print.locator("kbd")).toHaveText(chord);
  await print.hover();
  await expect(tip.locator("kbd")).toHaveText(chord);
});
