import type { Page } from "@playwright/test";
import type { ElectronApplication } from "playwright";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentTask } from "../packages/contracts/src/uiPort";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { openNativeFile } from "./support/v2-generation";
import { applyReview, editingModel, fixture, journal, officeXml, realEditor, sendEditorPrompt } from "./support/v2-editing";

test("a Local Word edit queue survives a desktop restart and waits for explicit send", async ({ userData }, info) => {
  test.setTimeout(90_000);
  const source = path.join(path.dirname(userData), "Queue restart.docx");
  await copyFile(fixture("qa27/approved.docx"), source);
  const original = await readFile(source);
  const parked = "Replace the first paragraph with Stale edit.";
  const queuedFirst = "Replace the first paragraph with a note for later.";
  const queuedSecond = "Replace the second paragraph with a draft.";
  const queuedEdit = "Replace the second paragraph with Confirmed after restart.";
  const queue = (page: Page) => page.getByRole("list", { name: "Queued messages", exact: true });
  const row = (page: Page, text: string) => queue(page).getByRole("listitem").filter({ hasText: text });
  const current = async (app: ElectronApplication) => {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await expect(page.locator("#dx-sidebar")).toBeVisible();
    return { page, request: requestDesktopHost(page) };
  };
  let app: ElectronApplication | undefined = await launchDesktop(userData);
  let model: Awaited<ReturnType<typeof editingModel>> | undefined;
  const releaseReview = Promise.withResolvers<void>();
  try {
    let { page, request } = await current(app);
    const file = await openNativeFile(app, request, source);
    await realEditor(page, file.name, "document");
    const prompts: string[] = [];
    model = await editingModel(request, async messages => {
      const last = messages.at(-1);
      if (last?.role !== "user") return;
      const prompt = String(last.content);
      if (prompt !== parked && prompt !== queuedEdit) return;
      prompts.push(prompt);
      if (prompt === parked) await releaseReview.promise;
      return prompt === queuedEdit
        ? { name: "word_replaceExact", args: { find: "Delta unchanged.", text: "Confirmed after restart." } }
        : { name: "word_replaceExact", args: { find: "Gamma approved.", text: "Stale edit." } };
    });

    await sendEditorPrompt(page, parked, { approvalMode: "Ask for approval" });
    const gate = () => page.locator('[data-approval="editApproval"]:visible').filter({ hasText: `Apply this edit to ${file.name}?` });
    // Queue both follow-ups before the approval prompt takes over the input.
    const composer = page.locator('.dx-dex-panel textarea[data-draft="dex"]');
    await expect(page.locator('.dx-dex-panel [data-act="task-stop"]')).toBeVisible();
    for (const prompt of [queuedFirst, queuedSecond]) {
      await composer.fill(prompt);
      await composer.press("ControlOrMeta+Enter");
      await expect(composer).toHaveValue("");
    }
    await expect(queue(page).getByRole("listitem")).toHaveText([queuedFirst, queuedSecond]);
    releaseReview.resolve();
    await expect(gate()).toBeVisible({ timeout: 15_000 });
    await row(page, queuedSecond).getByRole("button", { name: "Edit queued message" }).click();
    const editor = queue(page).getByRole("textbox", { name: "Edit queued message" });
    await editor.fill(queuedEdit);
    await editor.press("Enter");
    const move = row(page, queuedEdit).getByRole("button", { name: "Move message up" });
    await expect(move).toBeEnabled();
    expect(await queue(page).evaluate(list => list.scrollWidth)).toBe(await queue(page).evaluate(list => list.clientWidth));
    await move.click();
    const sessionId = (await journal(userData)).find(event => event.type === "user.message")!.sessionId;
    const projection = () => request<AgentTask>("GET", `/v1/sessions/${sessionId}/projection`);
    await expect.poll(async () => (await projection()).queued?.map(message => message.text)).toEqual([queuedEdit, queuedFirst]);
    const parkedId = (await projection()).id;

    await app.close();
    app = undefined;
    app = await launchDesktop(userData);
    ({ page, request } = await current(app));
    const notice = page.getByRole("button", { name: "Got it", exact: true });
    if (await notice.isVisible()) await notice.click();
    await openNativeFile(app, request, source);
    await realEditor(page, file.name, "document");
    const panel = page.locator(".dx-dex-panel");
    if (!await panel.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
    await expect(queue(page).getByRole("listitem")).toHaveText([queuedEdit, queuedFirst]);
    expect((await projection()).id).toBe(parkedId);
    expect(prompts).toEqual([parked]);
    expect(await readFile(source)).toEqual(original);
    await expect(row(page, queuedEdit).getByRole("button", { name: "Send now" })).toBeDisabled();

    await gate().getByRole("button", { name: "Don't allow", exact: true }).click();
    await expect.poll(async () => (await projection()).outcome).toBe("rejected");
    expect(prompts).toEqual([parked]);
    await row(page, queuedEdit).getByRole("button", { name: "Send now" }).click();
    await applyReview(page, file.name, async () => {
      expect(await readFile(source)).toEqual(original);
      expect((await journal(userData)).filter(event => event.type === "client_tool.requested")).toEqual([]);
    });
    await expect.poll(async () => (await projection()).outcome, { timeout: 15_000 }).toBe("completed");
    const saved = officeXml(await readFile(source), /^word\/document\.xml$/);
    expect(saved).toContain("Confirmed after restart.");
    expect(saved).toContain("Gamma approved.");
    expect(saved).not.toContain("Stale edit.");
    expect(prompts).toEqual([parked, queuedEdit]);
    await expect(queue(page).getByRole("listitem")).toHaveText([queuedFirst]);
    const writes = (await journal(userData)).filter(event => event.type === "client_tool.requested");
    expect(writes).toEqual([expect.objectContaining({
      sessionId, payload: expect.objectContaining({ fileId: file.id, name: "word.replaceExact" }),
    })]);
    expect(model.errors).toEqual([]);
  } finally {
    releaseReview.resolve();
    try {
      await info.attach("host-journal.json", { body: JSON.stringify(await journal(userData)), contentType: "application/json" });
    } finally {
      await app?.close();
      await model?.close();
    }
  }
});
