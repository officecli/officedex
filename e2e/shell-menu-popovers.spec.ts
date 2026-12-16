import { chooseWorkspaceValue } from "./support/workspace-choice";
import { expect, test } from "./support/v2-desktop";

const TRANSPARENT = "rgba(0, 0, 0, 0)";

test.use({ dismissUsageNotice: false });

test("project actions show aligned leading icons", async ({ page, hostRequest }, info) => {
  await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();
  const project = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Menu Icons" });
  await page.reload();
  const row = page.locator(`[data-project="${project.id}"]`);
  await row.hover();
  await row.locator("[data-act=project-menu]").click();
  const menu = page.getByRole("menu");
  const labelOffsets = [];
  for (const name of ["New Chat", "Rename", "Archive", "Delete"]) {
    const item = menu.getByRole("menuitem", { name, exact: true });
    const icon = await item.locator(".dx-menu-leading svg").boundingBox();
    const label = await item.locator(".dx-ellipsis").boundingBox();
    expect(icon).toMatchObject({ width: 16, height: 16 });
    expect(icon!.x + icon!.width).toBeLessThan(label!.x);
    labelOffsets.push(label!.x);
  }
  expect(new Set(labelOffsets).size).toBe(1);
  await menu.screenshot({ path: info.outputPath("project-menu.png") });
});

test("redesigned approval, model, and project menus render clean single-line options without selected fill or mouse-open focus box", async ({
  page,
  hostRequest,
}, info) => {
  test.setTimeout(90_000);
  await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();
  const project = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Menu Audit Project" });
  const session = await hostRequest<{ id: string }>("POST", "/v1/sessions", {
    title: "Menu Audit Chat",
    folderId: project.id,
  });
  await page.reload();

  // 1. Home project picker: heading "Project", transparent checked fill, no outline on mouse open.
  await expect(page.locator(`#dx-recent-conversations [data-id="${session.id}"][data-act=open-recent-chat]`)).toBeVisible();
  const projectPicker = page.locator("[data-act=home-project-picker]");
  await projectPicker.click();
  const projectMenu = page.locator("#dx-layers .dx-menu.dx-home-context-menu");
  await expect(projectMenu).toBeVisible();
  await expect(projectMenu.locator(".dx-menu-heading")).toHaveText("Project");
  await expect(projectMenu).not.toHaveAttribute("data-keyboard-nav", "true");
  const projectMetrics = await projectMenu.evaluate((el) => {
    const checked = el.querySelector<HTMLElement>('[aria-checked="true"]');
    const active = document.activeElement as HTMLElement | null;
    return {
      checkedBg: checked ? getComputedStyle(checked).backgroundColor : null,
      activeOutline: active ? getComputedStyle(active).outlineStyle : null,
    };
  });
  expect(projectMetrics.checkedBg).toBe(TRANSPARENT);
  expect(projectMetrics.activeOutline).toBe("none");
  await page.keyboard.press("Escape");

  // 2. Conversation approval picker & model picker (EN).
  await page.locator(`#dx-recent-conversations [data-act=open-recent-chat][data-id="${session.id}"]`).click();
  const approvalBtn = page.locator("#dx-conversation [data-act=approval-picker]");
  await expect(approvalBtn).toBeVisible();
  await approvalBtn.click();

  const approvalMenu = page.locator("#dx-layers .dx-menu.dx-approval-menu");
  await expect(approvalMenu).toBeVisible();
  await expect(approvalMenu.locator(".dx-menu-heading")).toHaveText("Permissions");
  await expect(approvalMenu).not.toHaveAttribute("data-keyboard-nav", "true");

  const approvalMetrics = await approvalMenu.evaluate((el) => {
    const checked = el.querySelector<HTMLElement>('[aria-checked="true"]');
    const active = document.activeElement as HTMLElement | null;
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("button")];
    const descriptions = [...el.querySelectorAll<HTMLElement>(".dx-menu-description")];
    return {
      width: el.getBoundingClientRect().width,
      checkedBg: checked ? getComputedStyle(checked).backgroundColor : null,
      activeOutline: active ? getComputedStyle(active).outlineStyle : null,
      alignItems: buttons.map((b) => getComputedStyle(b).alignItems),
      descHeights: descriptions.map((d) => Math.round(d.getBoundingClientRect().height)),
    };
  });
  expect(approvalMetrics.width).toBeGreaterThanOrEqual(340);
  expect(approvalMetrics.checkedBg).toBe(TRANSPARENT);
  expect(approvalMetrics.activeOutline).toBe("none");
  expect(approvalMetrics.alignItems).toEqual(["center", "center", "center"]);
  // 12px/18px single line is ~18px; 2 wrapped lines would be ~36px.
  for (const h of approvalMetrics.descHeights) {
    expect(h).toBeLessThanOrEqual(22);
  }
  await info.attach("approval-menu-en", { body: await page.screenshot(), contentType: "image/png" });

  // Keyboard navigation enables data-keyboard-nav; pointer move clears it.
  await page.keyboard.press("ArrowDown");
  await expect(approvalMenu).toHaveAttribute("data-keyboard-nav", "true");
  const box = (await approvalMenu.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 40);
  await expect(approvalMenu).not.toHaveAttribute("data-keyboard-nav", "true");

  // Select "Approve for me" and verify the conversation button does not truncate the label.
  await approvalMenu.getByRole("menuitemradio", { name: /Approve for me/ }).click();
  await expect(approvalBtn).toContainText("Approve for me");
  const approvalBtnFit = await approvalBtn.locator(".dx-ellipsis").evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(approvalBtnFit.scrollWidth).toBeLessThanOrEqual(approvalBtnFit.clientWidth + 1);

  // Model picker: heading "Model", transparent selected fill.
  const modelBtn = page.locator("#dx-conversation [data-act=model-picker]");
  await modelBtn.click();
  const modelMenu = page.locator("#dx-layers .dx-menu");
  await expect(modelMenu).toBeVisible();
  await expect(modelMenu.locator(".dx-menu-heading")).toHaveText("Model");
  const modelCheckedBg = await modelMenu.locator('[aria-checked="true"]').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(modelCheckedBg).toBe(TRANSPARENT);
  await page.keyboard.press("Escape");

  // Switch to Chinese and verify single-line Chinese descriptions & headings.
  await page.locator("#dx-sidebar [data-act=settings]").click();
  await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "zh");
  await page.locator(`#dx-recent-conversations [data-act=open-recent-chat][data-id="${session.id}"]`).click();
  await page.locator("#dx-conversation [data-act=approval-picker]").click();
  await expect(approvalMenu.locator(".dx-menu-heading")).toHaveText("权限模式");
  const zhDescHeights = await approvalMenu
    .locator(".dx-menu-description")
    .evaluateAll((els) => els.map((d) => Math.round(d.getBoundingClientRect().height)));
  for (const h of zhDescHeights) {
    expect(h).toBeLessThanOrEqual(22);
  }
  await info.attach("approval-menu-zh", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");
});

test("image model/style popovers and Local NewPopover use clean selected and pointer-focus states", async ({ page }, info) => {
  test.setTimeout(60_000);
  await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it", exact: true }).click();

  // 1. Local NewPopover: mouse open should not draw a focus ring; ArrowRight activates keyboard nav.
  await page.locator("#dx-sidebar [data-act=local]").click();
  await page.locator(".dx-local-page [data-act=new-file]").click();
  const newPopover = page.locator("#dx-new-popover");
  await expect(newPopover).toBeVisible();
  await expect(newPopover).not.toHaveAttribute("data-keyboard-nav", "true");
  const newPopoverOutline = await newPopover.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return active ? getComputedStyle(active).outlineStyle : null;
  });
  expect(newPopoverOutline).toBe("none");
  await page.keyboard.press("ArrowRight");
  await expect(newPopover).toHaveAttribute("data-keyboard-nav", "true");
  await page.keyboard.press("Escape");

  // 2. Image composer Model & Style popovers: 420px wide, transparent selected background, single-line details.
  await page.locator("#dx-sidebar [data-act=new-conversation]").click();
  await page.locator('[data-act=create-local][data-id=png]').first().click();
  const modelTrigger = page.locator(".shell-ig-tool--model");
  await expect(modelTrigger).toBeVisible();
  await modelTrigger.click();
  const popover = page.locator(".shell-ig-popover");
  await expect(popover).toBeVisible();
  const imgModelMetrics = await popover.evaluate((el) => {
    const selected = el.querySelector<HTMLElement>(".shell-ig-list > button.is-selected");
    const details = [...el.querySelectorAll<HTMLElement>(".shell-ig-list small")];
    return {
      width: Math.round(el.getBoundingClientRect().width),
      selectedBg: selected ? getComputedStyle(selected).backgroundColor : null,
      selectedBorder: selected ? getComputedStyle(selected).borderTopColor : null,
      detailHeights: details.map((d) => Math.round(d.getBoundingClientRect().height)),
    };
  });
  expect(imgModelMetrics.width).toBeGreaterThanOrEqual(418);
  expect(imgModelMetrics.selectedBg).toBe(TRANSPARENT);
  expect(imgModelMetrics.selectedBorder).toBe(TRANSPARENT);
  for (const h of imgModelMetrics.detailHeights) {
    expect(h).toBeLessThanOrEqual(22);
  }
  await info.attach("image-model-popover", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");

  const styleTrigger = page.locator(".shell-ig-tool--style");
  await styleTrigger.click();
  await expect(popover).toBeVisible();
  const imgStyleMetrics = await popover.evaluate((el) => {
    const selected = el.querySelector<HTMLElement>(".shell-ig-list > button.is-selected");
    const details = [...el.querySelectorAll<HTMLElement>(".shell-ig-list small")];
    return {
      width: Math.round(el.getBoundingClientRect().width),
      selectedBg: selected ? getComputedStyle(selected).backgroundColor : null,
      detailHeights: details.map((d) => Math.round(d.getBoundingClientRect().height)),
    };
  });
  expect(imgStyleMetrics.width).toBeGreaterThanOrEqual(418);
  expect(imgStyleMetrics.selectedBg).toBe(TRANSPARENT);
  for (const h of imgStyleMetrics.detailHeights) {
    expect(h).toBeLessThanOrEqual(22);
  }
});
