import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { strFromU8, unzipSync } from "fflate";
import { expect, test } from "./support/v2-desktop";
import { editorTool, journal, realEditor } from "./support/v2-editing";
import { captureTurn, configureLiveGeneration, generatedFile, openNativeFile, stagePresentationAssets, submitOffice } from "./support/v2-generation";
import type { PresentationInspection } from "../packages/contracts/src/editor-bridge";

async function stageHostedImages(userData: string, config: string) {
  const profile = process.env.OFFICEDEX_P208_BYOK_ENV;
  if (!profile || process.env.OFFICEDEX_PACKAGED_EXECUTABLE) throw new Error("Expected an isolated development profile.");
  for (const file of [profile, config]) {
    const stat = await lstat(file);
    if (!path.isAbsolute(file) || !stat.isFile() || (stat.mode & 0o077)) throw new Error("Expected a private test config.");
  }
  const expected = parseEnv(await readFile(profile, "utf8")).OFFICEDEX_TEST_HOSTED_EMAIL?.trim().toLowerCase();
  const { license } = JSON.parse(await readFile(config, "utf8"));
  const base = "https://platform.officecli.io";
  if (!expected || license?.base_url !== base || !license.session_token) throw new Error("Missing hosted test session.");
  const response = await fetch(`${base}/api/cli/session`, {
    headers: { authorization: `Bearer ${license.session_token}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const identity = response.ok && (await response.json()).data;
  if (!identity?.authenticated || identity.user_email?.trim().toLowerCase() !== expected || identity.user_id !== license.user_id) {
    throw new Error("The active OfficeCLI session is not the designated hosted test account.");
  }
  const root = process.platform === "darwin" ? "Library/Application Support" : ".config";
  const dir = path.join(path.dirname(userData), "cli", root, "officecli");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ license: {
    enabled: true, base_url: base, user_id: identity.user_id, session_token: license.session_token,
  } }), { mode: 0o600, flag: "wx" });
  console.log("Verified hosted test account for PPT images.");
}

// Opt in to paid generation. Exercise the existing cover + two body pictures policy.
test("hosted PPT images survive generation and open in the editor", async ({ app, page, hostRequest, userData }, info) => {
  test.skip(process.env.OFFICEDEX_LIVE_PICTURE_PRESERVATION !== "1", "Requires live text and hosted images");
  test.setTimeout(12 * 60_000);
  const hosted = process.env.OFFICEDEX_TEST_HOSTED_CONFIG;
  if (hosted) await stageHostedImages(userData, hosted);
  await stagePresentationAssets(userData);
  await configureLiveGeneration(hostRequest);
  const session = await submitOffice(page, "pptx",
    "创建一个 5 页的海上风电科普 PPT。第 1 页封面、第 3 页叶片安装、第 4 页海底电缆敷设，每页各生成一张相关实景配图。第 2 页目录、第 5 页总结只用文字。");
  console.log("PPT image run:", hosted ? "signed in" : "anonymous", "Electron PID:", app.process().pid);
  const { file } = await generatedFile(page, hostRequest, session, "pptx");
  await info.attach("pictures.pptx", { path: file.path });
  const editor = await realEditor(page, file.name, "presentation");
  const inspect = (args = {}) => editorTool<PresentationInspection>(page, editor.id, { tool: "presentation.inspect", args });
  const deck = await inspect();
  expect(deck.slideCount).toBe(5);
  const parts = unzipSync(await readFile(file.path));
  const embedded = await page.evaluate(slides => slides.map(xml => {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return Array.from(doc.getElementsByTagNameNS("*", "blip")).filter(node => node.hasAttribute("r:embed")).length;
  }), Array.from({ length: deck.slideCount }, (_, i) => strFromU8(parts[`ppt/slides/slide${i+1}.xml`])));
  const images: number[] = [];
  for (let i = 0; i < deck.slideCount; i++) {
    let slide = deck.slides[i] ?? (await inspect({ slideOffset: i })).slides[0];
    let count = slide.shapes.filter(shape => shape.type === "Image").length;
    while (slide.nextShapeOffset !== undefined) {
      slide = (await inspect({ slideId: slide.id, shapeOffset: slide.nextShapeOffset })).slides[0];
      count += slide.shapes.filter(shape => shape.type === "Image").length;
    }
    images.push(count);
  }
  console.log("Embedded pictures:", embedded, "Editor pictures:", images);
  await info.attach("opened.png", { body: await page.screenshot(), contentType: "image/png" });
  expect(embedded).toEqual(images);
  expect(images).toEqual([1, 0, 1, 1, 0]);
});

// A supplied deck replays only the follow-up, on a copy.
test("live model reviews a grouped Dota 2 presentation without modifying it", async ({ app, page, hostRequest, userData }, info) => {
  test.skip(process.env.OFFICEDEX_LIVE_GROUPED_SLIDES !== "1", "Requires the designated live provider");
  test.setTimeout(16 * 60_000);
  const source = process.env.OFFICEDEX_GROUPED_TEST_PPTX;
  const hosted = process.env.OFFICEDEX_TEST_HOSTED_CONFIG;
  if (!source && hosted) await stageHostedImages(userData, hosted);
  await stagePresentationAssets(userData);
  await configureLiveGeneration(hostRequest);
  const open = async () => {
    if (source) {
      const copy = path.join(path.dirname(userData), "Dota2.pptx");
      await copyFile(source, copy);
      return { file: await openNativeFile(app, hostRequest, copy) };
    }
    const session = await submitOffice(page, "pptx", "3333311 创建一个 5页的关于 Dota2 最新更新的 PPT，要求每页都配图。");
    console.log("Submitted generation in Electron", app.process().pid);
    const request = (await journal(userData)).find(e => e.sessionId === session && e.type === "user.message");
    expect.soft(request?.payload.generation).toMatchObject({ includeImages: true });
    const { file } = await generatedFile(page, hostRequest, session, "pptx");
    await info.attach("generated.pptx", { path: file.path });
    return { file, session };
  };
  const { file, session } = await open();
  const editor = await realEditor(page, file.name, "presentation");
  const before = await readFile(file.path);
  const read = () => editorTool<PresentationInspection>(page, editor.id, {
    tool: "presentation.inspect", args: { textOnly: true },
  });
  const deck = await read();
  expect(deck.slideCount).toBe(5);
  expect(deck.truncated).toBe(false);
  expect(deck.slides.some(s => s.shapes.some(item => item.text && item.parentId))).toBe(true);
  const parts = unzipSync(before);
  const xml = deck.slides.map((_, i) => strFromU8(parts[`ppt/slides/slide${i + 1}.xml`]));
  const content = await page.evaluate(docs => docs.map(xml => {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return {
      text: Array.from(doc.getElementsByTagNameNS("*", "t"), node => node.textContent).join(""),
      images: Array.from(doc.getElementsByTagNameNS("*", "blip")).filter(blip => blip.hasAttribute("r:embed")).length,
    };
  }), xml);
  const normalize = (value: string) => value.replace(/\s+/g, "");
  for (const [i, slide] of deck.slides.entries()) {
    expect(slide.shapes.length).toBeGreaterThan(0);
    expect.soft(normalize(slide.shapes.map(s => s.text).join(""))).toEqual(normalize(content[i].text));
  }
  const text = deck.slides.flatMap(slide => slide.shapes.map(shape => shape.text)).join("\n");
  console.log("Text counts:", deck.slides.map(s => s.shapes.length), "UTF-8 bytes:", Buffer.byteLength(JSON.stringify(deck)));
  if (!source) {
    const pictures = content.map(slide => slide.images);
    console.log("Embedded pictures:", pictures);
    expect.soft(pictures.every(n => n > 0)).toBe(true);
    const response = await fetch("https://www.dota2.com/datafeed/patchnoteslist?language=schinese", { signal: AbortSignal.timeout(20_000) });
    expect(response.ok).toBe(true);
    const { patches } = await response.json() as { patches: { patch_number: string; patch_timestamp: number }[] };
    const latest = patches.filter(p => p.patch_timestamp <= Date.now() / 1000).sort((a, b) => b.patch_timestamp - a.patch_timestamp)[0];
    console.log("Latest Valve patch:", latest.patch_number, "found:", text.includes(latest.patch_number));
    expect.soft(text).toContain(latest.patch_number);
    await info.attach("slide-text.txt", { body: text, contentType: "text/plain" });
  }
  const notice = page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" });
  if (await notice.isVisible()) await notice.click();
  if (!session && !await page.locator(".dx-dex-panel textarea").isVisible()) {
    await page.locator('button.dx-dex[data-act="dex"]').click();
  }
  const composer = page.locator(session ? '#dx-conversation textarea[data-draft="chat"]:visible' : ".dx-dex-panel textarea:visible");
  await composer.fill("是不是缺少了具体的更新内容");
  const [followUp] = await Promise.all([captureTurn(page), composer.press("Enter")]);
  if (session) expect(followUp).toBe(session);
  const events = async () => (await journal(userData)).filter(e => e.sessionId === followUp);
  const message = (await events()).findLast(e => e.type === "user.message")!;
  const turn = (await events()).find(e => e.type === "turn.start" && e.payload.messageId === message.payload.messageId)!.payload.turnId;
  const history = async () => (await events()).filter(e => e.payload.turnId === turn);
  await expect.poll(async () => {
    const log = await history();
    return log.some(e => e.type === "turn.end" || e.type === "gate.requested");
  }, { timeout: 240_000 }).toBe(true);
  const log = await history();
  const tools = log.filter(e => e.type === "tool.call").map(e => e.payload.name);
  const end = log.find(e => e.type === "turn.end")?.payload;
  const answer = String(log.findLast(e => e.type === "assistant.message")?.payload.text ?? "");
  console.log("Follow-up:", end?.outcome, "tools:", tools, "reply:", answer.slice(0, 320));
  await info.attach("follow-up.png", { body: await page.screenshot(), contentType: "image/png" });
  expect(end?.outcome, String(end?.error ?? "Unexpected approval gate")).toBe("completed");
  expect(tools).toContain("presentation_inspect");
  expect(tools).not.toContain("script_run");
  expect(log.filter(e => e.type === "client_tool.requested").every(e =>
    e.payload.name === "presentation.inspect" || e.payload.name === "presentation.snapshot")).toBe(true);
  expect(answer.trim().length).toBeGreaterThan(10);
  expect((await readFile(file.path)).equals(before)).toBe(true);
  expect(await read()).toEqual(deck);
});
