import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { _electron } from "playwright";
import { sendDocumentShortcut } from "./document-shortcut.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = await mkdtemp(path.join(tmpdir(), "officedex-print-"));
const samples = [
  ["docx", "word/document.xml", "<w:t></w:t>", "<w:t>Typewriter orchard</w:t>"],
  ["xlsx", "xl/sharedStrings.xml", ">Item<", ">Spreadsheet garden<"],
  ["pptx", "ppt/slides/slide1.xml", ">After shortcut<", ">Slide meadow<"],
];
const files = [];
for (const [ext, part, original, marked] of samples) {
  const archive = unzipSync(await readFile(path.join(root, `e2e/fixtures/qa26/original.${ext}`)));
  const xml = strFromU8(archive[part]);
  assert.ok(xml.includes(original), `Fixture changed: ${part}`);
  archive[part] = strToU8(xml.replace(original, marked));
  const file = path.join(dir, `shell-tab.${ext}`);
  await writeFile(file, zipSync(archive));
  files.push(file);
}
console.log(`Print each fixture using Save as PDF. Output directory: ${dir}`);
const app = await _electron.launch({
  executablePath: process.env.OFFICEDEX_ELECTRON_BINARY,
  args: [path.join(root, "apps/desktop/main.mjs"), ...files],
  env: { ...process.env, OFFICEDEX_DESKTOP_PROBE: "1", OFFICEDEX_INPUT_PROBE: "0", OFFICEDEX_DEV_USER_DATA_DIR: path.join(dir, "profile"),
    OFFICEDEX_DEV_OFFICECLI_HOME: path.join(dir, "cli") },
});
try {
  const page = await app.firstWindow();
  for (const file of files) {
    const name = path.basename(file);
    await page.getByRole("tab", { name }).click();
    const target = page.frameLocator(`iframe[title="${name}"]`).locator("html[data-ready]");
    await target.waitFor();
    await sendDocumentShortcut(app, page, page.frameLocator(`iframe[title="${name}"]`), "P");
    const output = path.join(dir, `${path.extname(name).slice(1)}.pdf`);
    console.log(`Requested ${name}. Save the PDF to ${output}`);
    if (process.argv.includes("--mac-save-pdf")) {
      execFileSync("/usr/bin/swift", [path.join(root, "apps/desktop/test/save-print-pdf.swift"),
        String(app.process().pid), output], { timeout: 120000, stdio: "inherit" });
    }
    const deadline = Date.now() + 600000;
    while (true) {
      const pdf = await readFile(output).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (pdf?.subarray(-64).includes("%%EOF")) break;
      if (Date.now() > deadline) throw new Error(`Missing complete print output: ${output}`);
      await delay(250);
    }
  }
  const markers = ["Typewriter orchard", "Spreadsheet garden", "Slide meadow"];
  for (const [i, [ext]] of samples.entries()) {
    const pdf = path.join(dir, `${ext}.pdf`);
    let text = execFileSync("pdftotext", ["-layout", pdf, "-"], { encoding: "utf8" });
    if (!text.trim()) {
      const image = execFileSync("pdftoppm", ["-singlefile", "-png", "-scale-to", "1800", pdf]);
      text = execFileSync("tesseract", ["stdin", "stdout", "-l", "eng", "--psm", "6"], {
        input: image, encoding: "utf8",
      });
    }
    assert.equal(text.split(markers[i]).length, 2, `Expected one complete ${ext} marker`);
    assert.ok(markers.every((marker, j) => i === j || !text.includes(marker)), "Foreign document content");
    assert.ok(!text.includes("shell-tab."), "Shell printed with the document");
    const raster = execFileSync("pdftoppm", ["-f", "1", "-l", "1", "-scale-to", "900", "-gray", pdf]);
    const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(raster.subarray(0, 80).toString("latin1"));
    assert.ok(header, `Unable to inspect printed ${ext} page`);
    const pixels = raster.subarray(header[0].length);
    assert.equal(pixels.length, Number(header[1]) * Number(header[2]));
    assert.ok(pixels.some(gray => gray < 220), `Blank ${ext} print output`);
  }
  console.log("Review the rendered pages against all three markers and check for editor chrome.");
} finally {
  await app.close();
}
