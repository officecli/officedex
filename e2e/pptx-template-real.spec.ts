import { createHash } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import type { PptxTemplateAssetSummary } from "../apps/shell/src/shared/pptxTemplates";
import type { SessionEvent } from "../packages/contracts/src/session-events";
import { expect, test } from "./support/v2-desktop";
import { configureLiveGeneration, generatedFile } from "./support/v2-generation";

const defaultSource = fileURLToPath(new URL("./fixtures/qa24/known-good.pptx", import.meta.url));
const mode = "fast";
const topic = `模板体验验收 ${mode}`;

function canvasSize(parts: Record<string, Uint8Array>) {
  const tag = strFromU8(parts["ppt/presentation.xml"]).match(/<(?:[\w]+:)?sldSz\b[^>]*>/)?.[0];
  return [tag?.match(/\bcx="(\d+)"/)?.[1], tag?.match(/\bcy="(\d+)"/)?.[1]];
}

test("real template learning, and generation from a / reference", async ({ app, page, hostRequest, userData }, info) => {
  test.setTimeout(15 * 60_000);
  const source = path.resolve(process.env.OFFICEDEX_TEMPLATE_FIXTURE || defaultSource);
  const sourceBytes = await readFile(source);
  await configureLiveGeneration(hostRequest);
  await page.reload();

  await page.locator("#dx-sidebar [data-act=skills]").click();
  await page.locator("[data-act=skill-open-templates]").click();
  await page.locator("[data-act=skill-upload]").first().click();
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
  }, source);
  await page.locator("#dx-modal [data-act=skill-pick]").click();
  const [learned] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/v1/pptx-templates" &&
      response.request().method() === "POST", { timeout: 180_000 }),
    page.locator("#dx-modal [data-act=skill-learn]").click(),
  ]);
  expect(learned.status(), "Host template import").toBe(201);
  const template: PptxTemplateAssetSummary = await learned.json();
  const templates = await hostRequest<PptxTemplateAssetSummary[]>("GET", "/v1/pptx-templates");
  await info.attach("template-catalogue", { body: JSON.stringify({ templates }, null, 2), contentType: "application/json" });
  expect(templates).toEqual([template]);
  expect(await readFile(path.join(template.localAssetDir, "source.pptx"))).toEqual(sourceBytes);
  expect(template.sourceSha256).toBe(createHash("sha256").update(sourceBytes).digest("hex"));

  expect(template.status, template.warnings.join("\n")).toBe("ready");
  expect(template.pageCount).toBeGreaterThan(0);
  await expect(page.locator("[data-act=skill-use]").first()).toBeVisible({ timeout: 180_000 });
  await page.screenshot({ path: info.outputPath("template-imported.png") });
  expect((await readFile(path.join(template.localAssetDir, "source.mop/content.json"))).length).toBeGreaterThan(0);
  const facts = JSON.parse(await readFile(path.join(template.localAssetDir, "template-facts.json"), "utf8"));
  const handbook = JSON.parse(await readFile(path.join(template.localAssetDir, "skill/handbook.json"), "utf8"));
  const profile = JSON.parse(await readFile(path.join(template.localAssetDir, "visual-profile.json"), "utf8"));
  const library = JSON.parse(await readFile(path.join(template.localAssetDir, "layout-library.json"), "utf8"));
  expect(facts.pageCount).toBe(template.pageCount);
  expect(facts.slides.length).toBeGreaterThan(0);
  expect(handbook.pages.length).toBeGreaterThan(0);
  expect(profile.canvas).toEqual(facts.canvas);
  expect(profile.palette).toEqual(expect.arrayContaining(facts.palette.filter((color: string) => /^#[0-9a-f]{6}$/i.test(color))));
  expect(library.layouts.length).toBeGreaterThan(0);
  expect(library.layouts.every((layout: { sourceSlides: number[] }) =>
    layout.sourceSlides.every(index => facts.slides.some((slide: { index: number }) => slide.index === index)))).toBe(true);

  await page.getByRole("button", { name: "OfficeDex Home", exact: true }).click();
  const input = page.locator(".dx-home-composer textarea[data-draft]");
  await input.click();
  await input.pressSequentially("/");
  await page.locator("#dx-layers .dx-skill-command-menu [data-act=skill-select]").first().click();
  await input.pressSequentially(`请使用所选模板制作恰好 3 页中文演示文稿，主题为「${topic}」，分别介绍模板导入、品牌一致性、设计团队反馈。不要联网，不要生成图片。所有内容都围绕这三个主题，不要保留模板的原始示例正文。`);
  const [posted] = await Promise.all([
    page.waitForResponse(response => /^\/v1\/sessions\/[^/]+\/turns$/.test(new URL(response.url()).pathname) &&
      response.request().method() === "POST"),
    page.locator(".dx-home-composer [data-act=send]").click(),
  ]);
  expect(posted.status()).toBe(202);
  const { generation } = posted.request().postDataJSON();
  expect(generation).toMatchObject({ kind: "pptx", templateId: template.id, generationMode: mode });
  const sessionId = new URL(posted.url()).pathname.split("/")[3];
  const journal = path.join(userData, "v2", "sessions", sessionId, "session.v1.jsonl");
  const outline = page.locator(".dx-agent-question[data-gate=outline]");
  const { file, task } = await generatedFile(page, hostRequest, sessionId, "pptx", async task => {
    expect(task.question?.kind).not.toBe("pptx_outline_gate");
    expect(await outline.isVisible()).toBe(false);
    return false;
  }).finally(async () => {
    await info.attach("host-session", { path: journal, contentType: "application/x-ndjson" });
  });
  const events: SessionEvent[] = (await readFile(journal, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const taskId = task.id;
  const reviewed = events.some(event => event.type === "gate.requested" && event.payload.turnId === taskId &&
    event.payload.kind === "pptx_outline_gate");
  expect(reviewed).toBe(false);
  const filePath = file.path;
  const bytes = await readFile(filePath);
  const parts = unzipSync(bytes);
  const slides = Object.keys(parts).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  expect(slides).toHaveLength(3);
  expect(canvasSize(parts)).toEqual(canvasSize(unzipSync(sourceBytes)));
  expect(canvasSize(parts).every(Boolean)).toBe(true);
  const text = slides.map(name => strFromU8(parts[name])).join("\n");
  expect(text).toMatch(/模板|品牌|设计团队/);
  if (source === defaultSource) {
    expect(text).not.toContain("After shortcut");
    expect(text).not.toContain("Shortcut save body.");
  }
  await copyFile(filePath, info.outputPath(`template-${mode}.pptx`));
  const editor = page.locator(".shell-canvas iframe.shell-kit-frame").and(page.getByTitle(file.name, { exact: true }));
  await expect(editor).toBeVisible({ timeout: 120_000 });
  await expect(editor.contentFrame().locator("html")).toHaveAttribute("data-ready", "presentation");
  await expect(editor.contentFrame().locator("html[data-error]")).toHaveCount(0);
  await expect(page.getByText(/Unable to open this presentation/i)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath(`template-${mode}-completed.png`) });
  await writeFile(info.outputPath("template-results.json"), JSON.stringify([
    { mode, taskId, filePath, bytes: bytes.length, slides: slides.length, reviewed },
  ], null, 2));
});
