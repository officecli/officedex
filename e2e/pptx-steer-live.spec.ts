import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { strFromU8, unzipSync } from "fflate";
import type { AgentTask } from "../packages/contracts/src/uiPort";
import { expect, test } from "./support/v2-desktop";
import { configureLiveGeneration, editorReady, stagePresentationAssets, submitOffice, type HostFile } from "./support/v2-generation";

// The configured provider is live. The profile and Electron user data are private.
test.use({ trace: "off", video: "off", screenshot: "off" });

const prompt = [
  "Create a new editable PowerPoint with exactly eight slides for a fictional sales review titled Alder Bay Sales Review.",
  "Audience: regional sales managers. Use only the fictional numbers here. No external research and no images.",
  "Quarter: Q3. Target: $1.2M. Actual: $1.08M. North $420k, South $360k, West $300k.",
  "Actual channel sales: Direct $680k and Partners $400k. Q4 qualified pipeline: $1.5M.",
  "Make eight slides: cover, scorecard, North, South, West, channels, pipeline, actions.",
].join(" ");

const adjustment = [
  "Adjust this presentation to exactly five slides total, including the cover.",
  "Use Alder Bay Sales Brief as the cover title. Follow it with scorecard, all three regions, channels and pipeline, and actions.",
  "Keep the fictional figures from the original request. Use no outside research or images.",
].join(" ");

function slideCount(bytes: Buffer) {
  const files = unzipSync(bytes);
  const presentation = strFromU8(files["ppt/presentation.xml"]);
  const count = [...presentation.matchAll(/<p:sldId(?=\s)/g)].length;
  expect(Object.keys(files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(count);
  return count;
}

test("steers a live fast PPT specialist from eight to five saved slides", async ({ page, hostRequest, userData }, info) => {
  test.setTimeout(12 * 60_000);
  const profilePath = process.env.OFFICEDEX_P208_BYOK_ENV;
  test.skip(!profilePath, "Requires the designated private live test profile.");
  await stagePresentationAssets(userData);
  await configureLiveGeneration(hostRequest);
  const proxy = process.env.OFFICEDEX_PPTX_LIVE_PROXY;
  if (proxy) await hostRequest("PATCH", "/v1/settings", { proxy: { enabled: true, url: proxy } });
  const profile = parseEnv(await readFile(profilePath!, "utf8"));
  const sensitive = Object.entries(profile).filter(([key, value]) => /key|token|secret|password|url/i.test(key) && value);
  const safeError = (task: AgentTask) => sensitive.reduce((text, [, value]) => text.replaceAll(value, "[redacted]"),
    task.error ?? "The Host returned no error detail.").slice(0, 350);
  const session = await submitOffice(page, "pptx", prompt);
  const projection = () => hostRequest<AgentTask>("GET", `/v1/sessions/${session}/projection`);
  await expect.poll(async () => {
    const task = await projection();
    if (task.outcome) throw new Error(`Initial PPT generation ended before steering was possible (${task.outcome}). ${safeError(task)}`);
    return task.acceptsSteering;
  }, { timeout: 30_000 }).toBe(true);
  const initial = await projection();
  const mode = page.locator('#dx-conversation [data-act="running-input-intent"]');
  await expect(mode).toBeEnabled();
  await expect(mode).toHaveAttribute("value", "steer");
  await info.attach("eight-slide-request.png", { body: await page.screenshot(), contentType: "image/png" });

  const endpoint = `/v1/sessions/${session}/turns/${initial.id}/intervene`;
  const receipt = page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === endpoint);
  const composer = page.locator('#dx-conversation textarea[data-draft="chat"]');
  await composer.fill(adjustment);
  await composer.press("Enter");
  const accepted = await receipt;
  expect(accepted.status()).toBe(202);
  await info.attach("steering-receipt.json", {
    body: JSON.stringify({ requestedSlides: 8, revisedSlides: 5, httpStatus: accepted.status() }),
    contentType: "application/json",
  });

  await expect.poll(async () => {
    const task = await projection();
    expect(task.id, "Steering must stay in the same turn").toBe(initial.id);
    if (task.outcome && task.outcome !== "completed") {
      throw new Error(`Adjusted PPT generation ended with ${task.outcome}. ${safeError(task)}`);
    }
    return task.outcome;
  }, { timeout: 7 * 60_000, intervals: [1_000, 2_000, 5_000] }).toBe("completed");
  const files = await hostRequest<HostFile[]>("GET", "/v1/files");
  const artifacts = files.filter(file => file.artifactTaskId === initial.id);
  expect(artifacts).toHaveLength(1);
  const [file] = artifacts;
  expect(slideCount(await readFile(file.path))).toBe(5);

  const opened = await editorReady(page, file, "pptx");
  const before = await opened.locator("html").evaluate(() => new URLSearchParams(location.search).get("session"));
  expect(before).toBeTruthy();
  const saved = page.waitForResponse(response => response.ok() && response.request().method() === "PATCH" &&
    new URL(response.url()).pathname === `/v1/files/${file.id}` &&
    response.request().postDataJSON()?.failure === null);
  await page.locator(`[data-act="save"][data-id="${file.id}"]`).click();
  await saved;
  const bytes = await readFile(file.path);
  expect(slideCount(bytes)).toBe(5);

  await page.locator(`[data-act="close-file"][data-id="${file.id}"]`).click();
  await expect(page.locator(`[data-tab="${file.id}"]`)).toHaveCount(0);
  await page.locator('[data-act="home"]').click();
  await page.locator(`.dx-home [data-act="open-local"][data-id="${file.id}"]`).click();
  const reopened = await editorReady(page, file, "pptx");
  const after = await reopened.locator("html").evaluate(() => new URLSearchParams(location.search).get("session"));
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  const inspection = await page.evaluate(sessionId => window.documents.editor.command(sessionId!, {
    method: "agent.exec", callId: crypto.randomUUID(), tool: "presentation.inspect", args: {},
  }), after);
  expect(inspection).toMatchObject({ slideCount: 5 });
  await info.attach("Alder-Bay-Sales-Brief.pptx", {
    body: bytes, contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  });
  await info.attach("slide-count-evidence.json", {
    body: JSON.stringify({ intervention: accepted.status(), saved: 5, reopened: 5 }),
    contentType: "application/json",
  });
});
