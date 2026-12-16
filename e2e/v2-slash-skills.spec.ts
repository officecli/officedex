import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, test } from "./support/v2-desktop";
import { configureLiveGeneration } from "./support/v2-generation";

test("clicking outside slash skills dismisses the menu and preserves the draft", async ({ page, openFixture }) => {
  const notice = page.getByRole("button", { name: "Got it", exact: true });
  await page.addLocatorHandler(notice, () => notice.click());
  const file = await openFixture("qa24/visible.docx");
  const input = page.getByLabel("Message Dex about this document");
  if (!await input.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
  const menu = page.locator(".dx-skill-command-menu");
  await input.click();
  await input.fill("/");
  await expect(menu).toBeVisible();
  await input.click();
  await expect(menu).toBeHidden();
  await expect(input).toHaveText("/");

  await input.press("End");
  await input.pressSequentially("aippt");
  await expect(menu.getByRole("option").first()).toBeVisible();
  const editor = page.frameLocator(`iframe[title="${file.name}"]`);
  await editor.locator('html[data-ready="document"]').click();
  await expect(menu).toBeHidden();
  await expect(input).toHaveText("/aippt");
});

test("slash skills are selectable together and reach the model only on send", async ({ page, userData, hostRequest, openFixture }) => {
  const messages: string[] = [];
  const notice = page.getByRole("button", { name: "Got it", exact: true });
  await page.addLocatorHandler(notice, () => notice.click());
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    messages.push(JSON.stringify(body.messages));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Skills received" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, apiKey: "local-test" });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    const dir = path.join(userData, "skills", "review-demo");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: review-demo\ndescription: Review a document\n---\nRead the document and return marker review-77421.");
    const home = page.locator(".dx-home-composer");
    const input = home.locator("[data-draft]");
    const pick = async (name: string) => {
      await input.click();
      await input.press("End");
      await input.pressSequentially(`/${name}`);
      await page.locator(`[data-act="agent-skill-select"][data-id="${name}"]`).click();
      await expect(home.locator(`[data-skill="${name}"]`)).toBeVisible();
    };
    await pick("review-demo");
    await pick("aippt-jssdk-design");
    await home.locator('[data-skill="review-demo"]').click();
    await input.press("Backspace");
    await expect(home.locator('[data-skill="review-demo"]')).toHaveCount(0);
    await pick("review-demo");
    expect(messages).toEqual([]);
    await expect(home.locator('[data-skill="aippt-jssdk-design"]')).toBeVisible();
    await expect(home.locator('[data-skill="review-demo"]')).toBeVisible();
    const posted = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
    await home.locator("[data-act=send]").click();
    expect((await posted).postDataJSON().skillNames).toEqual(["aippt-jssdk-design", "review-demo"]);
    await expect.poll(() => messages.some(text => text.includes("review-77421") && text.includes("aippt-jssdk-design"))).toBe(true);
    await expect(page.getByText("Skills received", { exact: true }).first()).toBeVisible();
    const file = await openFixture("qa24/visible.docx");
    const docInput = page.getByLabel("Message Dex about this document");
    if (!await docInput.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
    await docInput.fill("/review-demo");
    await page.locator('[data-act="agent-skill-select"][data-id="review-demo"]').click();
    const docTurn = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
    await docInput.press("Enter");
    expect((await docTurn).postDataJSON()).toMatchObject({ mentions: [file.id], skillNames: ["review-demo"] });
    await expect.poll(() => messages.some(text => text.includes(file.name) && text.includes("review-77421"))).toBe(true);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("a PPT template and two skills travel in the same desktop generation request", async ({ page, userData }) => {
  const id = "tpl-quarterly";
  const directory = path.join(userData, "v2", "pptx-templates", id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "template.json"), JSON.stringify({ id, name: "Quarterly review",
    status: "ready", version: 1, pageCount: 3, createdAt: new Date().toISOString(), warnings: [] }));
  await page.reload();
  const input = page.locator(".dx-home-composer [data-draft]");
  await input.fill("/Quarter");
  await page.getByRole("option", { name: /Quarterly review/ }).click();
  for (const skill of ["aippt-jssdk-design", "aippt-jssdk-animation"]) {
    await input.press("End");
    await input.pressSequentially(`/${skill}`);
    await page.locator(`[data-act="agent-skill-select"][data-id="${skill}"]`).click();
  }
  await input.pressSequentially("Create a quarterly deck");
  const posted = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
  await input.press("Enter");
  expect((await posted).postDataJSON()).toMatchObject({
    text: "/aippt-jssdk-design /aippt-jssdk-animation Create a quarterly deck",
    generation: { kind: "pptx", templateId: id },
    skillNames: ["aippt-jssdk-design", "aippt-jssdk-animation"],
  });
});

test("a real model asks for the missing document when sent only a review skill", async ({ page, userData, hostRequest }) => {
  test.skip(!process.env.OFFICEDEX_P208_BYOK_ENV, "Requires the designated live test provider.");
  await configureLiveGeneration(hostRequest);
  const dir = path.join(userData, "skills", "review-document");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), "---\nname: review-document\ndescription: Review the supplied document\n---\nReview the document for inconsistencies. When no document was provided, ask exactly: Which document should I review?");
  await page.reload();
  const home = page.locator(".dx-home-composer");
  const input = home.locator("[data-draft]");
  await input.fill("/review-document");
  await page.getByRole("option", { name: /review-document/ }).click();
  const posted = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
  await home.locator("[data-act=send]").click();
  const id = new URL((await posted).url()).pathname.split("/")[3];
  await expect.poll(async () => {
    const journal = await readFile(path.join(userData, "v2", "sessions", id, "session.v1.jsonl"), "utf8");
    return journal.trim().split("\n").map(line => JSON.parse(line)).find(event => event.type === "turn.end")?.payload;
  }, { timeout: 90_000 }).toMatchObject({ outcome: "completed" });
  await expect(page.getByText("Which document should I review?", { exact: true }).first()).toBeVisible({ timeout: 90_000 });
});
