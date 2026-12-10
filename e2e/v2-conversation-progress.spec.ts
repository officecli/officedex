import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { expect, test } from "./support/v2-desktop";

test("desktop approval picker sends the selected mode with the turn", async ({ page }) => {
  const picker = page.getByRole("button", { name: "Approve for me", exact: true });
  await picker.click();
  const choices = page.getByRole("menuitemradio");
  await expect(choices).toHaveCount(3);
  await choices.filter({ hasText: "Full access" }).click();
  await expect(page.getByRole("button", { name: "Full access", exact: true })).toBeVisible();
  const request = page.waitForRequest(req => req.method() === "POST" && /\/turns$/.test(req.url()));
  const composer = page.locator("textarea[data-draft]:visible").first();
  await composer.fill("Create a Word document about office hours.");
  await composer.press("Enter");
  expect((await request).postDataJSON().approvalMode).toBe("full");
  await expect(page.locator("#dx-conversation").getByRole("button", { name: "Full access", exact: true })).toBeVisible();
});

for (const keep of [true, false]) test(`a reviewed Word draft ${keep ? "keeps" : "deletes"} the selected paragraph in the rendered file`, async ({ page, hostRequest }) => {
  const edited = "Keep my tournament note.";
  const revision = "Only include ranked changes";
  const reviewRevision = "Also add a closing line";
  const begin = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  let calls = 0;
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
    const count = ++calls;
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
    const composer = page.locator("textarea[data-draft]:visible").first();
    await composer.fill("Create a Word document about these patch notes. Supplied announcement: Tournament event began. Ranked matchmaking changed.");
    await composer.press("Enter");
    await expect.poll(() => calls).toBe(1);
    await expect(page.locator(".dx-word-caret")).toBeVisible();
    begin.resolve();
    const draft = page.locator("[data-word-draft]");
    await expect(draft).toBeVisible();
    const first = draft.locator('[data-draft-paragraph="event"]');
    await first.getByRole("button", { name: "Edit paragraph" }).click();
    await first.getByRole("textbox").fill(edited);
    await first.getByRole("button", { name: "Save", exact: true }).click();
    await expect(first.getByText(edited)).toBeVisible();
    const chat = page.locator("#dx-conversation textarea[data-draft]");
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
    const textarea = page.locator("#dx-conversation textarea[data-draft]");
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

for (const allowed of [true, false]) test(`desktop lookup ${allowed ? "reports a caught certificate error" : "hands control back on rejection"}`, async ({ page, hostRequest }) => {
  let requests = 0;
  const supplied = "Pasted announcement: ranked matches now start at noon.";
  let offlineTools: string[] = [];
  const server = createServer(async (request, response) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
    const pasted = messages.some((m: { content?: string }) => m.content === supplied);
    if (pasted) offlineTools = tools.map((tool: { function: { name: string } }) => tool.function.name);
    const finished = messages.some((message: { role: string }) => message.role === "tool");
    const delta = finished ? { content: pasted ? "Draft ready." : "The source could not be verified." } : pasted ? {
      tool_calls: [{ index: 0, id: "pasted", type: "function", function: {
        name: "write_draft_paragraph", arguments: JSON.stringify({ id: "time", title: "Patch notes",
          section: "Ranked play", text: "Ranked matches now start at noon.", source: "Pasted announcement" }),
      } }],
    } : {
      tool_calls: [{ index: 0, id: "lookup", type: "function", function: {
        name: "script_run_with_network", arguments: JSON.stringify({ runtime: "shell", purpose: "Check the official update",
          script: "printf '%s\\n' 'URL' 'https://www.dota2.com/news/updates' 'ERR URLError(SSLCertVerificationError)'",
        }),
      } }],
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID() });
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title: "Check update", folderId: "folder:default" });
    await hostRequest("POST", `/v1/sessions/${id}/turns`, { text: "Check the official update", messageId: randomUUID(),
      ...(!allowed && { generation: { kind: "document", documentType: "docx" } }) });
    await page.reload();
    const chat = page.locator(`[data-act="open-chat"][data-id="${id}"]`);
    await chat.click();
    const approval = page.locator('[data-approval="sandboxApproval"]');
    await expect(approval).toContainText("Check the official update");
    await expect(approval).toContainText("Any reachable destination");
    if (allowed) await expect(page.locator("#dx-content")).toBeHidden();
    else await expect(page.locator(".dx-word-caret")).toBeVisible();
    await approval.getByRole("button", { name: allowed ? "Allow once and continue" : "Reject this network request" }).click();
    if (allowed) {
      await expect(page.locator(".dx-agent-error-summary")).toContainText("Couldn't verify the source at www.dota2.com.");
      await expect(page.locator('[data-tool-result="script"] pre').first()).toBeHidden();
    } else {
      await expect(page.locator(".dx-agent-summary")).toContainText("Network access declined. Paste the source text");
      await expect(page.locator('[data-tool-result="script"]')).toHaveCount(0);
      expect(requests).toBe(1);
      const composer = page.locator("#dx-conversation textarea[data-draft]");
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
