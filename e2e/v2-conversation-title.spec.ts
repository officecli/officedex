import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./support/v2-desktop";

test("opening a historical chat only tidies a known prompt title on this device", async ({ page, userData, hostRequest }) => {
  const { id: folderId } = await hostRequest<{ id: string }>("POST", "/v1/folders", { name: "Sales" });
  const prompt = "1 帮我创建一个销售统计 demo 表格";
  const compact = "创建销售统计示例表";
  const ids: string[] = [];
  for (const source of ["automatic", "manual", "legacy-v1"]) {
    const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { folderId, title: prompt });
    ids.push(id);
    const file = path.join(userData, "v2", "sessions", id, "session.v1.jsonl");
    const header = JSON.parse(await readFile(file, "utf8"));
    if (source === "legacy-v1") header.payload.origin = source;
    const user = { ...header, seq: 2, type: "user.message", payload: { messageId: "first", text: prompt } };
    await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(user)}\n`);
  }
  await page.evaluate(id => {
    const key = "officedex.shell.library.v1";
    const meta = JSON.parse(localStorage.getItem(key) || '{"chats":{},"projects":{}}');
    meta.chats[id] = { name: "我的销售表" };
    localStorage.setItem(key, JSON.stringify(meta));
  }, ids[1]);
  await page.reload();
  const recent = page.locator("#dx-recent-conversations");
  const row = (id: string) => recent.locator(`button[data-id="${id}"]`).first();
  await expect(row(ids[0])).toContainText(prompt);
  for (const [index, expected] of [compact, "我的销售表", prompt].entries()) {
    await row(ids[index]).click();
    await expect(page.locator(".dx-conversation-title")).toHaveText(expected);
    await expect(row(ids[index])).toContainText(expected);
    await expect(page.locator("#dx-conversation").getByText(prompt, { exact: true }).last()).toBeVisible();
    await expect(page.locator(`[data-project="${folderId}"] [data-act=open-chat][data-id="${ids[index]}"]`)).toContainText(expected);
  }
  await page.reload();
  await expect(row(ids[0])).toContainText(compact);
});

test("the first request names the chat and subsequent turns keep its name", async ({ page, hostRequest }) => {
  const prompt = "请帮我分析这个销售统计示例";
  const title = "分析销售统计示例";
  const titlePrompts: string[] = [];
  const delayed = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      titlePrompts.push(body.messages.at(-1).content);
      await delayed.promise;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: title }, finish_reason: "stop" }] }));
    } else {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"收到。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", model: "fixture",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: randomUUID() });
    // The renderer has already loaded its default before this direct Host write.
    await page.reload();
    await expect(page.locator(".dx-home-composer [data-act=model-picker]")).toHaveText("fixture", { timeout: 5000 });
    const composer = page.locator("textarea[data-draft]:visible").first();
    await composer.fill(prompt);
    await composer.press("Enter");
    const pane = page.locator("#dx-conversation");
    await expect(pane.getByText("收到。", { exact: true }).first()).toBeVisible();
    delayed.resolve();
    await expect(pane.locator("h2")).toHaveText(title);
    await expect(page.locator(".dx-sidebar-chat-name").filter({ hasText: title }).first()).toBeVisible();
    await expect(pane.getByText(prompt, { exact: true })).toBeVisible();
    await composer.fill("修改 G10 为 200");
    await composer.press("Enter");
    await expect(pane.getByText("修改 G10 为 200", { exact: true })).toBeVisible();
    await page.reload();
    await page.locator(".dx-sidebar-chat-name").filter({ hasText: title }).first().click();
    await expect(pane.locator("h2")).toHaveText(title);
    await page.getByRole("button", { name: `Manage ${title}` }).first().click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const name = page.locator("#dx-modal input");
    await expect(name).toBeFocused();
    await expect(name).toHaveCSS("outline-style", "none");
    await expect(name).toHaveCSS("box-shadow", "none");
    await name.fill("销售复核");
    await name.press("Enter");
    await expect(pane.locator("h2")).toHaveText("销售复核");
    await expect(page.locator(".dx-sidebar-chat-name").filter({ hasText: "销售复核" }).first()).toBeVisible();
    expect(titlePrompts).toEqual([prompt]);
  } finally {
    delayed.resolve();
    server.closeAllConnections();
    server.close();
  }
});
