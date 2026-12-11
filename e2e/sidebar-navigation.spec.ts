import { chooseWorkspaceValue } from "./support/workspace-choice";
import path from "node:path";
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "./support/v2-desktop";

test("aligns the empty project hint with its heading in both themes", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const group = page.locator("#dx-project-group");
  const hint = group.getByText("No projects", { exact: true });
  await page.locator("#dx-sidebar [data-act=settings]").click();
  for (const theme of ["light", "dark"]) {
    await chooseWorkspaceValue(page.locator('[data-pref="theme"]'), theme);
    await expect(page.locator("#shell")).toHaveAttribute("data-theme", theme);
    await expect(hint).toBeVisible();
    const metrics = await group.evaluate((element) => {
      const heading = element.querySelector(".dx-project-library-link")!;
      const hint = element.querySelector(".dx-project-empty-hint")!;
      function textStart(node: Element) {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().left;
      }
      const ctx = document.createElement("canvas").getContext("2d")!;
      function luminance(color: string) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (channel) => {
          const s = channel / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const bg = luminance(getComputedStyle(element.closest("#dx-sidebar")!).backgroundColor);
      function contrast(node: Element) {
        const fg = luminance(getComputedStyle(node).color);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }
      return { offset: textStart(hint) - textStart(heading), hint: contrast(hint), heading: contrast(heading) };
    });
    expect(Math.abs(metrics.offset)).toBeLessThan(0.5);
    expect(metrics.hint).toBeGreaterThanOrEqual(4.5);
    expect(metrics.hint).toBeLessThan(metrics.heading);
    const screenshot = info.outputPath(`empty-projects-${theme}.png`);
    await group.screenshot({ path: screenshot });
    await info.attach(`empty-projects-${theme}`, { path: screenshot, contentType: "image/png" });
  }
});

test("finds the correct conversation among four similar titles in Electron", async ({ page, app, hostRequest, userData }, info) => {
  test.setTimeout(90_000);
  const titlePrefix = "Dota 2 patch analysis";
  const first = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Dota Studio" });
  const second = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Match Reports" });
  const variants = ["overview", "heroes", "items", "tournament"];
  const sessions = [];
  for (const [index, variant] of variants.entries()) {
    const title = `${titlePrefix}: ${variant}`;
    const folderId = index % 2 === 0 ? first.id : second.id;
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title, folderId });
    sessions.push({ id, title });
  }

  const filename = "Balanced hero damage.docx";
  const target = path.join(path.dirname(userData), filename);
  await copyFile(fileURLToPath(new URL("./fixtures/qa26/original.docx", import.meta.url)), target);
  await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), target);
  let fileId = "";
  await expect.poll(async () => {
    const files = await hostRequest<{ id: string; name: string }[]>("GET", "/v1/files");
    fileId = files.find((file) => file.name === filename)?.id ?? "";
    return fileId;
  }).toBeTruthy();
  await page.evaluate(({ conversationId, fileId }) => {
    const key = "officedex.shell.library.v1";
    const meta = JSON.parse(localStorage.getItem(key) ?? '{"chats":{},"projects":{}}');
    meta.chats[conversationId] = { ...meta.chats[conversationId], assetIds: [fileId] };
    localStorage.setItem(key, JSON.stringify(meta));
  }, { conversationId: sessions[1].id, fileId });
  await page.reload();
  const sidebar = page.locator("#dx-sidebar");
  const recent = sidebar.locator("#dx-recent-conversations");
  await expect(recent.locator("[data-act=open-recent-chat]")).toHaveCount(4);
  await expect(recent.locator("[data-act=open-recent-chat]").first()).toHaveAttribute("data-id", sessions[3].id);
  await expect(recent.locator("time")).toHaveCount(4);
  await expect(recent.locator(".dx-sidebar-qualifier")).toHaveText([...variants].reverse());
  expect(await recent.locator(".dx-sidebar-qualifier").evaluateAll((labels) =>
    labels.every((label) => label.scrollWidth <= label.clientWidth + 1))).toBe(true);

  const search = sidebar.locator("[data-act=search-conversations]");
  const shortcut = process.platform === "darwin" ? "Meta+k" : "Control+k";
  await page.keyboard.press(shortcut);
  const dialog = page.locator("#dx-modal.dx-conversation-search");
  const field = dialog.getByRole("combobox");
  await expect(field).toBeFocused();
  await field.fill(titlePrefix);
  await expect(dialog.getByRole("option")).toHaveCount(4);
  await field.press("ArrowDown");
  await expect(field).toHaveAttribute("aria-activedescendant", `dx-search-chat-${sessions[2].id}`);
  await field.press("Enter");
  await expect(page.locator(".dx-conversation-title")).toHaveText(sessions[2].title);

  await search.focus();
  await search.press("Enter");
  await field.fill("balanced hero");
  await expect(dialog.getByRole("option")).toHaveCount(2);
  await expect(dialog.getByRole("option").first()).toContainText(filename);
  await info.attach("sidebar-file-search", { body: await page.screenshot(), contentType: "image/png" });
  await field.press("Enter");
  await expect(page.locator(".dx-conversation-title")).toHaveText(sessions[1].title);

  await search.click();
  await field.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(search).toBeFocused();

  const tree = sidebar.locator(`[data-project="${second.id}"]`);
  const toggle = tree.locator("[data-act=toggle-project]");
  await toggle.press("ArrowRight");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.press("ArrowRight");
  await expect(tree.locator("[data-act=open-chat]").first()).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(toggle).toBeFocused();

  const menuTrigger = tree.locator(`[data-act=chat-menu][data-id="${sessions[1].id}"]`);
  await menuTrigger.focus();
  await menuTrigger.press("Enter");
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const manualTitle = "Dota tournament notes (manual title)";
  await page.locator("#dx-modal input").fill(manualTitle);
  await page.locator("#dx-modal input").press("Enter");
  await expect(tree.locator(`[data-act=open-chat][data-id="${sessions[1].id}"]`)).toHaveAttribute("title", manualTitle);
  await expect(recent.locator(`[data-id="${sessions[1].id}"]`).first()).toContainText(manualTitle);

  await tree.locator("[data-act=new-chat]").click();
  await expect(page.locator(".dx-home-composer [data-draft]")).toBeFocused();
  await expect(page.locator("[data-act=home-project-picker]")).toContainText("Match Reports");
  await expect(tree.locator("[data-act=open-chat]").first()).toContainText("Draft");
  const projectsTitle = sidebar.getByRole("button", { name: "Projects", exact: true });
  await projectsTitle.press("Enter");
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "projects");
  await expect(projectsTitle).toHaveAttribute("aria-current", "page");
  await expect(sidebar.locator(".dx-project-group-heading > button")).toHaveCount(2);
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("keeps keyboard search usable in a narrow, dark Chinese workspace", async ({ page, app, hostRequest }, info) => {
  test.setTimeout(60_000);
  const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "补丁分析：英雄改动", folderId: "folder:default" });
  await page.reload();
  await expect(page.locator(`#dx-sidebar [data-act=open-chat][data-id="${id}"]`)).toHaveCount(1);
  await expect(page.locator(`#dx-recent-conversations [data-id="${id}"][data-act=open-chat]`)).toBeVisible();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(810, 650));
  await page.locator("#dx-sidebar [data-act=settings]").click();
  await chooseWorkspaceValue(page.locator('[data-pref="theme"]'), "dark");
  await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "zh");
  const search = page.locator("#dx-sidebar [data-act=search-conversations]");
  await expect(search).toHaveText("搜索会话");
  await search.press("Enter");
  const dialog = page.locator("#dx-modal.dx-conversation-search");
  const field = dialog.getByRole("combobox");
  await expect(field).toBeFocused();
  await field.fill("英雄改动");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(dialog.getByRole("option")).toHaveText("补丁分析：英雄改动");
  const bounds = await dialog.boundingBox();
  expect(bounds?.width).toBeLessThanOrEqual(450);
  expect(bounds?.x).toBeGreaterThan(0);
  await info.attach("sidebar-search-dark-zh", { body: await page.screenshot(), contentType: "image/png" });
  await field.press("Escape");
  await expect(search).toBeFocused();
});

test("creates a blank file from Local in Electron", async ({ page, hostRequest }) => {
  test.setTimeout(60_000);
  const files = () => hostRequest<{ id: string; type: string }[]>("GET", "/v1/files");
  const before = new Set((await files()).map((file) => file.id));
  await page.locator("#dx-sidebar [data-act=local]").click();
  const opener = page.locator(".dx-local-page [data-act=new-file]");
  await opener.press("Enter");
  const picker = page.locator("#dx-new-popover");
  const doc = picker.locator("[data-act=create-local][data-id=docx]");
  await expect(doc).toBeFocused();
  await doc.press("Escape");
  await expect(opener).toBeFocused();
  await opener.press("Enter");
  await doc.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "editor");
  const created = (await files()).filter((file) => !before.has(file.id));
  expect(created).toHaveLength(1);
  expect(created[0].type).toBe("doc");
});
