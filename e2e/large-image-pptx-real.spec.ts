import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { expect, test } from "./support/v2-desktop";
import { editorReady, openNativeFile } from "./support/v2-generation";

async function writeLargeDeck(page: Page, filename: string) {
  const source = await readFile(new URL("./fixtures/qa26/original.pptx", import.meta.url));
  const parts = unzipSync(source);
  const dataUri = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1600;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(canvas.width, canvas.height);
    let value = 81229;
    for (let index = 0; index < image.data.length; index += 4) {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      image.data[index] = value & 255;
      image.data[index + 1] = (value >>> 8) & 255;
      image.data[index + 2] = (value >>> 16) & 255;
      image.data[index + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL("image/png");
  });
  parts["ppt/media/large.png"] = Buffer.from(dataUri.split(",")[1], "base64");
  const change = (part: string, tag: string, text: string) => {
    const xml = strFromU8(parts[part]);
    expect(xml).toContain(tag);
    parts[part] = strToU8(xml.replace(tag, text + tag));
  };
  change("[Content_Types].xml", "</Types>", '<Default Extension="png" ContentType="image/png"/>');
  change("ppt/slides/_rels/slide1.xml.rels", "</Relationships>",
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/large.png"/>');
  change("ppt/slides/slide1.xml", "</p:spTree>", [
    '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Large test image"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>',
    '<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>',
    '<p:spPr><a:xfrm><a:off x="4000000" y="1700000"/><a:ext cx="4200000" cy="4200000"/></a:xfrm>',
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>',
  ].join(""));
  await writeFile(filename, zipSync(parts, { level: 0 }));
}

test("a PPTX with a picture too large to inline still opens and paints", async ({ app, page, userData, hostRequest }, info) => {
  const source = process.env.OFFICEDEX_E2E_LARGE_IMAGE_PPTX?.trim();
  const copy = path.join(path.dirname(userData), "large-image-deck.pptx");
  if (source) await copyFile(path.resolve(source), copy);
  else await writeLargeDeck(page, copy);
  const media = Object.entries(unzipSync(await readFile(copy))).filter(([entry]) => entry.startsWith("ppt/media/"));
  expect(media.some(([, bytes]) => bytes.length > 6 * 1024 * 1024)).toBe(true);

  const file = await openNativeFile(app, hostRequest, copy);
  const frame = await editorReady(page, file, "pptx");
  await expect(page.getByText(/resource limit exceeded/i)).toHaveCount(0);
  await expect(frame.getByText(/resource limit exceeded/i)).toHaveCount(0);
  await expect.poll(() => frame.locator(".ppt-slide-surface").evaluateAll(nodes => nodes.some(node => {
    const rect = node.getBoundingClientRect();
    return rect.width > 300 && rect.height > 250;
  })), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => frame.locator("image, img").evaluateAll(nodes => nodes.some(node => {
    const href = node.getAttribute("href") || node.getAttribute("xlink:href") || node.getAttribute("src") || "";
    return href.startsWith("blob:");
  })), { timeout: 30_000 }).toBe(true);
  await page.screenshot({ path: info.outputPath("large-image-deck.png") });
});
