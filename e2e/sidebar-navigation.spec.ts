import { chooseWorkspaceValue, previewWorkspaceTheme } from "./support/workspace-choice";
import path from "node:path";
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/v2-desktop";

async function expectPaintedGap(page: Page, upper: Locator, lower: Locator, surface: Locator) {
  const a = (await upper.boundingBox())!;
  const b = (await lower.boundingBox())!;
  expect(a.y + a.height).toBe(b.y);
  const x = Math.floor(a.x + a.width / 2);
  const y = Math.round(b.y);
  expect(await upper.evaluate((row, point) => row.contains(document.elementFromPoint(point.x, point.y)),
    { x, y: y - 0.5 })).toBe(true);

  // Sample the two highlighted rows and the single pixel between them.
  // Capturing a clip in Electron can move :hover back to the native cursor.
  // Verify the real hover, then pin that same pseudo-state just for the capture.
  const hovered = await upper.evaluate(row => row.matches(":hover")) ? upper : lower;
  expect(await hovered.evaluate(row => row.matches(":hover"))).toBe(true);
  const cdp = await page.context().newCDPSession(page);
  let strip: Buffer;
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    await hovered.evaluate(row => row.setAttribute("data-gap-sample", ""));
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-gap-sample]" });
    await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
    strip = await page.screenshot({ clip: { x, y: y - 2, width: 1, height: 3 }, scale: "css" });
  } finally {
    await hovered.evaluate(row => row.removeAttribute("data-gap-sample"));
    await cdp.detach();
  }
  const colors = await surface.evaluate(async (element, base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    return Array.from({ length: 3 }, (_, i) => {
      const rgb = ctx.getImageData(0, i, 1, 1).data.slice(0, 3);
      return `rgb(${rgb.join(", ")})` === getComputedStyle(element).backgroundColor;
    });
  }, strip.toString("base64"));
  expect(colors).toEqual([false, true, false]);
}

test("aligns the empty project hint with its heading in both themes", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const group = page.locator("#dx-project-group");
  const hint = group.getByText("No projects", { exact: true });
  await page.locator("#dx-sidebar [data-act=settings]").click();
  for (const theme of ["light", "dark"] as const) {
    await previewWorkspaceTheme(page, theme);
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
  const local = sidebar.locator("[data-act=local]");
  await local.click();
  await search.hover();
  await expectPaintedGap(page, search, local, sidebar);
  const shortcut = process.platform === "darwin" ? "Meta+k" : "Control+k";
  await page.keyboard.press(shortcut);
  const dialog = page.locator("#dx-modal.dx-conversation-search");
  const field = dialog.getByRole("combobox");
  await expect(field).toBeFocused();
  await field.fill(titlePrefix);
  await expect(dialog.getByRole("option")).toHaveCount(4);
  const results = dialog.getByRole("option");
  // Electron may lay out the populated dialog again after the first pointer move.
  // Verify the intended hover before sampling the painted separator.
  await expect(async () => {
    await results.nth(1).hover();
    expect(await results.nth(1).evaluate(row => new Promise<boolean>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(row.matches(":hover"))))))).toBe(true);
    await expectPaintedGap(page, results.first(), results.nth(1), dialog);
  }).toPass({ timeout: 3000 });
  await field.press("ArrowDown");
  await expect(field).toHaveAttribute("aria-activedescendant", `dx-search-chat-${sessions[2].id}`);
  await field.press("Enter");
  await expect(page.locator(".dx-conversation-title")).toHaveText(sessions[2].title);
  const selectedRow = recent.locator(".dx-chat-tree.dx-selected");
  const adjacentRow = recent.locator(".dx-chat-tree.dx-selected + .dx-chat-tree");
  await adjacentRow.hover();
  await expectPaintedGap(page, selectedRow, adjacentRow, sidebar);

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
  await previewWorkspaceTheme(page, "dark");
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

for (const theme of ["light", "dark"] as const) {
  test(`uses a single focus border for search and project names in ${theme}`, async ({ page }, info) => {
    const sidebar = page.locator("#dx-sidebar");
    const dialog = page.locator("#dx-modal");
    await sidebar.locator("[data-act=settings]").click();
    await previewWorkspaceTheme(page, theme);

    async function checkBorder(field: Locator, frame = field) {
      for (const key of [null, "Tab", "Shift+Tab"]) {
        if (key) await page.keyboard.press(key);
        const focused = key !== "Tab";
        if (focused) await expect(field).toBeFocused();
        else await expect(field).not.toBeFocused();
        const color = await frame.evaluate((el, token) => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.fillStyle = getComputedStyle(el).getPropertyValue(token).trim();
          ctx.fillRect(0, 0, 1, 1);
          return `rgb(${ctx.getImageData(0, 0, 1, 1).data.slice(0, 3).join(", ")})`;
        }, focused ? "--dx-focus" : "--dx-control");
        await expect(frame).toHaveCSS("border-top", `1px solid ${color}`);
        await expect(frame).toHaveCSS("outline-style", "none");
        await expect(frame).toHaveCSS("box-shadow", "none");
        await expect(field).toHaveCSS("outline-style", "none");
      }
    }

    await sidebar.locator("[data-act=local]").click();
    const localSearch = page.locator(".dx-local-search");
    await localSearch.getByRole("searchbox").click();
    await checkBorder(localSearch.getByRole("searchbox"), localSearch);

    await sidebar.locator("[data-act=search-conversations]").click();
    await checkBorder(dialog.getByRole("combobox"), dialog.locator(".dx-search"));
    await dialog.screenshot({ path: info.outputPath(`search-${theme}.png`) });
    await page.keyboard.press("Escape");

    await sidebar.locator("[data-act=new-project]").click();
    const name = dialog.locator("input[name=name]");
    await checkBorder(name);
    await name.fill("Focus test");
    await name.press("Enter");
    await sidebar.locator("[data-act=project-menu]").first().click();
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    await expect(name).toHaveValue("Focus test");
    await checkBorder(name);
  });
}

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

test("moves conversations between projects and out to Unfiled via sidebar drag-and-drop with Host persistence", async ({ page, hostRequest }, info) => {
  test.setTimeout(90_000);
  const alpha = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Alpha Project" });
  const beta = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Beta Project" });
  const session = await hostRequest<{ id: string }>("POST", "/v1/sessions", {
    title: "Quarterly roadmap sync",
    folderId: alpha.id,
  });

  await page.reload();
  const sidebar = page.locator("#dx-sidebar");
  const alphaTree = sidebar.locator(`[data-project="${alpha.id}"]`);
  const betaTree = sidebar.locator(`[data-project="${beta.id}"]`);
  await expect(alphaTree).toBeVisible();
  await expect(betaTree).toBeVisible();

  // Expand Alpha and verify chatMenu has leading icons and no Move item.
  await alphaTree.locator("[data-act=toggle-project]").click();
  const alphaChatRow = alphaTree.locator(`.dx-chat-tree:has([data-act=open-chat][data-id="${session.id}"])`);
  await expect(alphaChatRow).toBeVisible();
  await expect(alphaChatRow).toHaveAttribute("draggable", "true");
  await alphaChatRow.hover();
  await alphaChatRow.locator("[data-act=chat-menu]").click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename", "Pin", "Archive", "Delete"]);
  for (const name of ["Rename", "Pin", "Archive", "Delete"]) {
    const item = menu.getByRole("menuitem", { name, exact: true });
    const icon = await item.locator(".dx-menu-leading svg").boundingBox();
    expect(icon).toMatchObject({ width: 15, height: 15 });
  }
  await menu.screenshot({ path: info.outputPath("chat-menu-icons.png") });
  await page.keyboard.press("Escape");

  // Open the conversation so we also verify staying on the open chat during moves.
  await alphaChatRow.locator("[data-act=open-chat]").click();
  await expect(page.locator(".dx-conversation-title")).toHaveText("Quarterly roadmap sync");

  // 1. Drag from Alpha onto collapsed Beta -> moves into Beta, expands Beta, stays on chat, offers Undo.
  await alphaChatRow.dragTo(betaTree);
  const betaChatRow = betaTree.locator(`.dx-chat-tree:has([data-act=open-chat][data-id="${session.id}"])`);
  await expect(betaChatRow).toBeVisible();
  await expect(alphaChatRow).toHaveCount(0);
  await expect(betaTree.locator("[data-act=toggle-project]")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".dx-conversation-title")).toHaveText("Quarterly roadmap sync");

  // Undo moves it back to Alpha and persists in Host.
  const undoButton = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undoButton).toBeVisible();
  await undoButton.click();
  await expect(alphaChatRow).toBeVisible();
  await expect(betaChatRow).toHaveCount(0);
  await expect.poll(async () => {
    const list = await hostRequest<{ conversationId: string }[]>("GET", `/v1/sessions?folderId=${encodeURIComponent(alpha.id)}`);
    return list.some((row) => row.conversationId === session.id);
  }).toBe(true);

  // 2. Drag again into Beta and verify persistence across real Electron reload.
  await alphaChatRow.dragTo(betaTree);
  await expect(betaChatRow).toBeVisible();
  await page.reload();
  await expect(betaTree).toBeVisible();
  await expect(betaTree.locator(`[data-act=open-chat][data-id="${session.id}"]`)).toBeVisible();
  await expect(alphaTree.locator(`[data-act=open-chat][data-id="${session.id}"]`)).toHaveCount(0);

  // 3. Drag out of Beta onto the dynamic Unfiled drop zone -> removes from project and persists across reload.
  const betaRowAfterReload = betaTree.locator(`.dx-chat-tree:has([data-act=open-chat][data-id="${session.id}"])`);
  const box = (await betaRowAfterReload.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 5 });
  const unfileZone = sidebar.locator("[data-unfiled-drop-zone]");
  if (!(await unfileZone.isVisible())) {
    // Fallback for headless Chromium mouse-down not initiating native HTML5 drag until drop target exists.
    await page.mouse.up();
    await betaRowAfterReload.dispatchEvent("dragstart");
    await expect(unfileZone).toBeVisible();
    await unfileZone.dispatchEvent("dragover");
    await expect(unfileZone).toHaveAttribute("data-drop-target", "true");
    await unfileZone.dispatchEvent("drop");
  } else {
    const zbox = (await unfileZone.boundingBox())!;
    await page.mouse.move(zbox.x + zbox.width / 2, zbox.y + zbox.height / 2, { steps: 8 });
    await expect(unfileZone).toHaveAttribute("data-drop-target", "true");
    await page.mouse.up();
  }

  await expect(betaTree.locator(`[data-act=open-chat][data-id="${session.id}"]`)).toHaveCount(0);
  await expect.poll(async () => {
    const list = await hostRequest<{ conversationId: string }[]>("GET", "/v1/sessions?folderId=folder%3Adefault");
    return list.some((row) => row.conversationId === session.id);
  }).toBe(true);
  await page.reload();
  await expect(betaTree.locator(`[data-act=open-chat][data-id="${session.id}"]`)).toHaveCount(0);
  await expect(sidebar.locator(`#dx-recent-conversations [data-act=open-chat][data-id="${session.id}"]`)).toBeVisible();
});
