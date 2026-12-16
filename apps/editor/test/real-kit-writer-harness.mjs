import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "@playwright/test";
import { KitClient } from "../../../packages/kit-host/src/client.mjs";
import { ResourceCache } from "../../../packages/kit-host/src/resources.mjs";

const paths = () => ({
  dist: process.env.OFFICEDEX_EDITOR_DIST,
  binary: process.env.OFFICEDEX_KIT_BINARY,
  electron: process.env.OFFICEDEX_ELECTRON_BINARY,
});

export async function missingRealKitArtifacts() {
  const { dist, binary, electron: executable } = paths();
  const files = [
    ["OFFICEDEX_EDITOR_DIST/bundle/offline-editor.js", dist && path.join(dist, "bundle/offline-editor.js")],
    ["OFFICEDEX_EDITOR_DIST/resources/catalog.json", dist && path.join(dist, "resources/catalog.json")],
    ["OFFICEDEX_KIT_BINARY", binary],
    ["OFFICEDEX_ELECTRON_BINARY", executable],
  ];
  const missing = [];
  for (const [name, file] of files) {
    if (!path.isAbsolute(file ?? "") || !(await stat(file).catch(() => null))?.isFile()) missing.push(name);
  }
  return missing;
}

const mime = {
  ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2",
};

export async function withRealKitWriters(run) {
  const { dist, binary, electron: executable } = paths();
  const catalog = JSON.parse(await readFile(path.join(dist, "resources/catalog.json"), "utf8"));
  const resources = await ResourceCache.open(path.join(dist, "resources"));
  const files = new Map([
    ["/sdk.mjs", path.join(dist, "bundle/offline-editor.js")],
    ["/word-live-stage.mjs", new URL("../word-live-stage.mjs", import.meta.url)],
    ["/sheet-live-stage.mjs", new URL("../sheet-live-stage.mjs", import.meta.url)],
  ]);
  const server = createServer(async (request, response) => {
    const route = request.url.split("?")[0];
    if (route === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end('<!doctype html><meta charset="utf-8"><main id="kit-test-root" style="height:700px"></main>');
      return;
    }
    const file = files.get(route);
    const name = route.startsWith("/resources/") ? route.slice("/resources/".length) : "";
    if (!file && !Object.hasOwn(catalog.files, name)) { response.writeHead(404).end(); return; }
    try {
      const bytes = file ? await readFile(file) : await resources.read(name);
      response.writeHead(200, { "content-type": mime[path.extname(route)] ?? "application/octet-stream" });
      response.end(bytes);
    } catch (error) { response.destroy(error); }
  });
  const work = await mkdtemp(path.join(tmpdir(), "officedex-real-kit-writers-"));
  let app;
  let kit;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    kit = KitClient.launch(binary, path.join(work, "kit"), { timeoutMs: 20_000 });
    const env = Object.fromEntries(["PATH", "LANG", "TMPDIR", "SystemRoot"].flatMap(key =>
      process.env[key] ? [[key, process.env[key]]] : []));
    app = await electron.launch({
      timeout: 20_000,
      executablePath: executable,
      args: [fileURLToPath(new URL("../smoke/window.cjs", import.meta.url))],
      env: { ...env, OFFICEDEX_DEV_USER_DATA_DIR: path.join(work, "profile") },
    });
    const page = await app.firstWindow();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.exposeFunction("readFonts", () => kit.request("font-catalog"));
    await page.exposeFunction("readFont", async id => (await kit.request("font-read", { resourceId: id })).bytes.toString("base64"));
    await page.goto(origin);

    await run(async (extension, artifact) => {
      if (extension !== "docx" && extension !== "xlsx") throw new Error("Invalid writer suite");
      const target = artifact ?? path.join(work, `blank.${extension}`);
      if (!artifact) await copyFile(new URL(`../../host/assets/blank.${extension}`, import.meta.url), target);
      const { suite, content, nextChangeSetRevision, documentId } = await kit.request("open", { path: target });
      await page.evaluate(async ({ suite, content, nextChangeSetRevision, catalog }) => {
        const { createOfflineEditor } = await import("/sdk.mjs");
        const editor = await createOfflineEditor({
          container: document.querySelector("#kit-test-root"), suite, mode: "edit", content,
          ...(suite === "sheet" ? { user: { uid: "1", name: "QA" } } : { nextChangeSetRevision }),
          language: "en-US", direction: "ltr",
          assets: { baseUrl: location.origin, resolveReadUrl: () => `${location.origin}/missing-test-media` },
          resources: { baseUrl: `${location.origin}/resources/`, catalog,
            runtimeScripts: ["shared/react.js", "shared/react-dom.js", "shared/react-aliases.js"] },
          fontProvider: {
            async getSystemCatalog() {
              const { pending, schemaVersion, catalogVersion, fonts } = await window.readFonts();
              return { status: "available", pending, catalog: { schemaVersion, catalogVersion, fonts } };
            },
            async readResource(id) {
              return Uint8Array.from(atob(await window.readFont(id)), char => char.charCodeAt(0));
            },
          },
        });
        editor.on("change", () => {});
        await editor.start();
        if (suite === "document") {
          const { createWordLiveStage } = await import("/word-live-stage.mjs");
          const writer = createWordLiveStage();
          window.fixtureWriter = {
            editor,
            apply: op => writer.applyBlock(editor.api.writer, op),
            ready: () => editor.api.writer.Word.run(async context => {
              context.document.getSelection().load("text");
              await context.sync();
            }),
            read: () => editor.api.writer.Word.run(async context => {
              const body = context.document.body;
              body.load("text");
              await context.sync();
              return body.text;
            }),
          };
        } else {
          const { createSheetLiveStage } = await import("/sheet-live-stage.mjs");
          const writer = createSheetLiveStage();
          window.fixtureWriter = {
            editor,
            apply: (region, camera) => writer.applyRegion(editor.api.sheet, region, camera),
            focus: index => writer.focusSheet(editor.api.sheet, index),
            ready: () => editor.api.sheet.workbook.getActiveWorksheet(),
            read: (name, row, column, rowCount, columnCount) => {
              const sheet = editor.api.sheet.workbook.getWorksheets().find(sheet => sheet.name === name);
              return Array.from({ length: rowCount }, (_, r) => Array.from({ length: columnCount }, (_, c) =>
                sheet.getCell(row + r, column + c).getCellText()));
            },
          };
        }
      }, { suite, content, nextChangeSetRevision, catalog });
      await page.waitForFunction(async () => {
        try { await window.fixtureWriter.ready(); return true; }
        catch (error) {
          if (error.name !== "PageControllerError") throw error;
          return false;
        }
      }, undefined, { timeout: 10_000, polling: 50 });
      return {
        apply: (op, camera) => page.evaluate(({ op, camera }) => window.fixtureWriter.apply(op, camera), { op, camera }),
        focus: index => page.evaluate(index => window.fixtureWriter.focus(index), index),
        read: (...args) => page.evaluate(args => window.fixtureWriter.read(...args), args),
        inspect: fn => page.evaluate(fn),
        async screenshot(path) {
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          });
          return await page.locator("#kit-test-root").screenshot({ path, caret: "hide", animations: "disabled", scale: "css" });
        },
        compareScreenshots: (live, final, exclude) => page.evaluate(async ({ live, final, exclude }) => {
          async function decode(png) {
            const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0);
            image.close();
            return ctx.getImageData(0, 0, canvas.width, canvas.height);
          }
          const [a, b] = await Promise.all([decode(live), decode(final)]);
          if (a.width !== b.width || a.height !== b.height) throw new Error("Mismatched parity image dimensions");
          let changed = 0, rawChanged = 0, compared = 0, inkA = 0, inkB = 0;
          for (let i = 0; i < a.data.length; i += 4) {
            const differs = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]),
              Math.abs(a.data[i + 2] - b.data[i + 2])) > 25;
            if (differs) rawChanged++;
            if (exclude && (i / 4) % a.width >= exclude.x && Math.floor(i / 4 / a.width) >= exclude.y) continue;
            compared++;
            if (Math.max(a.data[i], a.data[i + 1], a.data[i + 2]) < 160) inkA++;
            if (Math.max(b.data[i], b.data[i + 1], b.data[i + 2]) < 160) inkB++;
            if (differs) changed++;
          }
          return { width: a.width, height: a.height, changed, rawChanged, compared, inkA, inkB,
            rawFraction: rawChanged / (a.width * a.height), fraction: changed / compared };
        }, { live: live.toString("base64"), final: final.toString("base64"), exclude }),
        errors: () => [...pageErrors],
        async close() {
          await page.evaluate(() => window.fixtureWriter.editor.destroy());
          await kit.request("close", { documentId });
          await page.reload();
        },
      };
    });
  } finally {
    try { await app?.close(); }
    finally {
      try { await kit?.close(); }
      finally {
        await new Promise(resolve => server.close(resolve));
        await rm(work, { recursive: true, force: true });
      }
    }
  }
}
