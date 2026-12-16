import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test, type requestDesktopHost } from "./support/v2-desktop";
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
  await input.pressSequentially("grill");
  await expect(menu.getByRole("option").first()).toBeVisible();
  const editor = page.frameLocator(`iframe[title="${file.name}"]`);
  await editor.locator('html[data-ready="document"]').click();
  await expect(menu).toBeHidden();
  await expect(input).toHaveText("/grill");
});

const builtins = {
  "grill-me": "Clarify requirements one question at a time",
  "sheet-data-analysis": "Audit data and build an Excel report",
  "research-report": "Research competitors and industries with citations",
  "doc-to-deck": "Turn source documents into a PowerPoint deck",
};

type ChatRequest = {
  messages: { role: string; content: string; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
};

async function withLocalModel(page: Page, hostRequest: ReturnType<typeof requestDesktopHost>,
  respond: (body: ChatRequest) => { content: string } | { tool_calls: unknown[] }, run: () => Promise<void>) {
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const delta = respond(JSON.parse(Buffer.concat(chunks).toString()));
    const finish_reason = "tool_calls" in delta ? "tool_calls" : "stop";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, apiKey: "local-test" });
    await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
    await page.reload();
    await expect(page.getByRole("button", { name: /Choose model: .*fixture/i })).toBeVisible({ timeout: 5000 });
    await run();
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}

async function skillBody(name: string) {
  const file = await readFile(path.resolve("skills", name, "SKILL.md"), "utf8");
  return JSON.stringify(file.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim());
}

for (const name of Object.keys(builtins)) {
  test(`/${name} alone sends its full workflow`, async ({ page, hostRequest }) => {
    const requests: ChatRequest[] = [];
    await withLocalModel(page, hostRequest, body => {
      requests.push(body);
      return { content: body.tools?.length ? "Workflow received" : "Workflow discussion" };
    }, async () => {
      const home = page.locator(".dx-home-composer");
      await home.locator("[data-draft]").fill(`/${name}`);
      await page.getByRole("option", { name, exact: true }).click();
      const turn = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
      await home.locator("[data-act=send]").click();
      const sent = (await turn).postDataJSON();
      expect(sent.skillNames).toEqual([name]);
      expect(sent.generation).toBeUndefined();
      await expect(page.getByText("Workflow received", { exact: true }).first()).toBeVisible();
      const instructions = await skillBody(name);
      await expect.poll(() => requests.some(r => r.tools?.length &&
        r.messages.some(m => m.role === "user" && m.content.includes(instructions)))).toBe(true);
    });
  });
}

test("slash skills are selectable together and reach the model only on send", async ({ page, userData, hostRequest, openFixture }) => {
  const messages: string[] = [];
  const notice = page.getByRole("button", { name: "Got it", exact: true });
  await page.addLocatorHandler(notice, () => notice.click());
  await withLocalModel(page, hostRequest, body => {
    messages.push(body.messages.map(m => m.content).join("\n"));
    return { content: "Skills received" };
  }, async () => {
    const dir = path.join(userData, "skills", "review-demo");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: review-demo\ndescription: Review a document\n---\nRead the document and return marker review-77421.");
    const home = page.locator(".dx-home-composer");
    const input = home.locator("[data-draft]");
    await input.fill("/");
    const menu = page.locator(".dx-skill-command-menu");
    for (const [name, description] of Object.entries({ ...builtins, "review-demo": "Review a document" })) {
      await expect(menu.getByRole("option", { name, exact: true }).locator(".dx-slash-desc")).toHaveText(description);
    }
    await expect(menu.locator('[data-id^="aippt-jssdk-"]')).toHaveCount(0);
    await input.fill("/citations");
    await expect(menu.getByRole("option", { name: "research-report" })).toBeVisible();
    await input.fill("");
    const pick = async (name: string) => {
      await input.click();
      await input.press("End");
      await page.keyboard.insertText(`/${name}`);
      await page.locator(`[data-act="agent-skill-select"][data-id="${name}"]`).click();
      await expect(home.locator(`[data-skill="${name}"]`)).toBeVisible();
    };
    await pick("review-demo");
    for (const name of Object.keys(builtins)) await pick(name);
    await home.locator('[data-skill="review-demo"]').click();
    await input.press("Backspace");
    await expect(home.locator('[data-skill="review-demo"]')).toHaveCount(0);
    await pick("review-demo");
    expect(messages).toEqual([]);
    await expect(home.locator('[data-skill="grill-me"]')).toBeVisible();
    await expect(home.locator('[data-skill="review-demo"]')).toBeVisible();
    const posted = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
    await home.locator("[data-act=send]").click();
    expect((await posted).postDataJSON().skillNames).toEqual([...Object.keys(builtins), "review-demo"]);
    const instructions = await Promise.all(Object.keys(builtins).map(skillBody));
    await expect.poll(() => messages.some(text => text.includes("review-77421") && !text.includes("aippt-jssdk-") &&
      instructions.every(body => text.includes(body)))).toBe(true);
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
  });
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
  for (const skill of ["grill-me", "doc-to-deck"]) {
    await input.press("End");
    await input.pressSequentially(`/${skill}`);
    await page.locator(`[data-act="agent-skill-select"][data-id="${skill}"]`).click();
  }
  await input.pressSequentially("Create a quarterly deck");
  const posted = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
  await input.press("Enter");
  expect((await posted).postDataJSON()).toMatchObject({
    text: "/grill-me /doc-to-deck Create a quarterly deck",
    generation: { kind: "pptx", templateId: id },
    skillNames: ["grill-me", "doc-to-deck"],
  });
});

for (const multi of [false, true]) {
  test(`ask_question resumes chat with ${multi ? "a multi-select form and custom answer" : "one recommended choice"}`, async ({ page, hostRequest }, testInfo) => {
    const audience = { question: "Who is the audience?", options: [
      { label: "Leadership", description: "Focus on decisions", recommended: true }, { label: "Project team" },
    ] };
    const questions = multi ? [
      { question: "Which metrics?", is_multi_select: true, options: [{ label: "Revenue", recommended: true }, { label: "Cost" }] },
      audience,
    ] : [audience];
    const results: string[] = [];
    await withLocalModel(page, hostRequest, body => {
      const available = body.tools?.some(tool => tool.function.name === "ask_question");
      const result = body.messages.find(m => m.role === "tool" && m.tool_call_id === "clarify");
      if (result) results.push(result.content);
      const ask = available && !result;
      return ask ? { tool_calls: [{ index: 0, id: "clarify", type: "function",
        function: { name: "ask_question", arguments: JSON.stringify({ questions }) } }] } : { content: result ? "Decisions recorded." : "Discussion" };
    }, async () => {
      const input = page.locator(".dx-home-composer [data-draft]");
      await input.fill("Help me decide how to present this review.");
      await input.press("Enter");
      const form = page.locator('form[data-form="task-input"]');
      await expect(form).toBeVisible();
      const recommended = form.getByRole("button", { name: /Leadership/ });
      await expect(recommended.getByText("Recommended")).toBeVisible();
      if (multi) {
        const groups = form.getByRole("group");
        await expect(groups).toHaveCount(2);
        await expect(groups.first().locator("legend")).toHaveText("1. Which metrics?");
        await expect(groups.last().locator("legend")).toHaveText("2. Who is the audience?");
        const first = await groups.first().boundingBox();
        expect((await groups.last().boundingBox())!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
        const submit = form.getByRole("button", { name: "Continue" });
        for (const name of [/Revenue/, /Cost/]) {
          const choice = form.getByRole("button", { name });
          await choice.click();
          await expect(choice).toHaveAttribute("aria-pressed", "true");
        }
        await expect(submit).toBeDisabled();
        await groups.last().getByRole("textbox").fill("Regional partners");
        await expect(submit).toBeEnabled();
        expect(results).toEqual([]);
        await form.screenshot({ path: testInfo.outputPath("questions.png") });
        await submit.click();
      } else {
        await expect(form.getByRole("textbox")).toBeVisible();
        await recommended.click();
      }
      await expect(page.getByText("Decisions recorded.", { exact: true }).first()).toBeVisible();
      await expect(form).toHaveCount(0);
      expect(results.map(text => JSON.parse(text))).toEqual([{ answers: multi ? [
        { question: "Which metrics?", selected: ["Revenue", "Cost"] },
        { question: audience.question, selected: [], text: "Regional partners" },
      ] : [{ question: audience.question, selected: ["Leadership"] }] }]);
    });
  });
}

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
