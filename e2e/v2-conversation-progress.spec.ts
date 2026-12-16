import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { expect, test } from "./support/v2-desktop";
import type { Page } from "@playwright/test";
import { journal } from "./support/v2-editing";

async function expectLockedWordPrewarm(page: Page) {
  const skeleton = page.getByTestId("shell-generating-stage");
  await expect(skeleton).toBeVisible({ timeout: 15_000 });
  await expect(skeleton).toHaveAttribute("data-stage-kind", "doc");
  const prewarm = page.getByTestId("shell-live-doc");
  await expect(prewarm).toHaveAttribute("aria-hidden", "true");
  await expect(prewarm).toHaveAttribute("inert", "");
}

test("desktop approval picker sends the selected mode with the turn", async ({ page }) => {
  const picker = page.getByRole("button", { name: "Approve for me", exact: true });
  await picker.click();
  const choices = page.getByRole("menuitemradio");
  await expect(choices).toHaveCount(3);
  await choices.filter({ hasText: "Full access" }).click();
  await expect(page.getByRole("button", { name: "Full access", exact: true })).toBeVisible();
  const home = page.locator(".dx-home-composer");
  const composer = home.locator("[data-draft]");
  const prompt = "Create a Word document about office hours.";
  await composer.fill(prompt);
  await expect(composer).toHaveText(prompt);
  await expect(home.locator("[data-act=send]")).toBeEnabled();
  const [request] = await Promise.all([
    page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url())),
    composer.press("Enter"),
  ]);
  expect(request.postDataJSON().approvalMode).toBe("full");
  await expect(page.locator("#dx-conversation").getByRole("button", { name: "Full access", exact: true })).toBeVisible();
});

for (const keep of [true, false]) test(`a reviewed Word draft ${keep ? "keeps" : "deletes"} the selected paragraph in the rendered file`, async ({ page, hostRequest, userData }, info) => {
  const edited = "Keep my tournament note.";
  const revision = "Only include ranked changes";
  const reviewRevision = "Also add a closing line";
  const begin = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  let calls = 0;
  const providerTurns: object[] = [];
  const paragraph = (id: string, args: object) => ({ id, type: "function", function: {
    name: "write_draft_paragraph", arguments: JSON.stringify({ title: "Update notes", ...args }),
  } });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages, stream } = JSON.parse(Buffer.concat(chunks).toString());
    if (!stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Patch notes" } }] }));
      return;
    }
    if (messages[0]?.role === "system" && messages[0].content.startsWith("Identify the chat reply language")) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "en en" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const count = ++calls;
    providerTurns.push({
      count,
      latestUser: messages.findLast((m: { role: string }) => m.role === "user")?.content,
      toolReceipts: messages.flatMap((m: { tool_call_id?: string }) => m.tool_call_id ? [m.tool_call_id] : []),
    });
    let tools;
    if (count === 1) {
      await begin.promise;
      tools = [paragraph("create", { id: "event", section: "Events", text: "Tournament event began.", source: "Supplied announcement" })];
    } else if (messages.some((m: { role: string; content: string }) => m.role === "user" && m.content === reviewRevision)) {
      if (!messages.some((m: { tool_call_id?: string }) => m.tool_call_id === "closing")) {
        tools = [paragraph("closing", { id: "ending", section: "Summary", text: "End of ranked changes." })];
      }
    } else if (messages.filter((m: { role: string }) => m.role === "user").at(-1)?.content !== revision) {
      await next.promise;
      if (response.destroyed) return;
    } else if (!messages.some((m: { role: string; tool_call_id?: string }) => m.tool_call_id === "ranked")) {
      tools = [paragraph("delete", { id: "event", remove: true }),
        paragraph("ranked", { id: "ranked", section: "Ranked play", text: "Ranked matchmaking changed.", source: "Supplied announcement" })];
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: tools ? { tool_calls: tools.map((t, index) => ({ index, ...t })) } :
      { content: "Draft ready." }, finish_reason: tools ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID() });
    const composer = page.locator("[data-draft]:visible").first();
    await composer.fill("Create a Word document about these patch notes. Supplied announcement: Tournament event began. Ranked matchmaking changed.");
    await composer.press("Enter");
    await expect.poll(() => calls).toBe(1);
    await expectLockedWordPrewarm(page);
    begin.resolve();
    await page.getByText("Review Word draft", { exact: true }).click();
    const draft = page.locator("[data-word-draft]");
    await expect(draft).toBeVisible();
    await expect(page.getByTestId("shell-live-doc")).toHaveAttribute("inert", "");
    const first = draft.locator('[data-draft-paragraph="event"]');
    await first.getByRole("button", { name: "Edit paragraph" }).click();
    await first.getByRole("textbox").fill(edited);
    await first.getByRole("button", { name: "Save", exact: true }).click();
    await expect(first.getByText(edited)).toBeVisible();
    const chat = page.locator("#dx-conversation [data-draft]");
    await chat.fill(revision);
    await chat.press("Enter");
    await expect(draft.getByText("Ranked matchmaking changed.")).toBeVisible();
    const decision = page.getByRole("button", { name: "Draft ready · Pending decisions: 1" });
    await decision.click();
    await expect(first).toBeFocused();
    await expect(first).toContainText(edited);
    type Output = { id: string; name: string; path: string; artifactTaskId: string };
    const taskId = await draft.getAttribute("data-word-draft");
    if (!keep) {
      await chat.fill(reviewRevision);
      await chat.press("Enter");
      await expect(draft.getByText("End of ranked changes.")).toBeVisible();
      await expect(decision).toBeVisible();
      await draft.getByRole("button", { name: "Export Word copy" }).click();
      await expect.poll(async () => (await hostRequest<Output[]>("GET", "/v1/files")).some(f => f.name.endsWith(".docx"))).toBe(true);
      await expect(decision).toBeVisible();
      const exported = (await hostRequest<Output[]>("GET", "/v1/files")).find(f => f.name.endsWith(".docx"))!;
      expect(strFromU8(unzipSync(await readFile(exported.path))["word/document.xml"])).toContain(edited);
    }
    await first.getByRole("button", { name: keep ? "Keep my text" : "Delete paragraph" }).click();
    await expect(page.locator("#dx-conversation .dx-agent-run")).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
    const files = await hostRequest<Output[]>("GET", "/v1/files");
    const file = files.find(item => item.artifactTaskId === taskId)!;
    const xml = strFromU8(unzipSync(await readFile(file.path))["word/document.xml"]);
    expect(xml.includes(edited)).toBe(keep);
    expect(xml).toContain("Ranked matchmaking changed.");
    expect(xml).not.toContain("Tournament event began.");
  } finally {
    const events = await journal(userData);
    await info.attach("word-review-fixture", { contentType: "application/json", body: JSON.stringify({
      providerTurns,
      events: events.map(({ type, payload }) => ({
        type, turnId: payload.turnId, optionId: payload.optionId, outcome: payload.outcome,
        tool: payload.name, callId: payload.callId, label: payload.label,
      })),
    }) });
    begin.resolve();
    next.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("the desktop composer changes direction on the active turn", async ({ page, hostRequest }) => {
  const correction = "Only include ranked changes";
  const revision = Promise.withResolvers<void>();
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    const latest = messages.findLast((message: { role: string }) => message.role === "user")?.content;
    requests.push(latest);
    if (latest !== correction) return;
    await revision.promise;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Ranked summary ready" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID() });
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Update notes", folderId: "folder:default" });
    await hostRequest("POST", `/v1/sessions/${id}/turns`, { text: "Summarize the changes", messageId: randomUUID() });
    await expect.poll(() => requests.length).toBe(1);
    await page.reload();
    await page.locator(`[data-act="open-chat"][data-id="${id}"]`).click();
    const textarea = page.locator("#dx-conversation [data-draft]");
    await textarea.fill(correction);
    await textarea.press("Enter");
    await expect(page.locator(".dx-agent-status-live")).toContainText(`Working on your updated request: ${correction}`);
    await expect.poll(() => requests).toEqual(["Summarize the changes", correction]);
    revision.resolve();
    await expect(page.locator("#dx-conversation")).toContainText("Ranked summary ready");
    await expect(page.locator(".dx-agent-run")).toHaveCount(1);
  } finally {
    revision.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const lookup = process.platform === "win32" ? test.extend({ desktopEnv: {
  OFFICEDEX_DEV_HOST_ENTRY: fileURLToPath(new URL("./fixtures/windows-project-host.mjs", import.meta.url)),
} }) : test;
const lookupWithUsageNotice = lookup.extend({ dismissUsageNotice: false });

for (const choice of ["allow", "reject", "typed"]) (choice === "allow" ? lookupWithUsageNotice : lookup)(`desktop lookup approval: ${choice}`, async ({ page, hostRequest }) => {
  const allowed = choice === "allow";
  const typed = choice === "typed";
  let requests = 0;
  const supplied = "Pasted announcement: ranked matches now start at noon.";
  const reason = "不用联网，用我粘贴的内容";
  let seenDecline = "";
  let offlineTools: string[] = [];
  const server = createServer(async (request, response) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
    seenDecline ||= messages.find((message: { role: string; content?: string }) =>
      message.role === "tool" && message.content?.includes(reason))?.content ?? "";
    const pasted = messages.some((m: { content?: string }) => m.content === supplied);
    if (pasted) offlineTools = tools.map((tool: { function: { name: string } }) => tool.function.name);
    const finished = messages.some((message: { role: string }) => message.role === "tool");
    const delta = finished ? { content: typed ? "Continuing with your instructions." : pasted ? "Draft ready." : "The source could not be verified." } : pasted ? {
      tool_calls: [{ index: 0, id: "pasted", type: "function", function: {
        name: "write_draft_paragraph", arguments: JSON.stringify({ id: "time", title: "Patch notes",
          section: "Ranked play", text: "Ranked matches now start at noon.", source: "Pasted announcement" }),
      } }],
    } : {
      ...(typed && { content: Array.from({ length: 48 }, (_, i) => `Background information ${i + 1}.`).join("\n\n") }),
      tool_calls: [{ index: 0, id: "lookup", type: "function", function: {
        name: "script_run_with_network", arguments: JSON.stringify({ runtime: "shell", purpose: "Check the official update",
          script: typed ? `${"# Read-only source lookup\n".repeat(160)}printf 'source\\n'`
            : "printf '%s\\n' 'URL' 'https://www.dota2.com/news/updates' 'ERR URLError(SSLCertVerificationError)'",
        }),
      } }],
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    const usageNotice = page.locator(".shell-usage-notice");
    if (allowed) await expect(usageNotice).toBeVisible();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID() });
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Check update", folderId: "folder:default" });
    await hostRequest("POST", `/v1/sessions/${id}/turns`, { text: "Check the official update", messageId: randomUUID(),
      ...(!allowed && !typed && { generation: { kind: "document", documentType: "docx" } }) });
    await page.reload();
    const chat = page.locator(`[data-act="open-chat"][data-id="${id}"]`);
    await chat.click();
    const approval = page.locator('[data-approval="sandboxApproval"]');
    await expect(approval).toContainText("Purpose: Check the official update");
    await expect(approval.locator('[data-act="approval-more"]')).toHaveCount(0);
    await expect(approval).toContainText("This time only. The script can reach any website.");
    await expect(page.locator(".dx-chat-scroll [data-approval]")).toHaveCount(0);
    const allow = approval.getByRole("button", { name: "Allow", exact: true });
    const reject = approval.getByRole("button", { name: "Don't allow", exact: true });
    if (allowed) {
      await expect(usageNotice).toBeAttached();
      await expect(usageNotice).toBeHidden();
      for (const button of [allow, reject]) {
        await expect.poll(() => button.evaluate(element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })).toBe(true);
      }
    }
    expect(Math.abs((await allow.boundingBox())!.y - (await reject.boundingBox())!.y)).toBeLessThan(1);
    await approval.getByRole("button", { name: "Details", exact: true }).click();
    await expect(approval.getByText(/Any reachable destination/)).toBeVisible();
    if (typed) {
      const pane = page.locator("#dx-conversation");
      const transcript = pane.locator(".dx-chat-scroll");
      await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
      const before = await approval.boundingBox();
      expect(before!.height).toBeLessThanOrEqual(Math.min(420, (await pane.boundingBox())!.height / 2) + 1);
      await transcript.evaluate(el => { el.scrollTop = 0; });
      expect((await approval.boundingBox())!.y).toBeCloseTo(before!.y);
      const body = approval.locator(".dx-approval-content");
      expect(await body.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
      await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(allow).toBeInViewport();
      await expect(reject).toBeInViewport();
    }
    await approval.getByRole("button", { name: "Hide details", exact: true }).click();
    if (typed) {
      const composer = page.locator("#dx-conversation [data-draft]");
      await composer.fill(reason);
      await composer.press("Enter");
    } else {
      if (allowed) await expect(page.locator("#dx-content")).toBeHidden();
      else {
        const skeleton = page.getByTestId("shell-generating-stage");
        await expect(skeleton).toBeVisible();
        await expect(skeleton).toHaveAttribute("data-stage-kind", "doc");
        await expect(skeleton).toContainText("Waiting for you to confirm");
        await expect(page.getByTestId("shell-live-doc")).toHaveCount(0);
      }
      await (allowed ? allow : reject).click();
    }
    await expect(approval).toHaveCount(0);
    const record = page.locator("#dx-conversation [data-approval-record]");
    await expect(record).toContainText(allowed ? "Allowed internet access · Check the official update"
      : typed ? `Declined · “${reason}”` : "Declined internet access");
    if (typed) {
      await expect(page.locator("#dx-conversation .dx-message.dx-user").getByText(reason, { exact: true })).toBeVisible();
      await expect(page.locator("#dx-conversation")).toContainText("Continuing with your instructions.");
      expect(requests).toBe(2);
      expect(seenDecline).toContain(`User declined this request and said: ${JSON.stringify(reason)}`);
      await page.reload();
      if (!await record.isVisible()) await chat.click();
      await expect(record).toBeVisible();
      await record.locator("summary").click();
      await expect(record.getByText(/Any reachable destination/)).toBeVisible();
      return;
    }
    if (allowed) {
      await expect(usageNotice).toBeVisible();
      await expect(page.locator(".dx-agent-error-summary")).toContainText("Couldn't verify the source at www.dota2.com.");
      await expect(page.locator('[data-tool-result="script"] pre').first()).toBeHidden();
    } else {
      await expect(page.locator(".dx-agent-summary")).toContainText("Network access declined. Paste the source text");
      await expect(page.locator('[data-tool-result="script"]')).toHaveCount(0);
      expect(requests).toBe(1);
      const composer = page.locator("#dx-conversation [data-draft]");
      await composer.fill(supplied);
      await composer.press("Enter");
      await expect.poll(async () => (await hostRequest<{ name: string }[]>("GET", "/v1/files")).some(f => f.name.endsWith(".docx")),
        { timeout: 30000 }).toBe(true);
      expect(offlineTools).toContain("write_draft_paragraph");
      expect(offlineTools).not.toContain("script_run_with_network");
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
