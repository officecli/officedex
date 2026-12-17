import { chooseWorkspaceValue } from "../support/workspace-choice";
import { expect, test, type Page } from "@playwright/test";
import { open } from "../ui-audit-helpers";

const session = { session: "S3" };
const act = (page: Page, name: string, id?: string) =>
  page.locator(`[data-act="${name}"]${id === undefined ? "" : `[data-id="${id}"]`}`);
const draft = (page: Page) => page.locator(".dx-home [data-draft]");
const rows = (page: Page) => page.locator("#dx-local-results [data-act=open-local]");
test.afterEach(async ({ page }, info) => {
  await info.attach("workspace", { body: await page.screenshot(), contentType: "image/png" });
});
for (const combo of ["C1", "C2"] as const) {
  test(`${combo} Home aligns the composer, quick starts and recent rows`, async ({ page }) => {
    await open(page, combo, session);
    await expect(draft(page)).toBeVisible();
    const quick = page.locator(".dx-quick-new");
    await expect(quick.locator("button")).toHaveCount(4);
    const table = page.locator(".dx-home-recent");
    await expect(table.locator("tbody tr")).toHaveCount(8);
    const home = await page.locator(".dx-home").boundingBox();
    for (const target of [draft(page), quick, table]) {
      const box = await target.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(home!.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(home!.x + home!.width + 1);
    }
  });
}
test("Home headings follow the workspace language", async ({ page }) => {
  await open(page, "C1", session);
  const title = await page.locator(".dx-home h1").innerText();
  await page.locator('#dx-sidebar [data-act="settings"]').click();
  await chooseWorkspaceValue(page.locator('[data-pref="language"]'), "zh");
  await act(page, "home").click();
  await expect(page.locator(".dx-home h1")).not.toHaveText(title);
  await expect(page.locator(".dx-home h1")).toHaveText(/\p{Script=Han}/u);
});
test("starter workflows fold inline on Home without docking a sidebar toggle", async ({ page }) => {
  await open(page, "C1", session);
  const highlights = page.locator("#dx-feature-highlights");
  await expect(highlights.locator(".dx-highlight")).toHaveCount(4);
  await act(page, "hide-features").click();
  await expect(highlights).toHaveAttribute("data-collapsed", "true");
  await expect(highlights.locator(".dx-highlight")).toHaveCount(0);
  await expect(page.locator("#dx-features-toggle")).toHaveCount(0);
  await act(page, "toggle-features").click();
  await expect(highlights).toHaveAttribute("data-collapsed", "false");
  await expect(highlights.locator(".dx-highlight")).toHaveCount(4);
});
test("clicking starter workflow cards fills inline tokens and preserves custom drafts", async ({ page }) => {
  await open(page, "C1", session);
  const input = draft(page);
  await page.locator('[data-act="workflow-card"][data-id="research-report"]').click();
  await expect(input.locator('[data-token-kind="skill"][data-skill="research-report"]')).toHaveCount(1);
  await expect(input).toContainText("[topic or competitors]");

  // Switching cards before manual edits replaces the untouched starter cleanly.
  await page.locator('[data-act="workflow-card"][data-id="doc-to-deck"]').click();
  await expect(input.locator('[data-token-kind="skill"][data-skill="research-report"]')).toHaveCount(0);
  await expect(input.locator('[data-token-kind="skill"][data-skill="doc-to-deck"]')).toHaveCount(1);
  await expect(input).toContainText("[@source document or notes]");

  // Replacing the selected placeholder with custom text preserves it when adding another skill.
  await page.keyboard.type("Q4 launch notes");
  await expect(input).toContainText("Q4 launch notes");
  await page.locator('[data-act="workflow-card"][data-id="sheet-data-analysis"]').click();
  await expect(input.locator('[data-token-kind="skill"][data-skill="sheet-data-analysis"]')).toHaveCount(1);
  await expect(input).toContainText("Q4 launch notes");
});
test("project conversations show the running task and the long Chinese title", async ({ page }) => {
  await open(page, "C1", session);
  await expect(act(page, "open-chat", "task-working")).toContainText("Draft the launch checklist");
  await act(page, "toggle-project", "folder-long").click();
  await expect(act(page, "open-chat", "task-done")).toContainText("二〇二六");
  await act(page, "open-chat", "task-working").click();
  await expect(page.locator("#dx-conversation")).toContainText("Add a launch checklist");
});
test("an empty workspace offers opening a file and no seeded conversations", async ({ page }) => {
  await open(page, "C1", { ...session, params: { workspace: "empty" } });
  await expect(page.locator(".dx-home .dx-empty")).toBeVisible();
  await expect(page.locator(".dx-home [data-act=open-picker]")).toBeVisible();
  await expect(act(page, "open-chat")).toHaveCount(0);
});
test("quick start creates a local document while retaining the home draft", async ({ page }) => {
  await open(page, "C1", session);
  await draft(page).fill("an unsent brief");
  await act(page, "create-local", "docx").click();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "editor");
  await act(page, "home").click();
  await expect(draft(page)).toHaveText("an unsent brief");
});
test("multiline drafts stay editable at narrow and wide widths", async ({ page }) => {
  await open(page, "C2", session);
  const message = Array.from({ length: 30 }, (_, i) => `a longer draft line ${i}`).join("\n");
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await draft(page).fill(message);
    await expect(draft(page).locator("p")).toHaveText(message.split("\n"));
    const box = await draft(page).boundingBox();
    expect(box!.height).toBeLessThan(400);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  }
});
test("a long project selection retains its full name and its own draft", async ({ page }) => {
  await open(page, "C2", session);
  const picker = act(page, "home-project-picker");
  await picker.click();
  await page.getByRole("menuitemradio", { name: /二〇二六/ }).click();
  await expect(picker).toHaveAttribute("title", /风险预案/);
  await draft(page).fill("project draft");
  await picker.click();
  await page.getByRole("menuitemradio", { name: /no project/i }).click();
  await expect(draft(page)).toBeEmpty();
  await picker.click();
  await page.getByRole("menuitemradio", { name: /二〇二六/ }).click();
  await expect(draft(page)).toHaveText("project draft");
});
test("the model picker and task context belong to the active composer", async ({ page }) => {
  await open(page, "C1", session);
  await page.locator(".dx-home [data-act=model-picker]").click();
  await expect(page.locator(".dx-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".dx-home [data-act=context]").click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
test("adding a workspace file to the draft leaves a removable reference", async ({ page }) => {
  await open(page, "C1", session);
  await draft(page).pressSequentially("@MO");
  await page.getByRole("option").first().click();
  const mention = draft(page).locator("[data-mention]");
  await expect(mention).toBeVisible();
  await expect(mention).toHaveAttribute("contenteditable", "false");
  await draft(page).press("Backspace");
  await expect(mention).toHaveCount(0);
  await expect(draft(page)).toHaveText("");
});
test("send becomes available only after a draft has content", async ({ page }) => {
  await open(page, "C1", session);
  const send = page.locator(".dx-home [data-act=send]");
  await expect(send).toBeDisabled();
  await draft(page).fill("ready");
  await expect(send).toBeEnabled();
});
test("compact Home gives the composer room when the sidebar opens", async ({ page }) => {
  await open(page, "C2", session);
  await act(page, "toggle-sidebar").click();
  const sidebar = await page.locator("#dx-sidebar").boundingBox();
  await expect.poll(async () => (await draft(page).boundingBox())!.x).toBeGreaterThanOrEqual(sidebar!.x + sidebar!.width);
});
for (const layout of ["list", "grid"]) {
  test(`local ${layout} presents all folders with usable sort and view controls`, async ({ page }) => {
    await open(page, "C3", session);
    await act(page, "local-layout", layout).click();
    await expect(act(page, "local-layout", layout)).toHaveAttribute("aria-pressed", "true");
    await chooseWorkspaceValue(page.locator("[data-local-sort]"), "name");
    await expect(act(page, "local-folder", "folder-empty")).toBeVisible();
    await expect(rows(page)).toHaveCount(53);
  });
}
test("favoriting a recent file is reflected when its menu is reopened", async ({ page }) => {
  await open(page, "C1", session);
  await page.getByRole("button", { name: "Got it" }).click();
  const fileId = await page.locator(".dx-home [data-act=file-menu]").first().getAttribute("data-id");
  const btn = page.locator(`.dx-home [data-act=file-menu][data-id="${fileId}"]`);
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  const choice = page.getByRole("menuitem", { name: /favorite/i });
  const label = await choice.innerText();
  await choice.click();
  await btn.click();
  await expect(choice).not.toHaveText(label);
});
test("compact navigation reaches the local file table", async ({ page }) => {
  await open(page, "C2", session);
  await act(page, "toggle-sidebar").click();
  await act(page, "local").click();
  await expect(rows(page).first()).toBeVisible();
});
test("empty library, empty folder and no search match have distinct recovery actions", async ({ page }) => {
  await open(page, "C1", { ...session, params: { workspace: "empty" } });
  await expect(page.locator(".dx-home .dx-empty [data-act=open-picker]")).toBeVisible();
  await open(page, "C3", session);
  await act(page, "local-folder", "folder-empty").click();
  await expect(page.locator("#dx-local-results [data-act=open-picker]")).toBeVisible();
  await page.locator("[data-local-search]").fill("missing xyz");
  await expect(act(page, "local-clear")).toBeVisible();
});
test("long CJK and Latin names allow access to file options", async ({ page }) => {
  await open(page, "C3", session);
  await page.getByRole("button", { name: "Got it" }).click();
  await act(page, "local-folder", "folder-long").click();
  for (const id of ["file-long-cn", "file-long-en"]) {
    await page.locator(`#dx-local-results [data-act=file-menu][data-id=${id}]`).click();
    await expect(page.getByRole("menuitem", { name: "Details" })).toBeVisible();
    await page.keyboard.press("Escape");
  }
});
test("narrow and wide local tables retain visible name and action columns", async ({ page }) => {
  await open(page, "C3", session);
  await act(page, "local-folder", "folder-launch").click();
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const row = rows(page).first();
    await row.scrollIntoViewIfNeeded();
    await expect(row.locator("td").first()).toBeInViewport({ ratio: 1 });
    const action = row.locator('[data-act="file-menu"]');
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport();
    const box = (await action.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
});
test("recent and local rows open the same file identity", async ({ page }) => {
  await open(page, "C1", session);
  const row = page.locator(".dx-home tr[data-act=open-local]").first();
  const id = await row.getAttribute("data-id");
  await row.press("Enter");
  await expect(act(page, "open-tab", id!)).toHaveAttribute("aria-selected", "true");
  await act(page, "local").click();
  await page.locator(`#dx-local-results [data-act=open-local][data-id="${id}"]`).press("Enter");
  await expect(act(page, "open-tab", id!)).toHaveCount(1);
});
test("keyboard file actions expose the favorite choice without activating the row", async ({ page }) => {
  await open(page, "C3", session);
  await act(page, "local-folder", "folder-launch").click();
  await page.locator("#dx-local-results [data-act=file-menu]").first().press("Enter");
  await expect(page.getByRole("menuitem", { name: /favorite/i })).toBeVisible();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "local");
});
test("long conversation labels keep their management control at a narrow width", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 700 });
  await open(page, "C1", session);
  await act(page, "toggle-project", "folder-long").click();
  const row = act(page, "open-chat", "task-done");
  await row.hover();
  await act(page, "chat-menu", "task-done").click();
  await expect(page.getByRole("menu")).toBeVisible();
});
test("the project tree opens a conversation without changing the file library", async ({ page }) => {
  await open(page, "C1", session);
  await act(page, "open-chat", "task-working").click();
  await expect(page.locator("#dx-conversation")).toBeVisible();
  await act(page, "local").click();
  await act(page, "local-folder", "folder-bulk").click();
  await expect(rows(page)).toHaveCount(45);
});
