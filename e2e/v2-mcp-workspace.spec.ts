import { expect, test } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchDesktop, requestDesktopHost } from "./support/v2-desktop";
import { blankOfficeFile } from "../apps/host/src/library-blank.mjs";

test("MCP workspace, OAuth, Drive export and approved upload", async ({}, info) => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-mcp-drive-"));
  const data = path.join(root, "data");
  const document = Buffer.from(blankOfficeFile("doc"));
  const secret = randomUUID(), access = randomUUID(), refresh = randomUUID(), local = randomUUID();
  let challenge = "", localFileId = "", uploaded = false, pkce = false, preloadedPrompt = "";
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const bytes = Buffer.concat(parts);
    const json = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/token") {
      const params = new URLSearchParams(bytes.toString());
      pkce = params.get("code") === "approved" && params.get("client_secret") === secret &&
        createHash("sha256").update(params.get("code_verifier")!).digest("base64url") === challenge;
      if (!pkce) return res.writeHead(400).end();
      return json({ access_token: access, refresh_token: refresh, expires_in: 3600 });
    }
    if (url.pathname.startsWith("/v1/")) {
      const body = JSON.parse(bytes.toString());
      const systemMsg = body.messages.find((m: any) => m.role === "system")?.content ?? "";
      if (systemMsg.includes("explicitly requested using these MCP")) preloadedPrompt = systemMsg;
      const step = body.messages.filter(m => m.role === "tool").length;
      const args = { serverId: "builtin-google-drive", toolName: localFileId ? "gdrive_upload_file" : "gdrive_export_to_workspace",
        ...(step && { arguments: localFileId ? { localFileId } : { fileId: "doc" } }) };
      const delta = step >= 2 ? { content: "Done" } : { tool_calls: [{ index: 0, id: `drive-${step}`, type: "function",
        function: { name: step ? "mcp_call_tool" : "mcp_describe_tool", arguments: JSON.stringify(args) } }] };
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: step >= 2 ? "stop" : "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (req.headers.authorization !== `Bearer ${access}`) return res.writeHead(401).end();
    if (url.pathname === "/drive/files/doc") return json({ name: "Budget", mimeType: "application/vnd.google-apps.document" });
    if (url.pathname === "/drive/files/doc/export" && url.searchParams.get("mimeType")?.endsWith("wordprocessingml.document")) {
      return res.end(document);
    }
    if (url.pathname === "/upload/files" && url.searchParams.get("uploadType") === "multipart") {
      uploaded = bytes.includes(document) && bytes.includes("Budget.docx");
      return json({ id: "created", name: "Budget.docx" });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let app;
  try {
    app = await launchDesktop(data, { LANG: "en_US.UTF-8", OFFICEDEX_GDRIVE_OAUTH_AUTH_URL: "https://oauth.example.invalid/auth",
      OFFICEDEX_GDRIVE_OAUTH_TOKEN_URL: base + "/token", OFFICEDEX_GDRIVE_API_BASE_URL: base + "/drive",
      OFFICEDEX_GDRIVE_UPLOAD_BASE_URL: base + "/upload" });
    await app.evaluate(({ shell }) => {
      shell.openExternal = async url => { Reflect.set(globalThis, "mcpAuthorize", url); };
    });
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const request = requestDesktopHost(page);
    const route = "/v1/mcp/servers/builtin-google-drive";
    await expect(request("DELETE", route)).rejects.toThrow("403");
    await request("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture", baseUrl: base + "/v1", apiKey: randomUUID() });
    const dismiss = async () => {
      const notice = page.getByRole("button", { name: "Got it" });
      if (await notice.isVisible()) await notice.click();
    };
    await dismiss();
    await page.locator("#dx-sidebar [data-act=settings]").click();
    await page.getByText("Connections & permissions", { exact: true }).click();
    await page.locator("[data-act=manage-mcps]").click();
    const panel = page.getByRole("region", { name: "MCPs" });
    const drive = panel.locator("[data-server]").first();
    await expect(drive).toContainText("Google Drive");
    await expect(drive).toContainText("Built-in");
    await panel.getByText("Browse directory").click();
    await panel.getByRole("searchbox").fill("Notion");
    await panel.getByText("Configure").click();
    await expect(panel.getByLabel("Server URL")).toHaveValue("https://mcp.notion.com/mcp");
    await panel.getByText("Cancel").click();
    await panel.locator("[data-act=mcp-add]").click();
    await page.getByText("Import mcpServers JSON").click();
    await panel.getByRole("textbox").fill(JSON.stringify({ mcpServers: {
      broken: { command: process.execPath, args: ["-e", "console.error('fixture failure'); process.exit(1)"], env: { KEY: local } },
    } }));
    await panel.getByText("broken", { exact: true }).waitFor();
    await panel.locator("[data-act=mcp-import]").click();
    await panel.getByText("broken", { exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("fixture failure");
    await panel.getByText("Reconnect").click();
    await expect(panel.getByRole("alert")).toContainText("fixture failure");
    await panel.getByText("Back").click();
    await drive.locator("[data-act=mcp-edit]").click();
    await expect(panel.locator("[data-act=mcp-remove]")).toHaveCount(0);
    const clientInput = panel.getByLabel("Client ID");
    await clientInput.click();
    await expect(clientInput).toBeFocused();
    await expect(clientInput).toHaveCSS("outline-style", "none");
    await expect(clientInput).toHaveCSS("box-shadow", "none");
    await clientInput.fill("fixture-client");
    await panel.getByLabel("Client Secret").fill(secret);
    await panel.getByText("Save", { exact: true }).click();
    await drive.getByText("Authenticate").click();
    const authorization = () => app.evaluate(() => Reflect.get(globalThis, "mcpAuthorize"));
    await expect.poll(authorization).toBeTruthy();
    const auth = new URL(await authorization()).searchParams;
    challenge = auth.get("code_challenge")!;
    expect(auth.get("code_challenge_method")).toBe("S256");
    const callback = new URL(auth.get("redirect_uri")!);
    expect(callback.hostname).toBe("127.0.0.1");
    callback.search = new URLSearchParams({ code: "approved", state: auth.get("state")! }).toString();
    expect((await fetch(callback)).status).toBe(200);
    expect(pkce).toBe(true);
    await expect(drive).toHaveAttribute("data-status", "ready");
    const layout = await drive.evaluate(row => {
      const title = row.querySelector("strong")!.getBoundingClientRect();
      const meta = row.querySelector(".dx-mcp-meta")!.getBoundingClientRect();
      return { aligned: Math.abs(title.left - meta.left) < 2 && title.left - row.getBoundingClientRect().left < 16,
        separate: meta.top >= title.bottom - 1 };
    });
    expect(layout).toEqual({ aligned: true, separate: true });
    const searchWrap = panel.locator(".dx-search");
    const searchInput = searchWrap.getByRole("searchbox");
    expect((await searchWrap.boundingBox())!.width).toBeLessThan((await panel.boundingBox())!.width / 2);
    await searchInput.click();
    await expect(searchInput).toBeFocused();
    const focusRgb = await searchWrap.evaluate(el => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(el).getPropertyValue("--dx-focus").trim();
      ctx.fillRect(0, 0, 1, 1);
      return `rgb(${ctx.getImageData(0, 0, 1, 1).data.slice(0, 3).join(", ")})`;
    });
    await expect(searchWrap).toHaveCSS("border-top", `1px solid ${focusRgb}`);
    await expect(searchWrap).toHaveCSS("outline-style", "none");
    await expect(searchWrap).toHaveCSS("box-shadow", "none");
    await expect(searchInput).toHaveCSS("outline-style", "none");
    await expect(searchInput).toHaveCSS("box-shadow", "none");
    await page.screenshot({ path: info.outputPath("mcps.png") });
    await drive.getByText("Google Drive").click();
    await expect(panel.getByText("Startup", { exact: true })).toBeVisible();
    await expect(panel.locator("details")).toHaveCount(6);
    await panel.getByText("gdrive_export_to_workspace", { exact: true }).click();
    await expect(panel.locator("details[open] pre")).toContainText("targetFormat");
    await page.screenshot({ path: info.outputPath("inspector.png") });
    const snapshot = await request("GET", "/v1/mcp/servers");
    const disk = await readFile(path.join(data, "v2/mcp-servers.json"), "utf8");
    for (const value of [secret, access, refresh, local]) {
      expect((disk + JSON.stringify(snapshot)).includes(value)).toBe(false);
    }
    async function turn(upload: boolean, mcpServerIds?: string[]) {
      const { id } = await request<{ id: string }>("POST", "/v1/sessions", { title: "Drive", folderId: "folder:default" });
      await request("POST", `/v1/sessions/${id}/turns`, { text: upload ? "Upload" : "Export",
        ...(mcpServerIds?.length && { mcpServerIds }),
        messageId: randomUUID(), approvalMode: upload ? "ask" : "full" });
      const events = async () => (await readFile(path.join(data, `v2/sessions/${id}/session.v1.jsonl`), "utf8"))
        .trimEnd().split("\n").map(line => JSON.parse(line));
      if (upload) {
        await expect.poll(async () => (await events()).find(e => e.type === "gate.requested")?.payload.kind).toBe("mcp_approval");
        expect(uploaded).toBe(false);
        await page.reload();
        await dismiss();
        const chat = page.locator(`[data-act=open-chat][data-id="${id}"]`);
        const toggle = page.locator('[data-project="folder:default"] [data-act=toggle-project]').first();
        await expect(chat.or(toggle).first()).toBeVisible();
        if (!await chat.isVisible()) await toggle.click();
        await chat.click();
        const form = page.locator('[data-approval="mcpApproval"]:visible');
        await expect(form).toContainText("gdrive_upload_file");
        await form.getByRole("button", { name: "Allow", exact: true }).click();
      }
      await expect.poll(async () => (await events()).find(e => e.type === "turn.end")?.payload.outcome).toBe("completed");
    }
    await page.locator("#dx-sidebar [data-act=new-conversation]").click();
    const homeInput = page.locator(".dx-home-composer [data-draft]");
    await homeInput.click();
    await homeInput.pressSequentially("Use /");
    const slashMenu = page.locator(".dx-skill-command-menu");
    await expect(slashMenu).toBeVisible();
    await slashMenu.screenshot({ path: info.outputPath("slash-menu-all.png") });
    await homeInput.pressSequentially("Google");
    const slashOption = page.locator('[data-act="mcp-slash-select"][data-id="builtin-google-drive"]');
    await expect(slashOption).toBeVisible();
    await expect(slashOption.locator(".dx-slash-match")).toHaveText("Google");
    const menuMetrics = await page.evaluate(() => {
      const composer = document.querySelector(".dx-home-composer .dx-composer")?.getBoundingClientRect();
      const menu = document.querySelector(".dx-skill-command-menu")?.getBoundingClientRect();
      const row = document.querySelector('.dx-skill-command-menu [role="option"]')?.getBoundingClientRect();
      return { composerWidth: composer?.width ?? 0, menuWidth: menu?.width ?? 0, rowHeight: row?.height ?? 0 };
    });
    expect(Math.abs(menuMetrics.menuWidth - menuMetrics.composerWidth)).toBeLessThanOrEqual(2);
    expect(menuMetrics.rowHeight).toBeLessThanOrEqual(34);
    await slashMenu.screenshot({ path: info.outputPath("slash-menu-filtered.png") });
    await slashOption.click();
    const mcpPill = page.locator('.dx-home-composer .dx-inline-token[data-mcp="builtin-google-drive"]');
    await expect(mcpPill).toContainText("Google Drive");
    await expect(mcpPill.locator("button")).toHaveCount(0);
    await expect(mcpPill.locator("svg")).toHaveCount(1);
    await homeInput.pressSequentially(" to find Q3 budget");
    await page.locator(".dx-home-composer").screenshot({ path: info.outputPath("composer-mcp.png") });
    // Single Backspace when caret is right after the inline pill removes it atomically.
    await homeInput.fill("/Google");
    await page.locator('[data-act="mcp-slash-select"][data-id="builtin-google-drive"]').click();
    await expect(mcpPill).toBeVisible();
    await homeInput.press("Backspace");
    await expect(mcpPill).toHaveCount(0);
    await turn(false, ["builtin-google-drive"]);
    expect(preloadedPrompt).toContain("gdrive_export_to_workspace");
    expect(preloadedPrompt).toContain("targetFormat");
    const files = await request<{ id: string; name: string; path: string }[]>("GET", "/v1/files");
    const file = files.find(item => item.name === "Budget.docx")!;
    expect(await readFile(file.path)).toEqual(document);
    localFileId = file.id;
    await page.reload();
    await page.locator("#dx-sidebar [data-act=new-conversation]").click();
    await homeInput.click();
    await homeInput.pressSequentially("Use /Google");
    await page.locator('[data-act="mcp-slash-select"][data-id="builtin-google-drive"]').click();
    await homeInput.pressSequentially(" to compare @Budget");
    await page.getByRole("listbox", { name: "Files to add to this message" }).getByText("Budget.docx").click();
    const filePill = page.locator(`.dx-home-composer .dx-inline-token[data-mention="${file.id}"]`);
    await expect(mcpPill).toBeVisible();
    await expect(filePill).toContainText("Budget.docx");
    await expect(filePill.locator("button")).toHaveCount(0);
    await expect(filePill.locator("svg")).toHaveCount(1);
    await homeInput.pressSequentially(" and summarize");
    await page.locator(".dx-home-composer").screenshot({ path: info.outputPath("composer-inline-mixed.png") });
    await turn(true);
    expect(uploaded).toBe(true);
    await request("POST", `${route}/auth/logout`);
    await expect.poll(async () => (await request<any>("GET", "/v1/mcp/servers")).servers[0].status).toBe("auth_required");
  } finally {
    try { await app?.close(); } finally {
      server.close();
      server.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  }
});
