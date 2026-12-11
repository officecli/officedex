import { chooseWorkspaceValue } from "./support/workspace-choice";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import type { SessionEvent } from "../packages/contracts/src/session-events";
import type { AgentTask } from "../packages/contracts/src/uiPort";
import { expect, test } from "./support/v2-desktop";
import { configureLiveGeneration, partText, stagePresentationAssets, submitOffice, type HostFile } from "./support/v2-generation";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("adjusts a live five-slide deck and sends the queued deck only after it completes", async ({ page, hostRequest, userData }, info) => {
  test.setTimeout(14 * 60_000);
  await stagePresentationAssets(userData);
  await configureLiveGeneration(hostRequest);
  const proxy = process.env.OFFICEDEX_PPTX_LIVE_PROXY;
  if (proxy) await hostRequest("PATCH", "/v1/settings", { proxy: { enabled: true, url: proxy } });
  const session = await submitOffice(page, "pptx",
    "Create a PowerPoint presentation with exactly five slides and no images. Use Harbor Inventory as the first slide title. Cover inventory intake, counts, reconciliation, and handoff on slides two to five.");
  const projection = () => hostRequest<AgentTask>("GET", `/v1/sessions/${session}/projection`);
  const composer = page.locator('#dx-conversation textarea[data-draft="chat"]');
  const mode = page.locator('#dx-conversation [data-act="running-input-intent"]');
  await expect(mode).toHaveAttribute("value", "steer");
  const first = await projection();
  const steering = page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === `/v1/sessions/${session}/turns/${first.id}/intervene`);
  await composer.fill("Change the title on slide one to Bay Inventory Compass. Keep exactly five slides and no images.");
  await composer.press("Enter");
  expect((await steering).status()).toBe(202);
  await expect(composer).toHaveValue("");

  await chooseWorkspaceValue(mode, "queue");
  const queued = page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === `/v1/sessions/${session}/turns`);
  const followup = "Create a separate new PowerPoint presentation with exactly five slides and no images. Use Orchard Dispatch Ledger as the first slide title. Cover harvest routing on the other slides.";
  await composer.fill(followup);
  await composer.press("Enter");
  const receipt = await queued;
  expect(receipt.status()).toBe(202);
  expect(receipt.request().postDataJSON()).toMatchObject({ intent: "queue", generation: { documentType: "pptx" } });
  await expect(page.getByRole("list", { name: "Queued messages" })).toContainText(followup);
  expect((await projection()).id).toBe(first.id);

  await expect.poll(async () => {
    const task = await projection();
    if (task.outcome === "failed") throw new Error(task.error || "Deck generation failed");
    return task.id !== first.id && task.outcome === "completed" && task.history?.some(run => run.id === first.id && run.outcome === "completed");
  }, { timeout: 11 * 60_000, intervals: [1_000, 2_000, 5_000] }).toBe(true);
  const second = await projection();
  const journal = await readFile(join(userData, "v2", "sessions", session, "session.v1.jsonl"), "utf8");
  const events: SessionEvent[] = journal.trim().split("\n").map(line => JSON.parse(line));
  const queuedMessage = events.find(event => event.type === "user.message" && event.payload.intent === "queue" &&
    event.payload.text === followup);
  const firstEnd = events.find(event => event.type === "turn.end" && event.payload.turnId === first.id &&
    event.payload.outcome === "completed");
  const secondStart = events.find(event => event.type === "turn.start" && event.payload.turnId === second.id);
  expect(queuedMessage).toBeDefined();
  expect(firstEnd).toBeDefined();
  expect(secondStart?.type === "turn.start" && secondStart.payload.messageId).toBe(receipt.request().postDataJSON().messageId);
  expect(queuedMessage!.seq).toBeLessThan(firstEnd!.seq);
  expect(firstEnd!.seq).toBeLessThan(secondStart!.seq);
  await info.attach("queue-order.json", {
    body: JSON.stringify({ queued: queuedMessage!.seq, firstCompleted: firstEnd!.seq, queuedTurnStarted: secondStart!.seq }),
    contentType: "application/json",
  });
  const files = await hostRequest<HostFile[]>("GET", "/v1/files");
  const slide = /^ppt\/slides\/slide\d+\.xml$/;
  for (const [turn, title, other] of [
    [first.id, "Bay Inventory Compass", "Orchard Dispatch Ledger"],
    [second.id, "Orchard Dispatch Ledger", "Bay Inventory Compass"],
  ]) {
    const artifacts = files.filter(file => file.artifactTaskId === turn);
    expect(artifacts).toHaveLength(1);
    const [{ path }] = artifacts;
    const bytes = await readFile(path);
    const parts = unzipSync(bytes);
    expect(Object.keys(parts).filter(name => slide.test(name))).toHaveLength(5);
    expect(strFromU8(parts["ppt/presentation.xml"]).match(/<p:sldId(?=\s)/g)).toHaveLength(5);
    expect(await partText(path, /^ppt\/slides\/slide1\.xml$/)).toContain(title);
    expect(await partText(path, slide)).not.toContain(other);
    await info.attach(`${title}.pptx`, { body: bytes, contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
  }
});
