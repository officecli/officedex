import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { test, expect } from "./support/v2-desktop";
import { applyReview, editingModel, editorTool, fixture, journal, officeXml, realEditor, selectApprovalMode } from "./support/v2-editing";

test("N27-01 original attachment prompt produces one saved original and Undo", async ({ page, app, hostRequest, userData }, info) => {
  const source = path.join(userData, "workspace", "OD27-attachment.docx");
  const document = "word/document.xml";
  const archive = unzipSync(await readFile(fixture("qa27/approved.docx")));
  archive[document] = strToU8(strFromU8(archive[document]).replace("Gamma approved.", "Gamma pending."));
  const before = Buffer.from(zipSync(archive));
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, before);
  const word = /^word\/document\.xml$/;
  const xml = async () => officeXml(await readFile(source), word);
  expect(await xml()).toContain("Gamma pending.");
  const model = await editingModel(hostRequest, messages => {
    if (messages.some(message => message.role === "tool")) return;
    return { name: "word_replaceExact", args: { find: "Gamma pending.", text: "Gamma approved." } };
  });
  try {
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, source);
    const home = page.locator(".dx-home-composer");
    await home.locator('[data-act="context"]').click();
    await page.locator('[data-act="add-picker"]').click();
    await expect(home.locator(".dx-reference-label")).toHaveText("OD27-attachment.docx");
    await selectApprovalMode(page, "Ask for approval", "home");
    await home.locator("[data-draft]").fill(await readFile(fixture("qa27/prompt.txt"), "utf8"));
    await home.getByRole("button", { name: "Send message" }).click();
    const card = page.locator(".dx-agent-run:visible").last();
    await applyReview(page, "OD27-attachment.docx", async () => {
      await expect(card).toHaveAttribute("data-status", "waiting");
      expect((await readFile(source)).equals(before)).toBe(true);
    });
    await expect(card).toHaveAttribute("data-status", "completed", { timeout: 20_000 });
    const result = card.locator(".dx-agent-result");
    await expect(result).toHaveCount(1);
    await expect(result).toContainText("OD27-attachment.docx");
    await expect(result).toContainText("Your approved changes have been applied.");
    expect(await xml()).toContain("Gamma approved.");
    expect(await xml()).toContain("Delta unchanged.");
    expect(await xml()).not.toContain("Gamma pending.");
    await page.screenshot({ path: info.outputPath("one-result.png") });
    await realEditor(page, "OD27-attachment.docx", "document");
    await card.getByRole("button", { name: "Review changes", exact: true }).click();
    const item = card.locator("[data-review-item]").filter({ hasText: "Gamma approved." });
    await expect(item).toContainText("Gamma pending.");
    await item.getByRole("button", { name: "Revert", exact: true }).click();
    await expect(item).toContainText("Reverted");
    await expect.poll(xml).toContain("Gamma pending.");
    expect(await xml()).toContain("Delta unchanged.");
    expect(await xml()).not.toContain("Gamma approved.");
    await expect(result).toHaveCount(1);
    await item.getByRole("button", { name: "Undo decision", exact: true }).click();
    await item.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(item).toContainText("Accepted");
    await expect(result).toContainText("Your approved changes have been applied.");
    await expect(card).toHaveAttribute("data-status", "completed");
    await expect.poll(xml).toContain("Gamma approved.");
    await result.click();
    await expect(page.getByRole("tab", { name: "OD27-attachment", exact: true })).toBeVisible();
    await expect(page.getByRole("tab").filter({ hasText: ".modified" })).toHaveCount(0);
    expect(await hostRequest("GET", "/v1/files")).toMatchObject([{ name: "OD27-attachment.docx", path: await realpath(source) }]);
    const events = await journal(userData);
    expect(events.filter(event => event.type === "artifact.changed")).toEqual([]);
    expect(events.filter(event => event.type === "user.message").some(event => event.payload.generation)).toBe(false);
    expect(events.filter(event => event.type === "client_tool.requested" && event.payload.name === "word.replaceExact")).toHaveLength(1);
    const original = await realEditor(page, "OD27-attachment.docx", "document");
    await expect.poll(() => editorTool(page, original.id, { tool: "word.readContext", args: {} }))
      .toMatchObject({ text: expect.stringContaining("Gamma approved.") });
    await expect(original.frame.locator("body")).toHaveJSProperty("inert", false);
    const reviewed = events.find(event => event.type === "turn.end" && event.payload.outcome === "completed")!;
    const itemId = await item.getAttribute("data-review-item");
    expect(itemId).toBeTruthy();
    const reviewRoute = `/v1/sessions/${reviewed.sessionId}/turns/${reviewed.payload.turnId}/review/${itemId}`;
    const accepted = await readFile(source);
    const draft = { tool: "word.replaceExact", args: { find: "Delta unchanged.", text: "Unpublished local edit." } } as const;
    expect(await editorTool(page, original.id, draft)).toMatchObject({ noChanges: false });
    await expect(hostRequest("POST", reviewRoute, { action: "undo" })).rejects.toThrow("409");
    expect((await readFile(source)).equals(accepted)).toBe(true);
    // Confirm the dirty working copy survived the refused Undo.
    expect(await editorTool(page, original.id, {
      tool: "word.replaceExact", args: { find: draft.args.text, text: draft.args.find },
    })).toMatchObject({ noChanges: false });
    expect(model.errors).toEqual([]);
  } finally {
    const events = await journal(userData);
    await info.attach("host-journal.json", { body: JSON.stringify(events, null, 2), contentType: "application/json" });
    await model.close();
  }
});
