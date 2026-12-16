import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, TestInfo } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import type { ElectronApplication } from "playwright";
import type { SessionEvent } from "../packages/contracts/src/session-events";
import { expect, test } from "./support/v2-desktop";
import { dexComposer } from "./support/real-e2e";
import { selectApprovalMode } from "./support/v2-editing";
import {
  attachArtifact, captureTurn, configureLiveGeneration, editorReady, generatedFile, openNativeFile, partText,
  stagePresentationAssets, submitImage, submitOffice, waitForRun, type HostFile, type HostRequest, type OfficeFormat,
} from "./support/v2-generation";

const generationPrompts = {
  docx: "Write a short OfficeDex core-matrix memo about release readiness, with a heading and two paragraphs.",
  xlsx: "Build a compact OfficeDex core-matrix budget with a header row, three months and a totals row.",
  pptx: "Prepare a three-slide OfficeDex core-matrix brief covering readiness, risks and next steps.",
};
const wordParts = /^word\/document\.xml$/;
const sheetParts = /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/;
const slideParts = /^ppt\/slides\/slide\d+\.xml$/;
const generationTimeout = 12 * 60_000;

async function generate(page: Page, request: HostRequest, format: OfficeFormat) {
  await configureLiveGeneration(request);
  const id = await submitOffice(page, format, generationPrompts[format], { explicit: true });
  return generatedFile(page, request, id, format);
}

test.describe("new shell · core generation matrix", () => {
  test("generates a Word document and opens it in the real Writer", async ({ page, hostRequest }, info) => {
    test.setTimeout(generationTimeout);
    const artifact = await generate(page, hostRequest, "docx");
    expect((await partText(artifact.file.path, wordParts)).replace(/\s+/g, " ").trim().length).toBeGreaterThan(80);
    const frame = await editorReady(page, artifact.file, "docx");
    await expect(frame.locator("#canvas")).toBeVisible();
    await expect(page.getByText(/The Word editor could not start/i)).toHaveCount(0);
    await attachArtifact(info, artifact);
  });

  test("generates a workbook and opens it in the real grid", async ({ page, hostRequest }, info) => {
    test.setTimeout(generationTimeout);
    const artifact = await generate(page, hostRequest, "xlsx");
    expect((await partText(artifact.file.path, sheetParts)).trim().length).toBeGreaterThan(40);
    const frame = await editorReady(page, artifact.file, "xlsx");
    await expect(frame.locator("canvas:visible").first()).toBeVisible();
    await attachArtifact(info, artifact);
  });

  test("generates a presentation and opens it in the real deck editor", async ({ page, hostRequest, userData }, info) => {
    test.setTimeout(generationTimeout);
    await stagePresentationAssets(userData);
    const artifact = await generate(page, hostRequest, "pptx");
    expect((await partText(artifact.file.path, slideParts)).trim().length).toBeGreaterThan(40);
    await editorReady(page, artifact.file, "pptx");
    await expect(page.getByText(/Unable to open this presentation|did not produce native shapes/i)).toHaveCount(0);
    await expect(page.locator(".shell-live-deck-lock, img.shell-streamed-slide")).toHaveCount(0);
    await attachArtifact(info, artifact);
  });

  test("generates an image from the image creator", async ({ page, hostRequest, userData }, info) => {
    test.setTimeout(generationTimeout);
    await configureLiveGeneration(hostRequest, userData);
    const id = await submitImage(page, "A calm product-launch still life, soft daylight.");
    const artifact = await generatedFile(page, hostRequest, id, "img");
    expect(artifact.bytes).toBeGreaterThan(1_000);
    const head = (await readFile(artifact.file.path)).subarray(0, 12).toString("hex");
    expect(head).toMatch(/^(?:89504e470d0a1a0a|ffd8ff|47494638|52494646.{8}57454250)/);
    await attachArtifact(info, artifact);
  });
});

async function openCopy(app: ElectronApplication, request: HostRequest, userData: string, source: string, name: string) {
  const copy = path.join(path.dirname(userData), name);
  await copyFile(source, copy);
  const file = await openNativeFile(app, request, copy);
  expect(path.basename(file.path)).toBe(name);
  return file;
}

type PlannedCall = { name: string; args: object };
type RequestMessage = { role: string; content: string; tool_call_id?: string };

// Only the planner is deterministic. The Electron Host routes, approval and Kit save are real.
async function withPlanner(request: HostRequest, plan: (receipts: Map<string, string>) => PlannedCall | undefined,
  use: () => Promise<void>) {
  const token = randomUUID();
  let failure: unknown;
  const planned: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions" || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body: { messages: RequestMessage[]; stream?: boolean; tools?: { function: { name: string } }[] } =
        JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "Core matrix edit" } }],
        }));
        return;
      }
      const receipts = new Map(body.messages.filter(message => message.role === "tool")
        .map(message => [message.tool_call_id!, message.content]));
      const call = body.tools?.length ? plan(receipts) : undefined;
      if (call) {
        expect(body.tools?.map(tool => tool.function.name)).toContain(call.name);
        planned.push(call.name);
      }
      const delta = call ? { tool_calls: [{
        index: 0, id: call.name, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }] } : { content: "Finished the test edit." };
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
      })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const { port } = server.address() as { port: number };
    await request("PUT", "/v1/models", {
      type: "openai", protocol: "chat", baseUrl: `http://127.0.0.1:${port}/v1`, model: "edit-fixture", apiKey: token,
    });
    await use();
    return planned;
  } catch (error) {
    throw failure ?? error;
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}

async function approveEdit(page: Page, request: HostRequest, file: HostFile, prompt: string) {
  const original = await readFile(file.path);
  await selectApprovalMode(page, "Ask for approval");
  const composer = await dexComposer(page);
  await composer.fill(prompt);
  const submitted = captureTurn(page);
  await composer.press("Enter");
  const id = await submitted;
  await expect(composer).toHaveText("");
  const waiting = await waitForRun(page, request, id, async task => Boolean(task.question), { answerQuestions: false });
  expect(waiting.question?.text).toBe(`Apply this edit to ${file.name}?`);
  const gate = page.locator('.dx-dex-panel [data-approval="editApproval"]').filter({ hasText: waiting.question!.text });
  await expect(gate).toBeVisible();
  expect((await readFile(file.path)).equals(original)).toBe(true);
  await gate.getByRole("button", { name: "Apply", exact: true }).click();
  const task = await waitForRun(page, request, id);
  expect(task.suggestion).toMatchObject({ targetFileId: file.id, applied: true });
  return id;
}

async function assertSaved(userData: string, sessionId: string, file: HostFile, name: string) {
  const events: SessionEvent[] = (await readFile(path.join(userData, "v2", "sessions", sessionId, "session.v1.jsonl"), "utf8"))
    .trimEnd().split("\n").map(line => JSON.parse(line));
  const call = events.find(event => event.type === "client_tool.requested" && event.payload.name === name);
  if (call?.type !== "client_tool.requested") throw new Error(`Host did not dispatch ${name}`);
  expect(call.payload.fileId).toBe(file.id);
  expect(events.find(event => event.type === "client_tool.resolved" && event.payload.callId === call.payload.callId)?.payload)
    .toMatchObject({ result: { ok: true, result: { saved: true } } });
  expect(events.some(event => event.type === "artifact.changed")).toBe(false);
}

async function attachEdit(info: TestInfo, file: HostFile) {
  await info.attach("saved-file", { body: JSON.stringify({ name: file.name, size: (await readFile(file.path)).byteLength }),
    contentType: "application/json" });
}

test.describe("new shell · core editing matrix", () => {
  test("edits the Word document in place and writes it back", async ({ app, page, hostRequest, userData }, info) => {
    test.setTimeout(generationTimeout + 180_000);
    const { file: source } = await generate(page, hostRequest, "docx");
    const file = await openCopy(app, hostRequest, userData, source.path, "matrix-runner-docx.docx");
    const frame = await editorReady(page, file, "docx");
    await expect(frame.locator("#canvas")).toBeVisible();
    const xml = strFromU8(unzipSync(await readFile(file.path))["word/document.xml"]);
    const runs = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]+)<\/w:t>/g)].map(match => match[1])
      .filter(text => text.trim().length >= 8 && !text.includes("&"));
    const bodyBefore = await partText(file.path, wordParts);
    const query = runs.map(text => text.slice(0, 160).trim()).sort((a, b) => b.length - a.length)
      .find(text => bodyBefore.indexOf(text) === bodyBefore.lastIndexOf(text));
    expect(query, "the generated document has no unique run to replace").toBeTruthy();
    const replacement = "OFFICEDEX E2E EDIT";
    const planned = await withPlanner(hostRequest, receipts => receipts.has("word_replaceExact") ? undefined : {
      name: "word_replaceExact", args: { find: query, text: replacement },
    }, async () => {
      const session = await approveEdit(page, hostRequest, file, "Rewrite that sentence for the core matrix.");
      await page.locator(`#dx-sidebar [data-act=open-chat][data-id="${session}"]`).click();
      const conversation = page.locator("#dx-conversation");
      const applied = { name: `${file.name} Your approved changes have been applied.`, exact: true };
      const card = conversation.locator(".dx-agent-run").filter({ has: page.getByRole("button", applied) });
      await expect(card.getByRole("button", applied)).toBeVisible();
      const review = card.getByRole("button", { name: "Review changes", exact: true });
      await expect(review).toBeVisible();
      await review.click();
      await expect(card.getByRole("button", { name: "Revert", exact: true })).toBeEnabled();
      await assertSaved(userData, session, file, "word.replaceExact");
    });
    expect(planned).toEqual(["word_replaceExact"]);
    const body = await partText(file.path, wordParts);
    expect(body).toContain(replacement);
    expect(body).not.toContain(query!);
    expect(await partText(source.path, wordParts)).toContain(query!);
    await attachEdit(info, file);
  });

  test("edits the workbook in the grid and saves it", async ({ app, page, hostRequest, userData }, info) => {
    test.setTimeout(generationTimeout + 180_000);
    const { file: source } = await generate(page, hostRequest, "xlsx");
    const file = await openCopy(app, hostRequest, userData, source.path, "matrix-runner-xlsx.xlsx");
    const frame = await editorReady(page, file, "xlsx");
    const grid = frame.locator("canvas:visible").first();
    await expect(grid).toBeVisible();
    const marker = "E2EMATRIX42";
    await grid.dblclick({ position: { x: 360, y: 350 } });
    await page.keyboard.type(marker);
    await page.keyboard.press("Enter");
    await expect.poll(() => frame.locator("body").evaluate(async (_, module) =>
      JSON.stringify(await (await import(module)).readSheetContent()), "/mount.mjs")).toContain(marker);
    await page.locator("[data-act=save]").click();
    await expect.poll(() => partText(file.path, sheetParts), { timeout: 60_000 }).toContain(marker);
    await expect(page.locator('[data-act="save"]')).toHaveAttribute("data-status", "saved");
    expect(await partText(source.path, sheetParts)).not.toContain(marker);
    await attachEdit(info, file);
  });

  test("edits the presentation in place and writes it back", async ({ app, page, hostRequest, userData }, info) => {
    test.setTimeout(180_000);
    const fixture = fileURLToPath(new URL("./fixtures/qa26/original.pptx", import.meta.url));
    const file = await openCopy(app, hostRequest, userData, fixture, "matrix-runner-pptx.pptx");
    await editorReady(page, file, "pptx");
    await expect(page.locator('[data-testid="shell-live-deck"], img.shell-streamed-slide')).toHaveCount(0);
    await withPlanner(hostRequest, receipts => {
      if (receipts.has("presentation_runScript")) return;
      const inspected = receipts.get("presentation_inspect");
      if (!inspected) return { name: "presentation_inspect", args: {} };
      const [slide] = JSON.parse(inspected).slides;
      const title = slide.shapes.find((shape: { text: string; textEditable: boolean }) =>
        shape.text === "After shortcut" && shape.textEditable);
      expect(title).toBeTruthy();
      return { name: "presentation_runScript", args: { operations: [{
        op: "replaceShapeText", slideId: slide.id, shapeId: title.id, expectedText: title.text, text: "Hello World",
      }] } };
    }, async () => {
      const session = await approveEdit(page, hostRequest, file, "Change slide 1's title to Hello World");
      await assertSaved(userData, session, file, "presentation.runScript");
    });
    const text = await partText(file.path, slideParts);
    expect(text).toContain("Hello World");
    expect(text).not.toContain("After shortcut");
    expect(text).toContain("Shortcut save body.");
    await attachEdit(info, file);
  });
});
