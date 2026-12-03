import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { KitClient } from "../../packages/kit-host/src/client.mjs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-tabs-"));
const suites = ["document", "sheet", "presentation"];
const files = await Promise.all(["docx", "xlsx", "pptx"].map(async ext => {
  const file = path.join(work, `sample.${ext}`);
  await copyFile(path.join(root, `e2e/fixtures/qa26/original.${ext}`), file);
  return file;
}));
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEa8AAAAASUVORK5CYII=", "base64");
const doc = unzipSync(await readFile(files[0]));
doc["word/media/pixel.png"] = image;
doc["word/_rels/document.xml.rels"] = strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rPic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pixel.png"/></Relationships>`);
doc["[Content_Types].xml"] = strToU8(strFromU8(doc["[Content_Types].xml"]).replace("</Types>", '<Default Extension="png" ContentType="image/png"/></Types>'));
const picture = `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="127000" cy="127000"/><wp:docPr id="1" name="Pixel"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="Pixel"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rPic"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
doc["word/document.xml"] = strToU8(strFromU8(doc["word/document.xml"]).replace("<w:sectPr>", picture + "<w:sectPr>"));
await writeFile(files[0], zipSync(doc));
const probe = KitClient.launch(process.env.OFFICEDEX_KIT_BINARY, path.join(work, "fixture-check"));
let reference, font;
try {
  const opened = await probe.request("open", { path: files[0] });
  function imageIn(node) {
    if (node.type === "image") return node.attrs?.imageSrc;
    for (const child of node.data ?? node.blocks ?? []) {
      const found = imageIn(child);
      if (found) return found;
    }
  }
  reference = imageIn(JSON.parse(opened.content));
  assert.ok(reference, "fixture contains an imported document image");
  for (let tries = 0; tries < 50 && !font; tries++) {
    const catalog = await probe.request("font-catalog");
    font = catalog.fonts[0]?.resources?.fontFile?.resourceId;
    if (!font) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(font, "expected an available font resource");
} finally {
  probe.close();
}
const app = await electron.launch({
  executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
  args: [path.join(root, "apps/desktop/main.mjs"), ...files],
  env: { ...process.env, OFFICEDEX_INPUT_PROBE: "0", OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "data"), OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
  timeout: 30000,
});
try {
  const page = await app.firstWindow();
  const shellURL = "https://workspace.officedex.local/";
  // Install observers before the tested navigation, including eager iframe loads.
  await page.waitForURL(shellURL);
  await page.goto("about:blank");
  const failures = [];
  page.on("response", response => { if (response.status() >= 400) failures.push([response.status(), response.url()]); });
  page.on("requestfailed", request => {
    const { pathname } = new URL(request.url());
    if (pathname === "/host/media" || pathname === "/host/font") {
      failures.push([request.failure()?.errorText, pathname]);
    }
  });
  page.on("pageerror", error => failures.push(["page error", error.message]));
  await page.goto(shellURL);
  assert.equal(app.windows().length, 1);
  const sessions = new Map();
  for (let turn = 0; turn < 9; turn++) {
    const i = turn % files.length;
    const name = path.basename(files[i]);
    const tab = page.getByRole("tab", { name });
    await tab.click();
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    const visible = page.locator("iframe:visible");
    assert.equal(await visible.count(), 1);
    assert.equal(await visible.getAttribute("title"), name);
    const frame = visible.contentFrame();
    const state = frame.locator("html[data-ready],html[data-error]");
    await state.waitFor({ state: "attached", timeout: 45000 });
    assert.equal(await state.getAttribute("data-ready"), suites[i], await state.getAttribute("data-error") ?? suites[i]);
    const id = await state.evaluate(() => new URLSearchParams(location.search).get("session"));
    assert.ok(id);
    if (turn < files.length) sessions.set(suites[i], id);
    else assert.equal(id, sessions.get(suites[i]));
  }
  assert.equal(new Set(sessions.values()).size, files.length);
  const writer = page.frames().find(frame => new URL(frame.url()).searchParams.get("suite") === "document");
  const result = await writer.evaluate(async ({ reference, font }) => {
    const session = new URLSearchParams(location.search).get("session");
    const params = new URLSearchParams({ session, reference, purpose: "display" });
    const media = await fetch(`/host/media?${params}`, { headers: { Range: "bytes=0-15" } });
    const face = await fetch(`/host/font?${new URLSearchParams({ id: font })}`);
    return { mediaStatus: media.status, bytes: Array.from(new Uint8Array(await media.arrayBuffer())),
      fontStatus: face.status, fontBytes: (await face.arrayBuffer()).byteLength };
  }, { reference, font });
  assert.equal(result.mediaStatus, 206);
  assert.deepEqual(result.bytes, Array.from(image.subarray(0, 16)));
  assert.equal(result.fontStatus, 200);
  assert.ok(result.fontBytes > 0);
  const uploadedBytes = await writer.evaluate(async () => {
    const { storeMedia } = await import("/mount.mjs");
    const session = new URLSearchParams(location.search).get("session");
    const sizes = [];
    for (const size of [65536, 1048576]) {
      const offset = sizes.length;
      const view = new Uint8Array(new ArrayBuffer(size + 2 * offset), offset, size);
      for (let i = 0; i < size; ++i) view[i] = i % 251;
      const { reference } = await storeMedia({ extension: "png", kind: "image", bytes: offset ? view : view.buffer });
      if (!reference || view.length !== size || !view.every((v, i) => v === i % 251)) throw new Error("invalid upload receipt or sender bytes");
      const response = await fetch(`/host/media?${new URLSearchParams({ session, reference, purpose: "display" })}`);
      if (!response.ok) throw new Error(`media readback failed (${response.status})`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== size || !bytes.every((v, i) => v === view[i])) throw new Error("media readback differs");
      sizes.push(bytes.length);
    }
    return sizes;
  });
  assert.deepEqual(uploadedBytes, [65536, 1048576]);
  assert.deepEqual(failures, []);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, windows: app.windows().length,
    electron: await app.evaluate(() => process.versions.electron), suites, distinctSessions: sessions.size, selections: 9, uploadMode: "structured-clone", uploadedBytes, ...result }));
} finally {
  await app.close();
}
