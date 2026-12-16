import { expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import type { EditorClientTool } from "../../packages/contracts/src/editor-bridge";

type HostRequest = <T = unknown>(method: string, route: string, body?: unknown) => Promise<T>;
type Message = { role: string; content?: unknown };
type Call = { name: string; args: Record<string, unknown> };
export type JournalEvent = { type: string; sessionId: string; payload: Record<string, unknown> };

export const fixture = (name: string) => path.resolve("e2e/fixtures", name);
export const officeXml = (bytes: Uint8Array, parts: RegExp) =>
  Object.entries(unzipSync(bytes)).filter(([name]) => parts.test(name)).map(([, data]) => strFromU8(data)).join("\n");

export async function realEditor(page: Page, title: string, suite: "presentation" | "document" | "sheet") {
  const iframe = page.locator("iframe").filter({ visible: true }).and(page.getByTitle(title, { exact: true }));
  await expect(iframe).toBeVisible({ timeout: 15_000 });
  const frame = iframe.contentFrame();
  const ready = frame.locator(`html[data-ready="${suite}"]`);
  await ready.waitFor({ state: "attached", timeout: 25_000 });
  const id = await ready.evaluate(() => new URL(location.href).searchParams.get("session"));
  expect(id).toBeTruthy();
  return { iframe, frame, id: id! };
}

export async function editorTool<T>(page: Page, id: string, payload: EditorClientTool): Promise<T> {
  return await page.evaluate(({ id, payload }) => window.documents.editor.command(id, {
    method: "agent.exec", callId: crypto.randomUUID(), ...payload,
  }), { id, payload }) as T;
}

export async function selectApprovalMode(
  page: Page,
  mode: "Ask for approval" | "Approve for me" | "Full access",
  scope: "panel" | "home" = "panel",
) {
  const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
  if (await notice.isVisible()) await notice.click();
  let container = page.locator(".dx-home-composer");
  if (scope === "panel") {
    const panel = page.locator(".dx-dex-panel");
    if (!await panel.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
    container = panel;
  }
  const picker = container.locator('[data-act="approval-picker"]:visible');
  await expect(picker).toBeVisible({ timeout: 10_000 });
  if ((await picker.getAttribute("aria-label")) === mode) return;
  await picker.click();
  const menu = page.locator("#dx-layers .dx-approval-menu");
  await expect(menu).toBeVisible({ timeout: 5_000 });
  await menu.getByRole("menuitemradio", { name: new RegExp(mode) }).click();
  await expect(picker).toHaveAttribute("aria-label", mode);
}

export async function sendEditorPrompt(
  page: Page,
  prompt: string,
  options?: { approvalMode?: "Ask for approval" | "Approve for me" | "Full access" },
) {
  const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
  if (await notice.isVisible()) await notice.click();
  const panel = page.locator(".dx-dex-panel");
  if (!await panel.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
  if (options?.approvalMode) await selectApprovalMode(page, options.approvalMode, "panel");
  const composer = panel.locator("[data-draft]:visible");
  await expect(composer).toBeEditable();
  await composer.fill(prompt);
  await composer.press("Enter");
  await expect(composer).toHaveText("");
}

export async function applyReview(page: Page, file: string, verify: () => Promise<void>) {
  const gate = page.locator('[data-approval="editApproval"]:visible').filter({ hasText: `Apply this edit to ${file}?` });
  await expect(gate).toBeVisible({ timeout: 15_000 });
  await expect(gate.getByRole("button", { name: "Don't allow", exact: true })).toBeVisible();
  await expect(gate.locator('button[type="submit"]')).toHaveCount(0);
  await verify();
  await gate.getByRole("button", { name: "Apply", exact: true }).click();
}

export async function journal(userData: string): Promise<JournalEvent[]> {
  const root = path.join(userData, "v2", "sessions");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(entries.filter(entry => entry.isDirectory())
    .map(entry => readFile(path.join(root, entry.name, "session.v1.jsonl"), "utf8").catch(() => "")));
  return files.flatMap(file => file.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line)));
}

export async function editingModel(hostRequest: HostRequest, next: (messages: Message[]) => Call | undefined | Promise<Call | undefined>) {
  const errors: Error[] = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const call = body.tools?.length ? await next(body.messages) : undefined;
      if (call && !body.tools?.some(tool => tool.function.name === call.name)) {
        throw new Error(`Host did not offer ${call.name}`);
      }
      const delta = call ? { tool_calls: [{
        index: 0, id: randomUUID(), type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }] } : { content: "Finished the fixture edit." };
      const data = { choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
      response.writeHead(200, { "Content-Type": "text/event-stream" })
        .end(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      errors.push(error as Error);
      response.writeHead(400).end();
    }
  });
  const close = async () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address() as { port: number };
    await hostRequest("PUT", "/v1/models", {
      type: "openai", protocol: "chat", model: "editing-fixture", apiKey: randomUUID(),
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { close, errors };
}
