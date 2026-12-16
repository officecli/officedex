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
  const root = await mkdtemp(path.join(tmpdir(), "officedex-mcp-client-"));
  const header = randomUUID();
  const envValue = randomUUID();
  const calls: string[] = [];
  const log = path.join(root, "stdio.log");
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (req.url === "/mcp") {
      if (req.headers["x-test"] !== header) return res.writeHead(401).end();
      const reply = answer(body, params => calls.push(params.arguments.title));
      if (!reply) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
      return;
    }
    const start = body.messages.findLastIndex(m => m.role === "user" && ["Stdio", "HTTP"].includes(m.content));
    const prompt = body.messages[start]?.content;
    const system = body.messages.find(m => m.role === "system")?.content ?? "";
    const serverId = /- ([\w-]+) \("HTTP"\)/.exec(system)?.[1];
    const tools = body.tools?.map(item => item.function.name).filter(name => name.startsWith("mcp_"));
    const step = body.messages.slice(start).filter(m => m.role === "tool").length;
    const args = { serverId: prompt === "Stdio" ? "stdio" : serverId, toolName: "report", ...(step && { arguments: { title: prompt } }) };
    const delta = !prompt || step >= 2 || !serverId || tools?.join(",") !== "mcp_describe_tool,mcp_call_tool" ?
      { content: "Done" } : { tool_calls: [{ index: 0, id: `report-${step}`, type: "function",
        function: { name: tools[step], arguments: JSON.stringify(args) } }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    })}\n\ndata: [DONE]\n\n`);
  });
  let app;
  try {
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    app = await _electron.launch({ executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
      args: ["--use-mock-keychain", fileURLToPath(new URL("../apps/desktop/main.mjs", import.meta.url))],
      env: { PATH: process.env.PATH!, LANG: "en_US.UTF-8", MCP_PASS: "passed", MCP_HIDDEN: "hidden",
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
      command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-reports.mjs", import.meta.url)), log],
      approvalPolicy: "ask", envUpdates: { MCP_VALUE: envValue }, envPassthrough: ["MCP_PASS"], cwd: root });
    const notice = page.getByRole("button", { name: "Got it" });
    if (await notice.isVisible()) await notice.click();
    await page.locator('#dx-sidebar [data-act="mcps"]').click();
    const servers = page.getByRole("region", { name: "MCPs" });
    await servers.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Connect to a custom MCP", { exact: true }).click();
    const dialog = servers.getByRole("form");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("HTTP");
    await dialog.getByText("Streamable HTTP").click();
    await dialog.getByRole("textbox", { name: "Server URL" }).fill(endpoint + "/mcp");
    await dialog.getByRole("button", { name: "Bearer & Headers" }).click();
    await dialog.locator("[data-act=mcp-secret]").click();
    await dialog.getByLabel("Key 1").fill("X-Test");
    await dialog.getByLabel("Value 1").fill(header);
    await dialog.getByRole("button", { name: "Save" }).click();
    const enabled = servers.getByRole("switch", { name: "HTTP: Enabled" });
    await expect(enabled).toBeChecked();
    await enabled.click();
    await expect(enabled).not.toBeChecked();
    await enabled.click();
    await expect(enabled).toBeChecked();
    await expect(servers.locator('[data-server][data-status=ready]')).toHaveCount(2);
    const disk = await readFile(path.join(root, "data/v2/mcp-servers.json"), "utf8");
    expect(disk).not.toContain(header);
    expect(disk).not.toContain(envValue);
    for (const [name, accept] of [["HTTP", false], ["Stdio", true], ["HTTP", true]] as const) {
      const { id } = await request("POST", "/v1/sessions", { title: name, folderId: "folder:default" });
      await request("POST", `/v1/sessions/${id}/turns`, { text: name, messageId: randomUUID(), approvalMode: name === "Stdio" ? "full" : "auto" });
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
        await request("POST", `/v1/sessions/${id}/turns`, { text: name, messageId: randomUUID(), approvalMode: "ask" });
        await expect.poll(async () => (await events()).filter(e => e.type === "turn.end").length).toBe(2);
        expect((await events()).filter(e => e.type === "gate.requested")).toHaveLength(1);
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
    expect(calls).toEqual(["HTTP", "HTTP"]);
    const recorded = JSON.parse(await readFile(log, "utf8"));
    expect(recorded).toMatchObject({ arguments: { title: "Stdio" }, passed: "passed", value: envValue });
    expect(recorded.hidden).toBeUndefined();
    expect(path.basename(recorded.cwd)).toBe(path.basename(root));
    await page.locator('#dx-sidebar [data-act="mcps"]').click();
    const remote = servers.locator("[data-server]").filter({ hasText: "HTTP" });
    await chooseWorkspaceValue(remote.getByRole("combobox"), "auto");
    await expect(remote.getByRole("combobox")).toContainText("Auto");
    await expect(remote).toHaveAttribute("data-status", "ready");
    const { id } = await request("POST", "/v1/sessions", { title: "Automatic", folderId: "folder:default" });
    await request("POST", `/v1/sessions/${id}/turns`, { text: "HTTP", messageId: randomUUID(), approvalMode: "ask" });
    await expect.poll(() => calls.length).toBe(3);
  } finally {
    try { await app?.close(); } finally {
      http.close();
      http.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  }
});
