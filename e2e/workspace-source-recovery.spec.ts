import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSessionDisk } from "../packages/harness-core/src/session-disk";
import { SessionStore } from "../packages/harness-core/src/session-store";
import { expect, test } from "./support/v2-desktop";

test("three empty lookups restore as one source step and accept a pasted follow-up in the same chat", async ({ page, hostRequest, userData }) => {
  const title = "Patch notes";
  const { id } = await hostRequest<{ id: string }>("POST", "/v1/sessions", { title, folderId: "folder:default" });
  const disk = createSessionDisk(path.join(userData, "v2", "sessions"), fs, DatabaseSync);
  const store = new SessionStore(disk);
  const turnId = "research";
  store.append(id, { type: "user.message", payload: { messageId: "ask", text: "Find patch notes" } });
  store.append(id, { type: "turn.start", payload: { turnId, messageId: "ask", documentType: "pptx" } });
  for (const stepId of ["one", "two", "three"]) {
    store.append(id, { type: "step.start", payload: { turnId, stepId, label: "Model request" } });
    store.append(id, { type: "tool.call", payload: { turnId, callId: stepId, name: "web_search", args: { query: `query ${stepId}` } } });
    store.append(id, { type: "tool.result", payload: { turnId, callId: stepId, text: JSON.stringify({ results: [] }) } });
    store.append(id, { type: "step.end", payload: { turnId, stepId } });
  }
  store.append(id, { type: "turn.end", payload: { turnId, outcome: "completed" } });
  await page.reload();
  await page.locator(`#dx-sidebar button[data-id="${id}"]`).first().click();
  await expect(page.getByText("No sources found.", { exact: false })).toBeVisible();
  const source = page.getByRole("button", { name: "Paste source" });
  const composer = page.locator("#dx-conversation textarea:visible").last();
  await composer.fill("Official excerpt: ");
  await source.click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Official excerpt: ");
  const message = "Official excerpt: update improves worksheet export.";
  await composer.fill(message);
  await composer.press("Enter");
  await expect.poll(() => store.read(id).filter(event => event.type === "user.message" && event.payload.text === message).length).toBe(1);
});
