import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchDesktop, requestDesktopHost } from "./support/v2-desktop";
import { blankOfficeFile } from "../apps/host/src/library-blank.mjs";

test("MCP workspace, built-in Obsidian vaults, slash pills, read and approved note creation", async ({}, info) => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-mcp-obsidian-"));
  const data = path.join(root, "data");
  const vaultA = path.join(root, "Notes");
  const vaultB = path.join(root, "Archive");
  const obsidianConfigPath = path.join(root, "obsidian.json");
  await mkdir(path.join(vaultA, "Projects"), { recursive: true });
  await mkdir(path.join(vaultA, ".obsidian"), { recursive: true });
  await mkdir(vaultB, { recursive: true });
  await writeFile(
    path.join(vaultA, "Projects/Roadmap.md"),
    "---\ntitle: Q3 Roadmap\ntags: [planning, release]\n---\n\nTracking [[Obsidian MCP]] and #obsidian rollout.\n",
  );
  await writeFile(
    path.join(vaultA, "Obsidian MCP.md"),
    "# Obsidian MCP\n\nSee [[Projects/Roadmap]] for milestones.\n",
  );
  await writeFile(path.join(vaultA, ".obsidian/secret.md"), "TOP_SECRET_CONFIG");
  await writeFile(path.join(vaultB, "Ideas.md"), "# Archive\n\n#archive backlog.\n");
  await writeFile(
    obsidianConfigPath,
    JSON.stringify({ vaults: { v1: { path: vaultA, open: true, ts: Date.now() } } }),
  );

  const localSecret = randomUUID();
  let mode: "read" | "create" = "read";
  let preloadedPrompt = "";
  let readToolResult = "";

  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const bytes = Buffer.concat(parts);
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname.startsWith("/v1/")) {
      const body = JSON.parse(bytes.toString());
      const systemMsg = body.messages.find((m: any) => m.role === "system")?.content ?? "";
      if (systemMsg.includes("explicitly requested using these MCP")) preloadedPrompt = systemMsg;
      const toolMsgs = body.messages.filter((m: any) => m.role === "tool");
      const step = toolMsgs.length;
      if (mode === "read" && step >= 2) {
        readToolResult = String(toolMsgs.at(-1)?.content ?? "");
      }
      const args = mode === "create"
        ? {
          serverId: "builtin-obsidian",
          toolName: "obsidian_create_note",
          ...(step && { arguments: { vault: "Notes", path: "Inbox/Summary.md", content: "# Summary\n\nSynced from OfficeDex.\n" } }),
        }
        : {
          serverId: "builtin-obsidian",
          toolName: "obsidian_read_note",
          ...(step && { arguments: { vault: "Notes", path: "Obsidian MCP.md" } }),
        };
      const delta = step >= 2
        ? { content: "Done" }
        : {
          tool_calls: [{
            index: 0,
            id: `obsidian-${mode}-${step}`,
            type: "function",
            function: { name: step ? "mcp_call_tool" : "mcp_describe_tool", arguments: JSON.stringify(args) },
          }],
        };
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: step >= 2 ? "stop" : "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let app;
  try {
    app = await launchDesktop(data, {
      LANG: "en_US.UTF-8",
      OFFICEDEX_OBSIDIAN_CONFIG_PATH: obsidianConfigPath,
    });
    await app.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] });
    }, vaultB);
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    const request = requestDesktopHost(page);
    const route = "/v1/mcp/servers/builtin-obsidian";
    await expect(request("DELETE", route)).rejects.toThrow("403");
    await request("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture", baseUrl: base + "/v1", apiKey: randomUUID() });
    const project = await request<{ id: string; path: string }>("POST", "/v1/folders", { name: "Q3 Planning" });
    const budgetDoc = path.join(project.path, "Budget.docx");
    await writeFile(budgetDoc, Buffer.from(blankOfficeFile("doc")));
    await request("POST", "/v1/files", { path: budgetDoc, folderId: project.id });
    await page.reload();
    const dismiss = async () => {
      const notice = page.getByRole("button", { name: "Got it" });
      if (await notice.isVisible()) await notice.click();
    };
    await dismiss();
    await page.locator("#dx-sidebar [data-act=settings]").click();
    await page.getByText("Connections & permissions", { exact: true }).click();
    await page.locator("[data-act=manage-mcps]").click();
    const panel = page.getByRole("region", { name: "MCPs" });
    const obsidian = panel.locator('[data-server="builtin-obsidian"]');
    await expect(obsidian).toContainText("Obsidian");
    await expect(obsidian).toContainText("Built-in");
    await expect(obsidian).toHaveAttribute("data-status", "needs_setup");
    await expect(obsidian.locator('[data-act="mcp-select-vault"]')).toBeVisible();

    // Browse directory keeps remote HTTP OAuth 2.1 presets (e.g. Notion).
    await panel.getByText("Browse directory").click();
    await panel.getByRole("searchbox").fill("Notion");
    await panel.getByText("Configure").click();
    await expect(panel.getByLabel("Server URL")).toHaveValue("https://mcp.notion.com/mcp");
    await panel.getByText("Cancel").click();

    // JSON import + STDIO stderr diagnostics + secret redaction.
    await panel.locator("[data-act=mcp-add]").click();
    await page.getByText("Import mcpServers JSON").click();
    await panel.getByRole("textbox").fill(JSON.stringify({
      mcpServers: {
        broken: { command: process.execPath, args: ["-e", "console.error('fixture failure'); process.exit(1)"], env: { KEY: localSecret } },
      },
    }));
    await panel.getByText("broken", { exact: true }).waitFor();
    await panel.locator("[data-act=mcp-import]").click();
    await panel.getByText("broken", { exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("fixture failure");
    await panel.getByText("Reconnect").click();
    await expect(panel.getByRole("alert")).toContainText("fixture failure");
    await panel.getByText("Back").click();

    // Configure Obsidian built-in vaults: one-click confirm candidate + native folder picker.
    await obsidian.locator('[data-act="mcp-select-vault"]').click();
    await expect(panel.locator("[data-act=mcp-remove]")).toHaveCount(0);
    const candidateRow = panel.locator("[data-candidate-vault]").first();
    await expect(candidateRow).toContainText("Notes");
    await candidateRow.locator('[data-act="mcp-confirm-vault"]').click();
    await expect(candidateRow.locator('[data-act="mcp-confirm-vault"]')).toBeDisabled();
    await panel.locator('[data-act="mcp-pick-vault"]').click();
    await expect(panel.locator("[data-vault-path]")).toHaveCount(2);
    await panel.getByText("Save", { exact: true }).click();
    await expect(obsidian).toHaveAttribute("data-status", "ready");

    const layout = await obsidian.evaluate(row => {
      const title = row.querySelector(".dx-mcp-title")!.getBoundingClientRect();
      const meta = row.querySelector(".dx-mcp-meta")!.getBoundingClientRect();
      return {
        aligned: Math.abs(title.left - meta.left) < 2 && title.left - row.getBoundingClientRect().left < 16,
        separate: meta.top >= title.bottom - 1,
      };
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

    // Inspector shows all 6 Obsidian tools (and no delete tool).
    await obsidian.getByText("Obsidian").click();
    await expect(panel.getByText("Startup", { exact: true })).toBeVisible();
    await expect(panel.locator("details")).toHaveCount(6);
    await expect(panel).not.toContainText("delete");
    await panel.getByText("obsidian_read_note", { exact: true }).click();
    await expect(panel.locator("details[open] pre")).toContainText("path");
    await page.screenshot({ path: info.outputPath("inspector.png") });

    // Secret redaction check.
    const snapshot = await request("GET", "/v1/mcp/servers");
    const disk = await readFile(path.join(data, "v2/mcp-servers.json"), "utf8");
    expect((disk + JSON.stringify(snapshot)).includes(localSecret)).toBe(false);

    // Slash menu (Antigravity compact rows) + inline atomic ProseMirror pills.
    await page.locator("#dx-sidebar [data-act=new-conversation]").click();
    const homeInput = page.locator(".dx-home-composer [data-draft]");
    await homeInput.click();
    await homeInput.pressSequentially("Use /");
    const slashMenu = page.locator(".dx-skill-command-menu");
    await expect(slashMenu).toBeVisible();
    await slashMenu.screenshot({ path: info.outputPath("slash-menu-all.png") });
    await homeInput.pressSequentially("Obs");
    const slashOption = page.locator('[data-act="mcp-slash-select"][data-id="builtin-obsidian"]');
    await expect(slashOption).toBeVisible();
    await expect(slashOption.locator(".dx-slash-match")).toHaveText("Obs");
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
    const mcpPill = page.locator('.dx-home-composer .dx-inline-token[data-mcp="builtin-obsidian"]');
    await expect(mcpPill).toContainText("Obsidian");
    await expect(mcpPill.locator("button")).toHaveCount(0);
    await expect(mcpPill.locator("svg")).toHaveCount(1);
    await homeInput.pressSequentially(" to find Q3 roadmap");
    await page.locator(".dx-home-composer").screenshot({ path: info.outputPath("composer-mcp.png") });
    // Single Backspace removes the inline pill atomically.
    await homeInput.fill("/Obs");
    await page.locator('[data-act="mcp-slash-select"][data-id="builtin-obsidian"]').click();
    await expect(mcpPill).toBeVisible();
    await homeInput.press("Backspace");
    await expect(mcpPill).toHaveCount(0);

    // Mixed inline /Obsidian + @Budget.docx tokens in composer.
    const files = await request<{ id: string; name: string; path: string }[]>("GET", "/v1/files");
    const file = files.find(item => item.name === "Budget.docx")!;
    await homeInput.fill("Use /Obs");
    await page.locator('[data-act="mcp-slash-select"][data-id="builtin-obsidian"]').click();
    await homeInput.pressSequentially(" to compare @Budget");
    await page.getByRole("listbox", { name: "Files to add to this message" }).getByText("Budget.docx").click();
    const filePill = page.locator(`.dx-home-composer .dx-inline-token[data-mention="${file.id}"]`);
    await expect(mcpPill).toBeVisible();
    await expect(filePill).toContainText("Budget.docx");
    await expect(filePill.locator("button")).toHaveCount(0);
    await expect(filePill.locator("svg")).toHaveCount(1);
    await homeInput.pressSequentially(" and summarize");
    await page.locator(".dx-home-composer").screenshot({ path: info.outputPath("composer-inline-mixed.png") });

    // Helper for agent turns.
    async function runTurn(turnMode: "read" | "create", mcpServerIds?: string[]) {
      mode = turnMode;
      const { id } = await request<{ id: string }>("POST", "/v1/sessions", { title: "Obsidian", folderId: "folder:default" });
      await request("POST", `/v1/sessions/${id}/turns`, {
        text: turnMode === "create" ? "Create summary note" : "Read Obsidian MCP note",
        ...(mcpServerIds?.length && { mcpServerIds }),
        messageId: randomUUID(),
        approvalMode: turnMode === "create" ? "ask" : "full",
      });
      const events = async () => (await readFile(path.join(data, `v2/sessions/${id}/session.v1.jsonl`), "utf8"))
        .trimEnd().split("\n").map(line => JSON.parse(line));
      if (turnMode === "create") {
        await expect.poll(async () => (await events()).find(e => e.type === "gate.requested")?.payload.kind).toBe("mcp_approval");
        expect(existsSync(path.join(vaultA, "Inbox/Summary.md"))).toBe(false);
        await page.reload();
        await dismiss();
        const chat = page.locator(`[data-act=open-chat][data-id="${id}"]`);
        const toggle = page.locator('[data-project="folder:default"] [data-act=toggle-project]').first();
        await expect(chat.or(toggle).first()).toBeVisible();
        if (!await chat.isVisible()) await toggle.click();
        await chat.click();
        const form = page.locator('[data-approval="mcpApproval"]:visible');
        await expect(form).toContainText("obsidian_create_note");
        await form.getByRole("button", { name: "Allow", exact: true }).click();
      }
      await expect.poll(async () => (await events()).find(e => e.type === "turn.end")?.payload.outcome).toBe("completed");
    }

    // Turn 1: explicit /Obsidian preloads tool schema and reads note with wikilinks + backlinks.
    await runTurn("read", ["builtin-obsidian"]);
    expect(preloadedPrompt).toContain("obsidian_read_note");
    expect(preloadedPrompt).toContain("obsidian_create_note");
    expect(readToolResult).toContain("Projects/Roadmap.md");
    expect(readToolResult).toContain("Projects/Roadmap");
    expect(readToolResult).not.toContain("TOP_SECRET_CONFIG");

    // Turn 2: write tool goes through mcp_approval gate and writes real .md note to disk.
    await runTurn("create");
    const createdNote = await readFile(path.join(vaultA, "Inbox/Summary.md"), "utf8");
    expect(createdNote).toContain("Synced from OfficeDex.");
  } finally {
    try { await app?.close(); } finally {
      server.close();
      server.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  }
});
