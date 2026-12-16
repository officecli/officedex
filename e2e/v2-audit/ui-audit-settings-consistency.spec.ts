import { expect as baseExpect, test, type Locator, type Page } from "@playwright/test";
import { acknowledgeUsageNotice, open } from "../ui-audit-helpers";

test.use({ viewport: { width: 1280, height: 860 }, locale: "en-US" });
test.setTimeout(45_000);
const expect = baseExpect.configure({ timeout: 6000 });

const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/settings-ui-audit/${name}.png`, animations: "disabled" });
const nav = (page: Page, section: string) => page.locator(`.dx-settings-nav [data-id="${section}"]`);
async function start(page: Page, section: string, settingsAudit = "short") {
  await open(page, "C10", { session: "settings", params: { section, settingsAudit } });
  await acknowledgeUsageNotice(page);
}

async function type(locator: Locator, size: number, weight: number, line: number) {
  await expect(locator).toHaveCSS("font-size", `${size}px`);
  await expect(locator).toHaveCSS("font-weight", String(weight));
  await expect(locator).toHaveCSS("line-height", `${line}px`);
}

async function border(control: Locator, token: string) {
  const color = await control.evaluate((element, name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    element.parentElement!.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
  await expect(control).toHaveCSS("border-color", color);
  await expect(control).toHaveCSS("border-width", "1px");
}

async function focus(control: Locator) {
  await control.focus();
  await expect(control).toHaveCSS("outline-style", "none");
  await expect(control).toHaveCSS("box-shadow", "none");
  await border(control, "--dx-focus");
}

test("Add provider fits the protocol, aligns fields and uses localized validation", async ({ page }) => {
  await start(page, "models");
  await page.locator('[data-act="add-model"]').click();
  const modal = page.locator("#dx-modal.dx-provider-dialog");
  await expect(modal).toHaveCSS("width", "520px");
  await type(modal.locator(".dx-modal-head h2"), 16, 500, 24);
  const name = modal.locator("[name=providerName]");
  const protocol = modal.getByRole("combobox");
  const url = modal.locator("[name=endpoint]");
  const key = modal.locator("[name=key]");
  const labels = modal.locator(".dx-form-field > :is(span:not(.dx-setting-select),label), .dx-field-label");
  await expect(labels).toHaveCount(5);
  for (const label of await labels.all()) await type(label, 13, 500, 20);
  for (const field of [name, protocol, url, key, ...await modal.locator(".dx-form-actions button").all()]) {
    await type(field, 13, 400, 20);
    await expect(field).toHaveCSS("height", "36px");
    await expect(field).toHaveCSS("border-radius", "6px");
  }
  await border(url, "--dx-line");
  await url.hover();
  await border(url, "--dx-card-hover-line");
  await focus(url);
  await focus(name);
  const gaps = await modal.locator(".dx-form-field").evaluateAll(fields => fields.map(field =>
    field.children[1].getBoundingClientRect().top - field.children[0].getBoundingClientRect().bottom));
  expect(gaps).toEqual([6, 6, 6, 6]);
  await expect(modal.locator("input[type=search]")).toHaveCSS("height", "34px");
  const eye = modal.locator("[data-act=show-key]");
  const inputRect = (await key.boundingBox())!;
  const eyeRect = (await eye.boundingBox())!;
  expect([eyeRect.width, eyeRect.height, eyeRect.y - inputRect.y,
    inputRect.x + inputRect.width - eyeRect.x - eyeRect.width]).toEqual([32, 32, 2, 2]);
  await shot(page, "add-provider");
  await focus(protocol);
  await expect(protocol.locator('svg[data-brand="openai"]')).toBeVisible();
  expect(await protocol.locator(".dx-ellipsis").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await protocol.click();
  const options = modal.getByRole("option");
  await expect(options).toHaveText(["OpenAI Chat Completions", "OpenAI Responses", "Anthropic Messages"]);
  for (const [i, brand] of ["openai", "openai", "claude"].entries()) {
    await type(options.nth(i), 13, 400, 20);
    await expect(options.nth(i).locator(`.dx-menu-leading svg[data-brand="${brand}"]`)).toBeVisible();
  }
  await shot(page, "protocol-dropdown");
  await options.last().click();
  await expect(protocol.locator('svg[data-brand="claude"]')).toBeVisible();
  await expect(modal.locator("form")).toHaveJSProperty("noValidate", true);
  const save = modal.locator("button[type=submit]");
  await save.click();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.fill("Example");
  await url.fill("invalid-url");
  await save.click();
  await expect(modal.locator(".dx-error")).toContainText("https://");
  await border(url, "--dx-error");
  await url.fill("https://example.com");
  await save.click();
  await expect(key).toHaveAttribute("aria-invalid", "true");
  await key.fill("fixture-only");
  await name.focus();
  await expect(modal.locator("input[type=checkbox]").first()).toHaveCSS("width", "16px");
  await save.click();
  await expect(modal.locator(".dx-error")).toContainText("at least one model");
  await modal.locator("[data-act=manual-model]").click();
  await expect(modal.locator(".dx-row > input")).toHaveCSS("height", "32px");
  await page.setViewportSize({ width: 480, height: 840 });
  expect(await protocol.evaluate(node => node.getBoundingClientRect().top >
    document.querySelector('[name="providerName"]')!.getBoundingClientRect().bottom)).toBe(true);
  expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

for (const catalog of ["short", "long"]) {
  test(`model brands in Settings and Composer (${catalog} catalog)`, async ({ page }) => {
    await start(page, "models", catalog);
    await expect(page.locator(".dx-primary[data-act=add-model]")).toBeVisible();
    const row = page.locator(".dx-setting-row.dx-provider-default");
    await type(row.locator(":scope > .dx-grow"), 14, 500, 22);
    await expect(page.locator(".dx-provider-mark svg[data-brand]")).toHaveCount(2);
    await expect(page.locator('[data-id=official] .dx-provider-mark svg[data-brand=officedex]')).toBeVisible();
    const trigger = row.locator("[data-act=default-model]");
    await expect(trigger).toHaveCSS("height", "36px");
    await type(trigger, 13, 400, 20);
    if (catalog === "short") await shot(page, "models");
    for (const button of [trigger, page.locator('[data-act="model-picker"]:visible').first()]) {
      await expect(button.locator("svg[data-brand=openai]")).toBeVisible();
      await button.click();
      const choices = page.locator(catalog === "short" ? ".dx-model-menu [role=menuitemradio]" : ".dx-model-choices button");
      await expect(choices.locator("svg[data-brand]")).toHaveCount(catalog === "short" ? 4 : 9);
      await expect(choices.nth(1).locator("svg[data-brand=claude]")).toBeVisible();
      await expect(choices.nth(2).locator("svg[data-brand=gemini]")).toBeVisible();
      if (button !== trigger) await shot(page, `composer-${catalog}`);
      await page.keyboard.press("Escape");
      await expect(choices).toHaveCount(0);
      if (button === trigger) await page.locator("[data-act=home]").click();
    }
  });
}

test("all eight sections, account cards and single-layer report flow", async ({ page }) => {
  await start(page, "general");
  const body = page.locator(".dx-settings-content");
  await type(page.locator(".dx-page-inner--settings h1"), 20, 500, 28);
  for (const section of ["general", "files", "models", "permissions", "notifications", "account", "license", "about"]) {
    await nav(page, section).click();
    await expect(nav(page, section)).toHaveClass(/dx-selected/);
    await type(nav(page, section), 13, 500, 20);
    await type(body.locator("h2").first(), 16, 500, 24);
    await expect(body.locator("[data-act=shortcuts]")).toHaveCount(section === "general" ? 1 : 0);
    if (section === "general") {
      await type(body.locator(".dx-setting-row .dx-grow p").first(), 13, 400, 20);
      await type(body.getByRole("combobox").first(), 13, 400, 20);
      await shot(page, "general");
    }
    if (section === "license" || section === "account") {
      await type(body.locator(".dx-plan-card h3"), 14, 500, 22);
      await type(body.locator(".dx-plan-card p").first(), 13, 400, 20);
      if (section === "account") await type(body.locator(".dx-profile-card h3"), 14, 500, 22);
      await shot(page, section);
    }
  }
  await type(body.locator(".dx-about-product strong"), 14, 500, 22);
  await body.locator("[data-act=diagnostics]").click();
  const modal = page.locator("#dx-modal");
  const original = await modal.elementHandle();
  await type(modal.locator(".dx-modal-head h2"), 16, 500, 24);
  await expect(modal.locator(".dx-table-wrap tbody tr")).toHaveCount(1);
  await expect(modal.locator(".od-button,.od-table")).toHaveCount(0);
  await modal.getByRole("button", { name: /show history/i }).click();
  await expect(modal.locator(".shell-settings-runtime-run [data-tooltip]")).toHaveCount(4);
  const workflow = modal.locator(".shell-settings-runtime-run strong").first();
  await workflow.focus();
  await expect(workflow).toHaveAccessibleDescription("run-test-id");
  await modal.locator("h2").click();
  await type(modal.locator("th").first(), 12, 400, 18);
  await shot(page, "diagnostics");
  await modal.locator(".dx-btn[data-act=report-issue]").click();
  await expect(modal.locator("form[data-form=report-issue]")).toBeVisible();
  expect(await original!.evaluate(el => el === document.querySelector("#dx-modal"))).toBe(true);
  await expect(page.locator("dialog[open]")).toHaveCount(1);
  await expect(page.locator(".od-dialog-mask")).toHaveCount(0);
  await focus(modal.locator("textarea"));
  await shot(page, "report-issue");
  await modal.locator(".dx-form-actions button").first().click();
  await expect(modal.locator(".shell-settings-runtime-run")).toBeVisible();
});

test("full-screen account cover retains focus and the Settings scale", async ({ page }) => {
  await start(page, "account", "");
  const opener = page.locator(".dx-plan-card :is([data-act=sign-in],[data-act=manage-account])");
  await opener.click();
  const cover = page.locator("dialog.shell-account");
  await expect(cover).toBeFocused();
  await type(cover.locator("h1"), 20, 500, 28);
  await type(cover.locator(".shell-account-subtitle"), 13, 400, 20);
  await type(cover.locator(".shell-account-copyright"), 12, 400, 18);
  await expect(cover.locator(".shell-account-actions button").first()).toBeVisible();
  for (const button of await cover.locator("button").all()) {
    await type(button, 13, 500, 20);
    await expect(button).toHaveCSS("height", "36px");
  }
  expect(await cover.locator("*").evaluateAll(nodes => nodes.filter(node =>
    ["10px", "11px", "18px"].includes(getComputedStyle(node).fontSize)).map(node => node.className))).toEqual([]);
  await shot(page, "account-page");
  await page.keyboard.press("Shift+Tab");
  await expect(cover.locator(".shell-account-back")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cover.locator("button:enabled").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("MCP list and form share Settings control styles", async ({ page }) => {
  await start(page, "permissions");
  await page.locator("[data-act=manage-mcps]").click();
  const mcp = page.locator(".dx-mcp");
  await type(mcp.locator("h1"), 20, 500, 28);
  await expect(mcp.locator("[data-server]")).toBeVisible();
  await type(mcp.locator(".dx-mcp-title").first(), 13, 400, 20);
  await shot(page, "mcp");
  await mcp.locator("[data-act=mcp-add]").click();
  await page.getByRole("menuitem").first().click();
  const form = mcp.locator(".dx-mcp-form");
  await type(form.locator("h1"), 20, 500, 28);
  for (const field of [form.locator("input").first(), form.getByRole("combobox")]) {
    await type(field, 13, 400, 20);
    await expect(field).toHaveCSS("height", "36px");
    await border(field, "--dx-line");
    await focus(field);
  }
  await expect(form.locator("[data-act=mcp-save]")).toHaveCSS("height", "36px");
  await shot(page, "mcp-form");
});
