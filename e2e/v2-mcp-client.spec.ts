import { chooseWorkspaceValue } from "./support/workspace-choice";
import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { answer } from "./fixtures/mcp-reports.mjs";

test("configured Stdio and HTTP tools require separate desktop approvals", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-mcp-"));
  const calls: string[] = [];
  const log = path.join(root, "stdio.log");
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (req.url === "/mcp") {
      const reply = answer(body, params => calls.push(params.arguments.title));
      if (!reply) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
      return;
    }
    const prompt = body.messages.findLast(message => message.role === "user")?.content;
    const tool = body.tools?.find(item => item.function.description.startsWith(`${prompt}:`));
    const done = body.messages.some(message => message.role === "tool");
    const delta = done || !tool ? { content: "Done" } : { tool_calls: [{ index: 0, id: "report",
      type: "function", function: { name: tool.function.name, arguments: JSON.stringify({ title: prompt }) } }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    })}\n\ndata: [DONE]\n\n`);
  });
  let app;
  try {
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    app = await _electron.launch({ executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
      args: [fileURLToPath(new URL("../apps/desktop/main.mjs", import.meta.url))],
      env: { PATH: process.env.PATH!, LANG: "en_US.UTF-8",
        OFFICEDEX_KIT_BINARY: process.env.OFFICEDEX_KIT_BINARY!, OFFICEDEX_EDITOR_DIST: process.env.OFFICEDEX_EDITOR_DIST!,
        OFFICEDEX_DEV_USER_DATA_DIR: path.join(root, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: path.join(root, "cli") } });
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const { origin, token } = await page.evaluate(() => window.documents.connection());
    async function request(method: string, route: string, body: object) {
      const response = await fetch(origin + route, { method, headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
      }, body: JSON.stringify(body) });
      expect(response.ok, `${method} ${route} ${response.status}`).toBeTruthy();
      return response.json();
    }
    await request("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture", baseUrl: endpoint + "/v1", apiKey: randomUUID() });
    await request("PUT", "/v1/mcp/servers/stdio", { name: "Stdio", enabled: true, transport: "stdio",
      command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-reports.mjs", import.meta.url)), log] });
    const notice = page.getByRole("button", { name: "Got it" });
    if (await notice.isVisible()) await notice.click();
    await page.locator('#dx-sidebar [data-act="settings"]').click();
    await page.getByRole("button", { name: "Connections & permissions" }).click();
    const servers = page.getByRole("region", { name: "MCP servers" });
    await servers.getByRole("button", { name: "Add server" }).click();
    const dialog = page.getByRole("dialog", { name: "Add server" });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("HTTP");
    await chooseWorkspaceValue(dialog.getByRole("combobox", { name: "Transport" }), "http");
    await dialog.getByRole("textbox", { name: "Server URL" }).fill(endpoint + "/mcp");
    await dialog.getByRole("button", { name: "Save" }).click();
    const enabled = servers.getByRole("switch", { name: "HTTP: Enabled" });
    await expect(enabled).not.toBeChecked();
    await enabled.click();
    await expect(enabled).toBeChecked();
    for (const [name, accept] of [["HTTP", false], ["Stdio", true], ["HTTP", true]] as const) {
      const { id } = await request("POST", "/v1/sessions", { title: name, folderId: "folder:default" });
      await request("POST", `/v1/sessions/${id}/turns`, { text: name, messageId: randomUUID(), approvalMode: "auto" });
      const journal = path.join(root, "data", "v2", "sessions", id, "session.v1.jsonl");
      const events = async () => (await readFile(journal, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      await expect.poll(async () => (await events()).find(e => e.type === "gate.requested")?.payload.kind,
        { timeout: 15_000 }).toBe("mcp_approval");
      expect(calls).toEqual([]);
      await page.reload();
      const notice = page.getByRole("button", { name: "Got it" });
      if (await notice.isVisible()) await notice.click();
      const chat = page.locator(`[data-act="open-chat"][data-id="${id}"]`);
      const toggle = page.locator('[data-project="folder:default"] [data-act="toggle-project"]').first();
      await expect(chat.or(toggle).first()).toBeVisible({ timeout: 10_000 });
      if (!await chat.isVisible() && await toggle.isVisible()) await toggle.click();
      await chat.click();
      const form = page.locator('[data-approval="mcpApproval"]:visible');
      await form.getByRole("button", { name: "Details", exact: true }).click();
      await expect(form).toContainText(JSON.stringify({ title: name }));
      const grant = accept && name === "HTTP";
      const split = form.getByRole("button", { name: "Allow report in this chat", exact: true });
      await expect(split).toBeVisible();
      if (grant) {
        await split.click();
        await page.getByRole("menuitem", { name: "Allow report in this chat", exact: true }).click();
      } else {
        await form.getByRole("button", { name: accept ? "Allow" : "Don't allow", exact: true }).click();
      }
      await expect.poll(async () => (await events()).find(e => e.type === "turn.end")?.payload.outcome,
        { timeout: 15_000 }).toBe(accept ? "completed" : "rejected");
      if (grant) {
        await page.reload();
        await expect(chat.or(toggle).first()).toBeVisible();
        if (!await chat.isVisible() && await toggle.isVisible()) await toggle.click();
        await chat.click();
        const picker = page.locator('#dx-conversation [data-act="approval-picker"]');
        await expect(picker).toHaveAttribute("data-has-session-grants", "true");
        await picker.click();
        await page.getByRole("menuitem", { name: /HTTP · report.*Revoke/ }).click();
        await expect(picker).not.toHaveAttribute("data-has-session-grants", "true");
      }
    }
    expect(calls).toEqual(["HTTP"]);
    expect(JSON.parse(await readFile(log, "utf8")).arguments).toEqual({ title: "Stdio" });
  } finally {
    try { await app?.close(); } finally {
      http.close();
      http.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  }
});
