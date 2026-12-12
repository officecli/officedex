import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import { KitClient } from "../../../packages/kit-host/src/client.mjs";
import { verifyOfficeJs, verifySheet } from "./office-js.mjs";
import { verifyDocumentPort } from "./document-port.mjs";
import { verifyWorkbookExport, verifyWorkbookTools } from "./sheet-workbook.mjs";

const dist = process.env.OFFICEDEX_EDITOR_DIST;
const binary = process.env.OFFICEDEX_KIT_BINARY;
const executable = process.env.OFFICEDEX_ELECTRON_BINARY;
if (![dist, binary, executable].every(p => path.isAbsolute(p ?? ""))) {
  throw new Error("Set absolute OFFICEDEX_EDITOR_DIST, OFFICEDEX_KIT_BINARY and OFFICEDEX_ELECTRON_BINARY paths");
}
const catalog = JSON.parse(await readFile(path.join(dist, "resources/catalog.json")));
const files = new Map([["/sdk.mjs", path.join(dist, "bundle/offline-editor.js")]]);
files.set("/bridge.mjs", fileURLToPath(new URL("../mount.mjs", import.meta.url)));
files.set("/sheet-workbook-executor.mjs", fileURLToPath(new URL("../sheet-workbook-executor.mjs", import.meta.url)));
files.set("/offline-resources/catalog.json", path.join(dist, "resources/catalog.json"));
for (const name of Object.keys(catalog.files)) {
  if (name.split(/[\\/]/).some(part => !part || part === ".." || part === ".")) throw new Error("Invalid resource path");
  files.set("/resources/" + name, path.join(dist, "resources", name));
  files.set("/offline-resources/" + name, path.join(dist, "resources", name));
}
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".json": "application/json" };
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/frame?")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><meta charset=utf-8><main id='canvas' style='height:700px'></main><script type='module' src='/bridge.mjs'></script>");
    return;
  }
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><meta charset=utf-8><main style='height:700px'></main>");
    return;
  }
  const file = files.get(req.url.split("?")[0]);
  if (!file) { res.writeHead(404).end(); return; }
  try {
    const bytes = await readFile(file);
    res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" }).end(bytes);
  } catch { res.writeHead(500).end(); }
});
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-office-js-"));
const kit = KitClient.launch(binary, path.join(work, "kit"));
let app;
try {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const workbookOnly = process.argv.includes("--workbook-tools");
  for (const ext of workbookOnly ? ["xlsx"] : ["docx", "pptx", "xlsx"]) {
    const target = path.join(work, `sample.${ext}`);
    await copyFile(new URL(`../../../e2e/fixtures/qa26/original.${ext}`, import.meta.url), target);
    const opened = await kit.request("open", { path: target });
    const { documentId, suite } = opened;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    app = await electron.launch({
      timeout: 30000,
      executablePath: executable,
      args: [fileURLToPath(new URL("./window.cjs", import.meta.url))],
      env: { ...env, OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, `profile-${ext}`),
        OFFICEDEX_DEV_OFFICECLI_HOME: path.join(work, "cli") },
    });
    const version = await app.evaluate(() => process.versions.electron);
    assert.equal(version, "44.12.0");
    const page = await app.firstWindow();
    let stored;
    await page.exposeFunction("readFonts", () => kit.request("font-catalog"));
    await page.exposeFunction("readFont", async resourceId => (await kit.request("font-read", { resourceId })).bytes.toString("base64"));
    await page.exposeFunction("storeImage", async (array, extension, kind) => {
      stored = await kit.store({ documentId, extension, kind }, Uint8Array.from(array));
      return stored.reference;
    });
    await page.route(url => url.origin === origin && url.pathname === "/media", async route => {
      const reference = new URL(route.request().url()).searchParams.get("ref");
      const media = await kit.request("open-media-read", { documentId, reference, purpose: "display" });
      await route.fulfill({ body: media.bytes, contentType: media.contentType });
    });
    await page.goto(origin);
    const mount = ({ content, nextChangeSetRevision }, mode = "full") => page.evaluate(async ({ catalog, suite, content, revision, mode }) => {
      const { createOfflineEditor } = await import("/sdk.mjs");
      const { toolbarOptions } = await import("/bridge.mjs");
      const editor = await createOfflineEditor({
        container: document.querySelector("main"), suite, mode: "edit", content,
        ...(mode === "full" ? {} : { toolbar: toolbarOptions(mode) }),
        user: { uid: "1", name: "QA" }, language: "zh-CN", direction: "ltr",
        ...(suite === "sheet" ? {
          assets: { baseUrl: location.origin, resolveReadUrl: ref => ref.startsWith(`${location.origin}/media?`) ?
            ref : `${location.origin}/media?ref=${encodeURIComponent(ref)}` },
          attachment: { store: { async store({ file, extension, kind }) {
            const resourceRef = await window.storeImage([...new Uint8Array(await file.arrayBuffer())], extension, kind);
            window.storedImage = resourceRef;
            return { resourceRef };
          }, async cancel() {} } },
        } : { nextChangeSetRevision: revision }),
        resources: { baseUrl: `${location.origin}/resources/`, catalog,
          runtimeScripts: ["shared/react.js", "shared/react-dom.js", "shared/react-aliases.js"] },
        fontProvider: {
          async getSystemCatalog() {
            const { pending, schemaVersion, catalogVersion, fonts } = await window.readFonts();
            return { status: "available", pending, catalog: { schemaVersion, catalogVersion, fonts } };
          },
          async readResource(id) { return Uint8Array.from(atob(await window.readFont(id)), c => c.charCodeAt(0)); },
        },
      });
      window.changes = [];
      editor.on("change", change => window.changes.push(change));
      await editor.start();
      window.editor = editor;
    }, { catalog, suite, content, revision: nextChangeSetRevision, mode });
    await mount(opened);
    const verify = suite === "sheet" ? verifySheet : verifyOfficeJs;
    const handle = await page.evaluateHandle(() => window.editor);
    const result = await page.evaluate(verify, handle);
    if (workbookOnly) result.workbookTools = await page.evaluate(verifyWorkbookTools, handle);
    if (suite === "document") {
      const changes = await page.evaluate(async () => {
        await window.editor.prepare();
        return window.changes.map(change => change.body);
      });
      for (const body of changes) await kit.request("change", { documentId, body });
      const before = await page.evaluate(() => window.editor.getUndoRedoState());
      const retained = await kit.request("content", { documentId });
      await page.evaluate(() => window.editor.destroy());
      await mount(retained, "compact");
      const after = await page.evaluate(async () => {
        const state = window.editor.getUndoRedoState();
        const readText = () => window.editor.api.writer.Word.run(async context => {
          context.document.body.load("text");
          await context.sync();
          return context.document.body.text;
        });
        const text = await readText();
        await window.editor.undo();
        return { state, text, afterUndo: await readText() };
      });
      assert.ok(after.text.includes(result.replacement));
      console.log("Writer toolbar remount", { before, after: after.state,
        preservedEdit: true, undoChangedText: after.text !== after.afterUndo });
      await copyFile(new URL("../../../e2e/fixtures/qa24/visible.docx", import.meta.url), target);
      const imported = await kit.request("import", { documentId });
      assert.equal(imported.documentId, documentId);
      await page.evaluate(() => window.editor.destroy());
      await page.reload();
      await mount(imported);
      const text = await page.evaluate(() => window.editor.api.writer.Word.run(async context => {
        const body = context.document.body;
        body.load("text");
        await context.sync();
        return body.text;
      }));
      assert.ok(text.includes("QA24 visible document"));
      assert.ok(!text.includes(result.replacement));
      result.diskTextReloaded = true;
    }
    if (suite === "sheet") {
      const startIndex = await page.evaluate(async () => {
        const index = window.changes.length;
        const sheet = window.editor.api.sheet.activeSheet;
        sheet.setActiveCell({ row: 1, column: 1 });
        const canvas = document.createElement("canvas");
        canvas.width = 3; canvas.height = 4;
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("Could not encode test PNG");
        sheet.getCell(1, 1).insertImage(new File([blob], "probe.png", { type: "image/png" }));
        return index;
      });
      await page.waitForFunction(index => window.storedImage && window.changes.slice(index).some(change =>
        typeof change.body === "string" && change.body.includes(window.storedImage.split("/").at(-1))), startIndex);
      const media = await kit.request("open-media-read", { documentId, reference: stored.reference, purpose: "display" });
      assert.equal(media.bytes.readUInt32BE(16), 3);
      assert.equal(media.bytes.readUInt32BE(20), 4);
      const changes = await page.evaluate(async () => {
        await window.editor.prepare();
        return window.changes.map(change => change.body);
      });
      for (const body of changes) await kit.request("change", { documentId, body });
      const exported = path.join(work, "sheet-matrix.xlsx");
      await kit.request("export", { documentId, target: exported });
      const workbookParts = unzipSync(await readFile(exported));
      const parts = Object.entries(workbookParts).filter(([name]) =>
        name === "xl/styles.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
      const matrix = await page.evaluate(parts => {
        const parse = xml => new DOMParser().parseFromString(xml, "application/xml");
        const styles = parse(parts.find(([name]) => name === "xl/styles.xml")[1]);
        for (const [name, xml] of parts) {
          if (!name.startsWith("xl/worksheets/")) continue;
          const worksheet = parse(xml);
          const formula = worksheet.querySelector('c[r="C2"] f')?.textContent;
          if (!formula?.includes("B2+1")) continue;
          const style = Number(worksheet.querySelector('c[r="A1"]')?.getAttribute("s"));
          const xf = styles.querySelector("cellXfs")?.children[style];
          const font = styles.querySelector("fonts")?.children[Number(xf?.getAttribute("fontId"))];
          const col = [...worksheet.querySelectorAll("col")].find(col =>
            Number(col.getAttribute("min")) <= 2 && Number(col.getAttribute("max")) >= 2);
          return { formula, bold: Boolean(font?.querySelector("b")), width: Number(col?.getAttribute("width")),
            frozenRows: Number(worksheet.querySelector("pane")?.getAttribute("ySplit")) };
        }
      }, parts.map(([name, bytes]) => [name, strFromU8(bytes)]));
      assert.ok(matrix, "Saved sheet lacks the formula at C2");
      assert.equal(matrix.bold, true);
      assert.ok(matrix.width > 15, `Expected a widened column, got ${matrix.width}`);
      assert.equal(matrix.frozenRows, 1);
      result.exportedMatrix = matrix;
      if (workbookOnly) {
        const xml = Object.fromEntries(Object.entries(workbookParts).filter(([name]) =>
          /^xl\/(?:charts\/chart\d+|worksheets\/sheet\d+|styles|sharedStrings)\.xml$/.test(name))
          .map(([name, bytes]) => [name, strFromU8(bytes)]));
        const parity = await page.evaluate(verifyWorkbookExport, xml);
        assert.deepEqual(parity, { formula: "B2+1", bold: true, italic: true, alignment: "right",
          fill: "00FF00", status: "\u5df2\u5b8c\u6210", cell: "written", lineChart: true, literalValues: ["false", "001", "20.00"] });
        assert.ok(Object.entries(workbookParts).some(([name, bytes]) => {
          if (!/^xl\/media\/[^/]+\.png$/.test(name) || bytes.length < 24) return false;
          const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          return header.getUint32(16) === 7 && header.getUint32(20) === 5;
        }), "Workbook export did not retain the staged cell image");
        result.workbookExport = parity;
      }
    }
    await page.evaluate(() => window.editor.destroy());
    if (suite === "presentation" && process.argv.includes("--probe-compact")) {
      await mount(opened, "compact");
      await page.evaluate(() => window.editor.destroy());
    }
    await verifyDocumentPort({ page, origin, kit, documentId, suite, target });
    await app.close();
    app = undefined;
    console.log(ext, { electron: version, ...result });
  }
} finally {
  try { await app?.close(); } finally {
    await kit.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
