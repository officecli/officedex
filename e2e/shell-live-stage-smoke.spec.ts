import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { validateEncodedImage } from "../packages/contracts/src/preview-image-validator.mjs";
import { expect, launchDesktop, requestDesktopHost, test } from "./support/v2-desktop";
import { editorReady, submitOffice, type HostFile } from "./support/v2-generation";
import { expectStageEdge } from "./support/stage-edge";

const execFileAsync = promisify(execFile);
const fixtureBinary = fileURLToPath(new URL("./fixtures/live-stage-officecli.mjs", import.meta.url));
const blankPptx = fileURLToPath(new URL("../apps/host/assets/blank.pptx", import.meta.url));
const validPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let c = 0xffffffff;
  for (let i = 0; i < body.length; i++) {
    c ^= body[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** Builds a genuine CRC-32 + zlib valid 1x1 RGB PNG for distinct RGB values. */
function makeValidPng(r: number, g: number, b: number, { corruptZlib = false } = {}): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idatPayload = corruptZlib ? Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff]) : deflateSync(Buffer.from([0x00, r, g, b]));
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idatPayload),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test.describe("native live presentation stage offline smoke", () => {
  test("draws native objects with images through real preload, Main, iframe, and Kit without falling back to static img", async ({ userData }) => {
    test.setTimeout(90_000);
    // Works identically against both dev Electron and a packaged executable (`OFFICEDEX_PACKAGED_EXECUTABLE`).
    const electronApp = await launchDesktop(userData);
    try {
      const page = await electronApp.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await page.addInitScript(() => {
        const smokeFrames = new Map<string, HTMLIFrameElement>();
        (globalThis as Record<string, unknown>).__odxSmokeRegisterFrame = (id: string, frame: HTMLIFrameElement) => {
          smokeFrames.set(id, frame);
        };
        window.addEventListener("message", event => {
          const id = event.data?.id;
          if (typeof id !== "string") return;
          const frame = smokeFrames.get(id);
          if (!frame) return;
          if (event.origin === "https://editor.officedex.local" && event.data?.type === "kit:connect") {
            event.stopImmediatePropagation();
            (window as unknown as { documents: { connect(sessionId: string): void } }).documents.connect(id);
            return;
          }
          if (event.origin === location.origin && event.data?.type === "host:port" && event.ports[0]) {
            event.stopImmediatePropagation();
            smokeFrames.delete(id);
            frame.contentWindow?.postMessage({ type: "kit:port", sessionId: id }, "https://editor.officedex.local", event.ports);
          }
        });
      });
      await page.reload();
      await expect(page.locator("#dx-sidebar")).toBeVisible();
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();

      const session = await page.evaluate(() => window.documents.editor.openLiveStage!(crypto.randomUUID()));
      expect(session.suite).toBe("presentation");

      // Mount the real Kit presentation iframe using the real Main MessagePort handoff.
      const iframeMounted = await page.evaluate(async sess => {
        const container = document.createElement("div");
        container.id = "odx-smoke-stage";
        container.style.cssText = "position:fixed;inset:0;z-index:9999;background:#0f172a";
        document.body.append(container);

        const ready = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Live stage iframe did not become ready")), 25_000);
          const unsub = window.documents.editor.onEvent(event => {
            if (event.sessionId !== sess.sessionId) return;
            if (event.type === "state") {
              clearTimeout(timer);
              unsub();
              resolve();
            } else if (event.type === "failure") {
              clearTimeout(timer);
              unsub();
              reject(new Error(event.detail));
            }
          });
        });

        const frame = document.createElement("iframe");
        frame.src = `https://editor.officedex.local/index.html?suite=${sess.suite}&session=${encodeURIComponent(sess.sessionId)}&locale=en`;
        frame.style.cssText = "width:100%;height:100%;border:0";
        (globalThis as unknown as { __odxSmokeRegisterFrame(id: string, el: HTMLIFrameElement): void })
          .__odxSmokeRegisterFrame(sess.sessionId, frame);
        container.append(frame);
        await ready;
        return true;
      }, session);
      expect(iframeMounted).toBe(true);

      // Confirm real __presentationSvgSlide host was installed inside the live Kit iframe.
      const kitFrame = page.frames().find(f => f.url().includes(`session=${encodeURIComponent(session.sessionId)}`));
      expect(kitFrame, "Expected live Kit presentation iframe to be attached").toBeTruthy();
      const hostInstalled = await kitFrame!.evaluate(() => {
        const host = (globalThis as Record<string, unknown>).__presentationSvgSlide as Record<string, unknown> | undefined;
        return Boolean(host && typeof host.compile === "function" && typeof host.draw === "function");
      });
      expect(hostInstalled).toBe(true);

      // R42 P2-3: Omitting drawId MUST be rejected before touching Kit (no ACK handshake bypass).
      const missingDrawId = await page.evaluate(
        sessionId =>
          window.documents.editor.command(sessionId, {
            id: crypto.randomUUID(),
            method: "stage.drawSlide",
            slide: 1,
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="0" y="0" width="100" height="100" fill="#111"/></svg>',
          }),
        session.sessionId,
      ) as { ok: boolean; error?: { code: string; untouched?: boolean } };
      expect(missingDrawId.ok).toBe(false);
      expect(missingDrawId.error?.code).toBe("LIVE_STAGE_SLIDE_ERROR");
      expect(missingDrawId.error?.untouched).toBe(true);

      // Draw slide 1 with background, card rect, title text, and real PNG image asset via real IPC
      // using the real preparing -> stage.ackCover handshake!
      const slide1Svg = `<svg viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
        <rect x="72" y="96" width="520" height="240" rx="16" fill="#1E293B"/>
        <text x="108" y="180" font-family="Arial" font-size="40" font-weight="700" fill="#F8FAFC">Packaged Smoke Slide</text>
        <image x="660" y="120" width="420" height="300" href="hero.png"/>
      </svg>`;
      const { draw1, preparingDrawIds, drawId1 } = await page.evaluate(
        async ({ sessionId, svg, png }) => {
          const drawId = crypto.randomUUID();
          const seenPreparing: string[] = [];
          const off = window.documents.editor.onEvent(event => {
            if (event.sessionId === sessionId && event.type === "stageProgress" && event.phase === "preparing") {
              seenPreparing.push(event.drawId);
              void window.documents.editor.command(sessionId, {
                id: crypto.randomUUID(),
                method: "stage.ackCover",
                drawId: event.drawId,
              });
            }
          });
          try {
            const result = await window.documents.editor.command(sessionId, {
              id: crypto.randomUUID(),
              method: "stage.drawSlide",
              slide: 1,
              drawId,
              svg,
              assets: { "hero.png": { data: png, mimeType: "image/png" } },
            });
            return { draw1: result, preparingDrawIds: seenPreparing, drawId1: drawId };
          } finally {
            off();
          }
        },
        { sessionId: session.sessionId, svg: slide1Svg, png: validPngBase64 },
      ) as {
        draw1: { ok: boolean; result?: { slide: number; objects: number; nativeShapes?: number; nativeImages?: number; partial?: boolean } };
        preparingDrawIds: string[];
        drawId1: string;
      };

      expect(preparingDrawIds).toEqual([drawId1]);
      expect(draw1.ok).toBe(true);
      expect(draw1.result?.slide).toBe(1);
      expect(draw1.result?.partial).toBe(false);
      expect(draw1.result?.objects).toBeGreaterThanOrEqual(3);
      expect(draw1.result?.nativeShapes ?? 0).toBeGreaterThanOrEqual(3);
      expect(draw1.result?.nativeImages ?? 0).toBeGreaterThanOrEqual(1);

      // Snapshot Slide 1's actual live Kit Office.js shapes (IDs & types) BEFORE testing rejected redraws.
      const beforeRejectSnapshot = await kitFrame!.evaluate(() =>
        import("/mount.mjs").then((mod: { inspectPresentationSlide: (n: number) => Promise<{ slideCount: number; shapes: Array<{ id: string; name: string; type: string }> }> }) =>
          mod.inspectPresentationSlide(1),
        ),
      );
      expect(beforeRejectSnapshot.shapes.length).toBeGreaterThanOrEqual(3);
      expect(beforeRejectSnapshot.shapes.some(s => /^(?:image|picture)$/i.test(s.type))).toBe(true);

      // Verify structured IPC error codes survive Electron IPC without escalating to session teardown:
      // (a) Forbidden <foreignObject>, (b) CSS image-set() with line continuation, and
      // (c) CRC-valid PNG with corrupt zlib payload rejected by real Chromium createImageBitmap preflight
      //     BEFORE clearing Slide 1's existing native objects!
      const badDraw = await page.evaluate(
        sessionId =>
          window.documents.editor.command(sessionId, {
            id: crypto.randomUUID(),
            method: "stage.drawSlide",
            slide: 1,
            drawId: crypto.randomUUID(),
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><foreignObject width="10" height="10"/></svg>',
          }),
        session.sessionId,
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(badDraw.ok).toBe(false);
      expect(badDraw.error?.code).toBe("LIVE_STAGE_SLIDE_ERROR");

      const cssImageSetDraw = await page.evaluate(
        ({ sessionId, png }) =>
          window.documents.editor.command(sessionId, {
            id: crypto.randomUUID(),
            method: "stage.drawSlide",
            slide: 1,
            drawId: crypto.randomUUID(),
            svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" style="background-image:image-set(&quot;da\\&#10;ta:image/png;base64,${png}&quot; 1x)"><rect x="0" y="0" width="100" height="100" fill="#111"/></svg>`,
          }),
        { sessionId: session.sessionId, png: validPngBase64 },
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(cssImageSetDraw.ok).toBe(false);
      expect(cssImageSetDraw.error?.code).toBe("LIVE_STAGE_SLIDE_ERROR");

      const corruptZlibPngB64 = makeValidPng(10, 20, 30, { corruptZlib: true }).toString("base64");
      expect(validateEncodedImage(corruptZlibPngB64, "image/png").ok).toBe(true);
      const corruptDecodeDraw = await page.evaluate(
        ({ sessionId, png }) =>
          window.documents.editor.command(sessionId, {
            id: crypto.randomUUID(),
            method: "stage.drawSlide",
            slide: 1,
            drawId: crypto.randomUUID(),
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="40" y="40" width="200" height="100" fill="#222"/><image x="300" y="40" width="200" height="200" href="broken.png"/></svg>',
            assets: { "broken.png": { data: png, mimeType: "image/png" } },
          }),
        { sessionId: session.sessionId, png: corruptZlibPngB64 },
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(corruptDecodeDraw.ok).toBe(false);
      expect(corruptDecodeDraw.error?.code).toBe("LIVE_STAGE_SLIDE_ERROR");

      // Re-read Slide 1 directly via Kit Office.js (NOT stale dataset) and confirm the EXACT shape IDs & types survived!
      const afterRejectSnapshot = await kitFrame!.evaluate(() =>
        import("/mount.mjs").then((mod: { inspectPresentationSlide: (n: number) => Promise<{ slideCount: number; shapes: Array<{ id: string; name: string; type: string }> }> }) =>
          mod.inspectPresentationSlide(1),
        ),
      );
      expect(afterRejectSnapshot.shapes).toEqual(beforeRejectSnapshot.shapes);

      // Confirm no static fallback <img> appeared and Kit presentation surface rendered natively.
      await expect(page.locator("img.shell-streamed-slide")).toHaveCount(0);
      const renderedEvidence = await kitFrame!.evaluate(() => {
        const root = document.querySelector("#canvas");
        const rect = root?.getBoundingClientRect();
        return {
          ready: document.documentElement.dataset.ready,
          childCount: root?.childElementCount ?? 0,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
        };
      });
      expect(renderedEvidence.ready).toBe("presentation");
      expect(renderedEvidence.childCount).toBeGreaterThan(0);
      expect(renderedEvidence.width).toBeGreaterThan(100);
      expect(renderedEvidence.height).toBeGreaterThan(100);

      // Cancel and close cleanly; verify scratch directory is cleaned up from userData.
      const cancelRes = await page.evaluate(
        sessionId => window.documents.editor.command(sessionId, { id: crypto.randomUUID(), method: "stage.cancel" }),
        session.sessionId,
      ) as { ok: boolean; result?: { status: string } };
      expect(cancelRes.ok).toBe(true);
      expect(cancelRes.result?.status).toBe("stopped");

      await page.evaluate(async sessionId => {
        document.querySelector("#odx-smoke-stage")?.remove();
        await window.documents.editor.close(sessionId);
      }, session.sessionId);

      // Verify final PPTX handoff works cleanly after closing the live stage.
      const hostRequest = requestDesktopHost(page);
      const handoffCopy = path.join(path.dirname(userData), "HandoffSmoke.pptx");
      await copyFile(blankPptx, handoffCopy);
      await electronApp.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), handoffCopy);
      let handoffRecord: HostFile | undefined;
      await expect.poll(async () => {
        handoffRecord = (await hostRequest<HostFile[]>("GET", "/v1/files")).find(item => item.name === "HandoffSmoke.pptx");
        return handoffRecord?.id;
      }, { timeout: 20_000 }).toBeTruthy();
      await editorReady(page, handoffRecord!, "pptx");

      // When running against a packaged executable, exercise the ACTUAL production bundled Host
      // modules inside `app.asar` (no manual `app.asar.unpacked` path stitching!) so esbuild's
      // production `app.asar` -> `app.asar.unpacked` rewrite, worker launch, asset confinement
      // (symlink & hardlink rejection with real valid PNGs), and native Kit image draw are ALL proven.
      const packagedExe = process.env.OFFICEDEX_PACKAGED_EXECUTABLE;
      if (packagedExe) {
        await chmod(fixtureBinary, 0o755);
        const resourcesDir = process.platform === "darwin"
          ? path.resolve(path.dirname(packagedExe), "../Resources")
          : path.join(path.dirname(packagedExe), "resources");
        const bundledGenerationModule = path.join(resourcesDir, "app.asar", "packages/harness-tools/src/officecli-generation.mjs");
        const taskRoot = await realpath(await mkdtemp(path.join(tmpdir(), "odx-packed-host-")));
        try {
          // Run the REAL bundled Host `createOfficecliGeneration` from inside `app.asar` against our deterministic fixture!
          // Spawn `packagedExe` directly (a real native .exe on Windows and Mach-O binary on macOS) with
          // `ELECTRON_RUN_AS_NODE=1` and a cwd containing `agent-bridge` + `package.json` (`type: module`),
          // so `spawn(binary, ["agent-bridge"])` works on BOTH macOS and Windows with zero shell, `.cmd`, or `PATH`!
          const outputDir = path.join(taskRoot, "out");
          const launcherCwd = path.join(taskRoot, "launcher");
          await mkdir(outputDir);
          await mkdir(launcherCwd);
          await writeFile(path.join(launcherCwd, "package.json"), JSON.stringify({ type: "module" }));
          await writeFile(
            path.join(launcherCwd, "agent-bridge"),
            `import ${JSON.stringify(pathToFileURL(fixtureBinary).href)};\n`,
          );
          const { stdout: genStdout } = await execFileAsync(
            packagedExe,
            [
              "--input-type=module",
              "-e",
              `import { pathToFileURL } from "node:url";
               const { createOfficecliGeneration } = await import(pathToFileURL(process.env.ODX_GEN_MOD).href);
               const runner = createOfficecliGeneration({
                 binary: process.execPath,
                 cwd: process.env.ODX_LAUNCHER_CWD,
                 env: {
                   ELECTRON_RUN_AS_NODE: "1",
                   ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                   ...(process.platform === "win32" && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
                 },
               });
               const slides = [];
               const result = await runner.generatePptx(
                 { prompt: "Packaged bundled host live stage test", outputDir: process.env.ODX_OUT_DIR },
                 { onSlide: frame => slides.push(frame) },
               );
               process.stdout.write(JSON.stringify({ result, slides }));`,
            ],
            {
              env: {
                ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                ...(process.platform === "win32" && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
                ELECTRON_RUN_AS_NODE: "1",
                ODX_GEN_MOD: bundledGenerationModule,
                ODX_LAUNCHER_CWD: launcherCwd,
                ODX_OUT_DIR: outputDir,
              },
              timeout: 15_000,
            },
          );
          const bundledRun = JSON.parse(genStdout) as {
            result: { documentType: string };
            slides: Array<{ slideIndex: number; svg: string; assets?: Record<string, { data: string; mimeType: string }> }>;
          };
          expect(bundledRun.result.documentType).toBe("pptx");
          expect(bundledRun.slides.length).toBeGreaterThanOrEqual(2);
          expect(bundledRun.slides[0].assets?.["hero.png"]?.mimeType).toBe("image/png");
          expect(bundledRun.slides[0].assets?.["hero.png"]?.data).toBeTruthy();

          // Feed the bundled Host's slide+asset output into a fresh packaged live Kit stage and read back native image!
          const packedStage = await page.evaluate(() => window.documents.editor.openLiveStage!(crypto.randomUUID()));
          try {
            const packedMounted = await page.evaluate(async sess => {
              const container = document.createElement("div");
              container.id = "odx-packed-stage";
              container.style.cssText = "position:fixed;inset:0;z-index:9999;background:#0f172a";
              document.body.append(container);
              const frame = document.createElement("iframe");
              frame.src = `https://editor.officedex.local/index.html?session=${encodeURIComponent(sess.sessionId)}&suite=presentation&lang=en`;
              frame.style.cssText = "display:block;width:100%;height:100%;border:0";
              (globalThis as Record<string, (id: string, f: HTMLIFrameElement) => void>).__odxSmokeRegisterFrame(sess.sessionId, frame);
              return await new Promise<boolean>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("Timed out waiting for packaged Kit stage")), 20_000);
                const off = window.documents.editor.onEvent(event => {
                  if (event.sessionId !== sess.sessionId) return;
                  if (event.type === "state") { clearTimeout(timer); off(); resolve(true); }
                  else if (event.type === "failure") { clearTimeout(timer); off(); reject(new Error(event.detail)); }
                });
                container.append(frame);
              });
            }, packedStage);
            expect(packedMounted).toBe(true);
            const { packedDraw, packedPreparing } = await page.evaluate(
              async ({ sessionId, slide }) => {
                const drawId = crypto.randomUUID();
                const seenPreparing: string[] = [];
                const off = window.documents.editor.onEvent(event => {
                  if (event.sessionId === sessionId && event.type === "stageProgress" && event.phase === "preparing") {
                    seenPreparing.push(event.drawId);
                    void window.documents.editor.command(sessionId, {
                      id: crypto.randomUUID(),
                      method: "stage.ackCover",
                      drawId: event.drawId,
                    });
                  }
                });
                try {
                  const res = await window.documents.editor.command(sessionId, {
                    id: crypto.randomUUID(),
                    method: "stage.drawSlide",
                    slide: slide.slideIndex + 1,
                    drawId,
                    svg: slide.svg,
                    assets: slide.assets,
                  });
                  return { packedDraw: res, packedPreparing: seenPreparing };
                } finally {
                  off();
                }
              },
              { sessionId: packedStage.sessionId, slide: bundledRun.slides[0] },
            ) as {
              packedDraw: { ok: boolean; result?: { nativeShapes?: number; nativeImages?: number; partial?: boolean } };
              packedPreparing: string[];
            };
            expect(packedPreparing.length).toBe(1);
            expect(packedDraw.ok).toBe(true);
            expect(packedDraw.result?.partial).toBe(false);
            expect(packedDraw.result?.nativeShapes ?? 0).toBeGreaterThanOrEqual(3);
            expect(packedDraw.result?.nativeImages ?? 0).toBeGreaterThanOrEqual(1);
          } finally {
            await page.evaluate(async sessionId => {
              document.querySelector("#odx-packed-stage")?.remove();
              await window.documents.editor.close(sessionId);
            }, packedStage.sessionId);
          }
        } finally {
          await rm(taskRoot, { recursive: true, force: true });
        }
      }

      const remainingEntries = await readdir(userData);
      expect(remainingEntries.filter(name => name.startsWith("deck-live-stage-"))).toEqual([]);
    } finally {
      await electronApp.close();
    }
  });

  test("packaged bundled asset reader enforces hardlink confinement with genuine valid PNGs", async () => {
    const packagedExe = process.env.OFFICEDEX_PACKAGED_EXECUTABLE;
    test.skip(!packagedExe, "Packaged asset reader confinement smoke applies to packaged executables.");
    test.setTimeout(30_000);
    const resourcesDir = process.platform === "darwin"
      ? path.resolve(path.dirname(packagedExe!), "../Resources")
      : path.join(path.dirname(packagedExe!), "resources");
    const bundledReaderModule = path.join(resourcesDir, "app.asar", "packages/harness-tools/src/officecli-asset-reader.mjs");
    const taskRoot = await realpath(await mkdtemp(path.join(tmpdir(), "odx-packed-hardlink-")));
    try {
      const confinementRoot = path.join(taskRoot, "confine");
      const assetsDir = path.join(confinementRoot, ".mop-assets");
      await mkdir(assetsDir, { recursive: true });
      const goodPngBytes = makeValidPng(16, 185, 129);
      const hardPngBytes = makeValidPng(59, 130, 246);
      for (const candidate of [goodPngBytes, hardPngBytes]) {
        expect(validateEncodedImage(candidate.toString("base64"), "image/png").ok).toBe(true);
      }
      const goodDigest = createHash("sha256").update(goodPngBytes).digest("hex");
      const hardDigest = createHash("sha256").update(hardPngBytes).digest("hex");
      await writeFile(path.join(assetsDir, `${goodDigest}.png`), goodPngBytes);
      const outsideHard = path.join(taskRoot, "outside-hard.png");
      await writeFile(outsideHard, hardPngBytes);
      await link(outsideHard, path.join(assetsDir, `${hardDigest}.png`));

      const { stdout: readerStdout } = await execFileAsync(
        packagedExe!,
        [
          "--input-type=module",
          "-e",
          `import { pathToFileURL } from "node:url";
           const { openTaskRootAnchor, readConfinedSlideAssets } = await import(pathToFileURL(process.env.ODX_READER_MOD).href);
           const anchor = await openTaskRootAnchor(process.env.ODX_CONFINE_ROOT);
           try {
             const result = await readConfinedSlideAssets({
               anchor,
               relSegments: [".mop-assets"],
               items: JSON.parse(process.env.ODX_ITEMS),
               maxSlideBytes: 1024 * 1024,
               maxAssets: 8,
               timeoutMs: 5000,
             });
             process.stdout.write(JSON.stringify(result ?? {}));
           } finally {
             await anchor?.close();
           }`,
        ],
        {
          env: {
            ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.platform === "win32" && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
            ELECTRON_RUN_AS_NODE: "1",
            ODX_READER_MOD: bundledReaderModule,
            ODX_CONFINE_ROOT: confinementRoot,
            ODX_ITEMS: JSON.stringify([
              { name: "good.png", digest: goodDigest, exts: [".png"] },
              { name: "hard.png", digest: hardDigest, exts: [".png"] },
            ]),
          },
          timeout: 10_000,
        },
      );
      const parsed = JSON.parse(readerStdout) as Record<string, { data: string }>;
      expect(Object.keys(parsed)).toEqual(["good.png"]);
      expect(parsed["good.png"].data).toBe(goodPngBytes.toString("base64"));
    } finally {
      await rm(taskRoot, { recursive: true, force: true });
    }
  });

  test("packaged bundled asset reader enforces symlink confinement with genuine valid PNGs", async () => {
    const packagedExe = process.env.OFFICEDEX_PACKAGED_EXECUTABLE;
    test.skip(!packagedExe, "Packaged asset reader confinement smoke applies to packaged executables.");
    test.setTimeout(30_000);
    const resourcesDir = process.platform === "darwin"
      ? path.resolve(path.dirname(packagedExe!), "../Resources")
      : path.join(path.dirname(packagedExe!), "resources");
    const bundledReaderModule = path.join(resourcesDir, "app.asar", "packages/harness-tools/src/officecli-asset-reader.mjs");
    const taskRoot = await realpath(await mkdtemp(path.join(tmpdir(), "odx-packed-symlink-")));
    try {
      const confinementRoot = path.join(taskRoot, "confine");
      const assetsDir = path.join(confinementRoot, ".mop-assets");
      await mkdir(assetsDir, { recursive: true });
      const goodPngBytes = makeValidPng(16, 185, 129);
      const symPngBytes = makeValidPng(239, 68, 68);
      for (const candidate of [goodPngBytes, symPngBytes]) {
        expect(validateEncodedImage(candidate.toString("base64"), "image/png").ok).toBe(true);
      }
      const goodDigest = createHash("sha256").update(goodPngBytes).digest("hex");
      const symDigest = createHash("sha256").update(symPngBytes).digest("hex");
      await writeFile(path.join(assetsDir, `${goodDigest}.png`), goodPngBytes);
      const outsideSym = path.join(taskRoot, "outside-sym.png");
      await writeFile(outsideSym, symPngBytes);
      try {
        await symlink(outsideSym, path.join(assetsDir, `${symDigest}.png`));
      } catch (error: unknown) {
        const code = (error as { code?: string } | null)?.code;
        if (process.platform === "win32" && code === "EPERM") {
          test.skip(
            true,
            "Windows runner lacks SeCreateSymbolicLinkPrivilege / Developer Mode to create file symlinks; release verification requires a symlink-capable Windows runner.",
          );
          return;
        }
        throw error;
      }

      const { stdout: readerStdout } = await execFileAsync(
        packagedExe!,
        [
          "--input-type=module",
          "-e",
          `import { pathToFileURL } from "node:url";
           const { openTaskRootAnchor, readConfinedSlideAssets } = await import(pathToFileURL(process.env.ODX_READER_MOD).href);
           const anchor = await openTaskRootAnchor(process.env.ODX_CONFINE_ROOT);
           try {
             const result = await readConfinedSlideAssets({
               anchor,
               relSegments: [".mop-assets"],
               items: JSON.parse(process.env.ODX_ITEMS),
               maxSlideBytes: 1024 * 1024,
               maxAssets: 8,
               timeoutMs: 5000,
             });
             process.stdout.write(JSON.stringify(result ?? {}));
           } finally {
             await anchor?.close();
           }`,
        ],
        {
          env: {
            ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.platform === "win32" && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
            ELECTRON_RUN_AS_NODE: "1",
            ODX_READER_MOD: bundledReaderModule,
            ODX_CONFINE_ROOT: confinementRoot,
            ODX_ITEMS: JSON.stringify([
              { name: "good.png", digest: goodDigest, exts: [".png"] },
              { name: "sym.png", digest: symDigest, exts: [".png"] },
            ]),
          },
          timeout: 10_000,
        },
      );
      const parsed = JSON.parse(readerStdout) as Record<string, { data: string }>;
      expect(Object.keys(parsed)).toEqual(["good.png"]);
      expect(parsed["good.png"].data).toBe(goodPngBytes.toString("base64"));
    } finally {
      await rm(taskRoot, { recursive: true, force: true });
    }
  });

  test("streams deterministic fixture deck into native Kit stage (no static fallback) and hands off final PPTX", async () => {
    test.skip(Boolean(process.env.OFFICEDEX_PACKAGED_EXECUTABLE), "Fixture OfficeCLI override applies to development builds.");
    test.setTimeout(90_000);
    await chmod(fixtureBinary, 0o755);

    const directory = await mkdtemp(path.join(tmpdir(), "officedex-live-stage-e2e-"));
    const userData = path.join(directory, "data");
    const gateFile = path.join(directory, "release-completion.flag");
    await mkdir(userData);

    const electronApp = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: fixtureBinary,
      OFFICEDEX_LIVE_STAGE_GATE_FILE: gateFile,
    });
    try {
      const page = await electronApp.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await expect(page.locator("#dx-sidebar")).toBeVisible();
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();

      const hostRequest = requestDesktopHost(page);
      // Configure an offline BYOK provider so Host's explicit PPTX generation path skips hosted auth/network.
      await hostRequest("PUT", "/v1/models", {
        type: "openai",
        protocol: "chat",
        baseUrl: "https://offline-smoke.invalid/v1",
        model: "gpt-4o",
        apiKey: "offline-smoke-key",
      });
      await hostRequest("PUT", "/v1/models/selection", { id: "custom" });

      const session = await submitOffice(
        page,
        "pptx",
        `Create a new PowerPoint presentation with two slides for offline live stage verification. [gate:${gateFile}]`,
      );
      expect(session).toBeTruthy();

      // Wait for the REAL native Kit live stage to appear and draw slides with native PowerPoint shapes!
      const liveDeck = page.locator('[data-testid="shell-live-deck"]');
      await expect(liveDeck).toBeVisible({ timeout: 30_000 });
      await expect(liveDeck).toHaveAttribute("data-drawn-slides", "2", { timeout: 30_000 });
      await expectStageEdge(page);

      // MUST NOT fall back to static <img class="shell-streamed-slide">.
      await expect(page.locator("img.shell-streamed-slide")).toHaveCount(0);

      // Verify the Kit iframe inside the live stage genuinely loaded __presentationSvgSlide,
      // drew Slide 1 with its native picture object (not degraded to placeholder), and drew Slide 2.
      const stageFrame = page.frames().find(f =>
        f.url().startsWith("https://editor.officedex.local/index.html?") && f.url().includes("suite=presentation"),
      );
      expect(stageFrame, "Expected native Kit live stage iframe").toBeTruthy();
      const iframeEvidence = await stageFrame!.evaluate(() => {
        const root = document.querySelector("#canvas");
        const rect = root?.getBoundingClientRect();
        const perSlide = JSON.parse(document.documentElement.dataset.liveStageSlides ?? "{}") as Record<
          string,
          { objects: number; nativeShapes: number; nativeImages: number; partial: boolean }
        >;
        const attentionOverlay = document.querySelector<SVGSVGElement>('[data-mop-attention-overlay="true"]');
        const viewport = attentionOverlay?.closest<HTMLElement>('[data-mop-svg-viewport="true"]');
        const slideSvg = viewport
          ? [...viewport.querySelectorAll<SVGSVGElement>("svg")].find(
              el =>
                el !== attentionOverlay &&
                el.getAttribute("data-mop-attention-overlay") !== "true" &&
                el.style.display !== "none" &&
                el.getBoundingClientRect().width > 0,
            )
          : null;
        const overlayRect = attentionOverlay?.getBoundingClientRect();
        const slideRect = slideSvg?.getBoundingClientRect();
        return {
          ready: document.documentElement.dataset.ready,
          hasSvgSlideHost: typeof (globalThis as Record<string, unknown>).__presentationSvgSlide === "object",
          perSlide,
          childCount: root?.childElementCount ?? 0,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          attentionAligned:
            overlayRect && slideRect && attentionOverlay?.style.display !== "none"
              ? {
                  dx: Math.abs(overlayRect.left - slideRect.left),
                  dy: Math.abs(overlayRect.top - slideRect.top),
                }
              : null,
        };
      });
      expect(iframeEvidence.ready).toBe("presentation");
      expect(iframeEvidence.hasSvgSlideHost).toBe(true);
      expect(iframeEvidence.perSlide["1"]?.partial).toBe(false);
      expect(iframeEvidence.perSlide["1"]?.nativeShapes).toBeGreaterThanOrEqual(3);
      expect(iframeEvidence.perSlide["1"]?.nativeImages).toBeGreaterThanOrEqual(1);
      expect(iframeEvidence.perSlide["2"]?.partial).toBe(false);
      expect(iframeEvidence.perSlide["2"]?.nativeShapes).toBeGreaterThanOrEqual(2);
      expect(iframeEvidence.childCount).toBeGreaterThan(0);
      expect(iframeEvidence.width).toBeGreaterThan(100);
      expect(iframeEvidence.height).toBeGreaterThan(100);
      expect(iframeEvidence.attentionAligned).not.toBeNull();
      expect(iframeEvidence.attentionAligned!.dx).toBeLessThanOrEqual(2);
      expect(iframeEvidence.attentionAligned!.dy).toBeLessThanOrEqual(2);

      // Release the fixture to emit task.output + task.completed and verify final PPTX handoff!
      await writeFile(gateFile, "go");
      let artifact: HostFile | undefined;
      await expect.poll(async () => {
        const files = await hostRequest<HostFile[]>("GET", "/v1/files");
        artifact = files.find(file => file.name.endsWith(".pptx"));
        return artifact?.id;
      }, { timeout: 25_000 }).toBeTruthy();

      await editorReady(page, artifact!, "pptx");
      await expect(page.locator('[data-testid="shell-live-deck"], img.shell-streamed-slide')).toHaveCount(0);
      await expect.poll(async () => {
        const entries = await readdir(userData);
        return entries.filter(name => name.startsWith("deck-live-stage-")).length;
      }, { timeout: 10_000 }).toBe(0);
    } finally {
      await electronApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("static fallback PresentationStage / StreamingSlide strips image-set() with CSS line continuations and renders cleanly in real Chromium", async () => {
    test.skip(Boolean(process.env.OFFICEDEX_PACKAGED_EXECUTABLE), "Fixture OfficeCLI override applies to development builds.");
    test.setTimeout(90_000);
    await chmod(fixtureBinary, 0o755);

    const directory = await mkdtemp(path.join(tmpdir(), "officedex-static-sanitize-e2e-"));
    const userData = path.join(directory, "data");
    const slide2GateFile = path.join(directory, "release-slide2.flag");
    const gateFile = path.join(directory, "release-completion.flag");
    await mkdir(userData);

    const bombIhdr = Buffer.alloc(13);
    bombIhdr.writeUInt32BE(5000, 0);
    bombIhdr.writeUInt32BE(5000, 4);
    bombIhdr[8] = 8;
    bombIhdr[9] = 2;
    const bombPngB64 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk("IHDR", bombIhdr),
      makePngChunk("IDAT", Buffer.from([0x00])),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");

    const electronApp = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: fixtureBinary,
      OFFICEDEX_LIVE_STAGE_GATE_FILE: gateFile,
    });
    try {
      const page = await electronApp.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      // Inject a CSS image-set() + line-continuation pixel bomb on Slide 1 (held BEFORE Slide 2 is released)
      // AND install a MutationObserver recording every `img.shell-streamed-slide` ever inserted or mutated,
      // proving Slide 1 NEVER enters the DOM before Slide 2 arrives and renders sanitized in real Chromium!
      await page.addInitScript((bomb: string) => {
        const probe = {
          slide1Injected: false,
          slide2Injected: false,
          observedImgSrcs: [] as string[],
        };
        (globalThis as Record<string, unknown>).__odxStaticSmoke = probe;
        const recordImg = (node: Node) => {
          if (node instanceof HTMLImageElement && node.classList.contains("shell-streamed-slide")) {
            probe.observedImgSrcs.push(node.getAttribute("src") ?? "");
          } else if (node instanceof Element) {
            node.querySelectorAll("img.shell-streamed-slide").forEach(img => {
              probe.observedImgSrcs.push(img.getAttribute("src") ?? "");
            });
          }
        };
        const observer = new MutationObserver(mutations => {
          for (const m of mutations) {
            if (m.type === "attributes" && m.target instanceof HTMLImageElement && m.target.classList.contains("shell-streamed-slide")) {
              probe.observedImgSrcs.push(m.target.getAttribute("src") ?? "");
            } else {
              m.addedNodes.forEach(recordImg);
            }
          }
        });
        window.addEventListener("DOMContentLoaded", () => {
          observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
        });

        const NativeWS = window.WebSocket;
        const onMessageDesc = Object.getOwnPropertyDescriptor(NativeWS.prototype, "onmessage");
        const injectPayload = (raw: string) => {
          try {
            const msg = JSON.parse(raw);
            if (msg?.type === "pptx.vibe_ops" && msg.slideIndex === 0 && typeof msg.svg === "string") {
              probe.slide1Injected = true;
              // Inject CSS image-set() + line-continuation pixel bomb on Slide 1 (must be blocked by Shell ingress).
              msg.svg =
                `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90" style="background-image:image-set(&quot;da\\&#10;ta:image/png;base64,${bomb}&quot; 1x)">` +
                `<style>rect { background-image: image-set("da\\\nta:image/png;base64,${bomb}" 1x); }</style>` +
                `<rect width="160" height="90" fill="#0F172A"/>` +
                `<text x="12" y="52" fill="#FFFFFF">Malicious Slide 1</text>` +
                `</svg>`;
              return JSON.stringify(msg);
            }
            if (msg?.type === "pptx.vibe_ops" && msg.slideIndex === 1 && typeof msg.svg === "string") {
              probe.slide2Injected = true;
              // Inject forbidden <foreignObject> + unresolved <image> on Slide 2 so real StreamingSlide
              // DOM sanitization is ALSO verified end-to-end inside Chromium!
              msg.svg = msg.svg.replace(
                "</svg>",
                '<foreignObject width="10" height="10"/><image x="20" y="20" width="80" height="60" href="missing-static.png"/></svg>',
              );
              return JSON.stringify(msg);
            }
          } catch {}
          return raw;
        };
        const PatchedWS = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
          const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
          if (onMessageDesc?.set) {
            let userHandler: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
            Object.defineProperty(ws, "onmessage", {
              configurable: true,
              get() { return userHandler; },
              set(fn: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
                userHandler = fn;
                onMessageDesc.set!.call(ws, fn ? (event: MessageEvent) => {
                  if (typeof event.data === "string") {
                    const patched = injectPayload(event.data);
                    if (patched !== event.data) {
                      fn.call(ws, new MessageEvent("message", { data: patched }));
                      return;
                    }
                  }
                  fn.call(ws, event);
                } : null);
              },
            });
          }
          const origAdd = ws.addEventListener.bind(ws);
          ws.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
            if (type !== "message" || typeof listener !== "function") {
              return origAdd(type, listener, opts);
            }
            return origAdd(type, (event: Event) => {
              const me = event as MessageEvent;
              if (typeof me.data === "string") {
                const patched = injectPayload(me.data);
                if (patched !== me.data) {
                  listener.call(ws, new MessageEvent("message", { data: patched }));
                  return;
                }
              }
              listener.call(ws, event);
            }, opts);
          }) as typeof ws.addEventListener;
          return ws;
        } as unknown as typeof WebSocket;
        PatchedWS.prototype = NativeWS.prototype;
        Object.assign(PatchedWS, {
          CONNECTING: NativeWS.CONNECTING,
          OPEN: NativeWS.OPEN,
          CLOSING: NativeWS.CLOSING,
          CLOSED: NativeWS.CLOSED,
        });
        window.WebSocket = PatchedWS;
      }, bombPngB64);
      await page.reload();
      await expect(page.locator("#dx-sidebar")).toBeVisible();
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();

      // Occupy Main's single live stage slot so Shell's real `createKitCanvas` receives
      // `LIVE_STAGE_SESSION_CLOSED` and switches cleanly to static `PresentationStage` / `StreamingSlide`!
      const heldStage = await page.evaluate(() => window.documents.editor.openLiveStage!(crypto.randomUUID()));
      try {
        const hostRequest = requestDesktopHost(page);
        await hostRequest("PUT", "/v1/models", {
          type: "openai",
          protocol: "chat",
          baseUrl: "https://offline-smoke.invalid/v1",
          model: "gpt-4o",
          apiKey: "offline-smoke-key",
        });
        await hostRequest("PUT", "/v1/models/selection", { id: "custom" });

        await submitOffice(
          page,
          "pptx",
          `Create a presentation for real Chromium static fallback sanitization verification. [slide2-gate:${slide2GateFile}] [gate:${gateFile}]`,
        );

        // Phase 1: Confirm malicious Slide 1 arrived over WebSocket and was REJECTED before Slide 2 is even released!
        await expect.poll(
          () => page.evaluate(() => (globalThis as Record<string, { slide1Injected: boolean }>).__odxStaticSmoke.slide1Injected),
          { timeout: 20_000 },
        ).toBe(true);
        await page.waitForTimeout(300);
        await expect(page.locator("img.shell-streamed-slide")).toHaveCount(0);
        const phase1Observed = await page.evaluate(() => (globalThis as Record<string, { observedImgSrcs: string[]; slide2Injected: boolean }>).__odxStaticSmoke);
        expect(phase1Observed.slide2Injected).toBe(false);
        expect(phase1Observed.observedImgSrcs).toEqual([]);

        // Phase 2: Release Slide 2 and assert sanitized Slide 2 renders cleanly with naturalWidth > 0
        // and the full MutationObserver history NEVER contained Slide 1 or the pixel bomb!
        await writeFile(slide2GateFile, "go");
        const staticImg = page.locator("img.shell-streamed-slide");
        await expect(staticImg).toBeVisible({ timeout: 30_000 });
        const imgEvidence = await staticImg.evaluate(async (el: HTMLImageElement, bomb: string) => {
          if (!el.complete) {
            await new Promise<void>(resolve => {
              el.addEventListener("load", () => resolve(), { once: true });
              el.addEventListener("error", () => resolve(), { once: true });
            });
          }
          const rawSvg = decodeURIComponent(el.getAttribute("src") ?? "").replace(/^data:image\/svg\+xml;charset=utf-8,/, "");
          const parsed = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
          const observed = (globalThis as Record<string, { observedImgSrcs: string[] }>).__odxStaticSmoke.observedImgSrcs;
          return {
            complete: el.complete,
            naturalWidth: el.naturalWidth,
            naturalHeight: el.naturalHeight,
            alt: el.getAttribute("alt"),
            rootStyle: parsed.documentElement.getAttribute("style"),
            styleTagCount: parsed.querySelectorAll("style").length,
            foreignObjectCount: parsed.querySelectorAll("foreignObject").length,
            missingPlaceholderCount: parsed.querySelectorAll('rect[data-missing-asset="true"]').length,
            containsImageSet: /image-set/i.test(rawSvg),
            containsBomb: rawSvg.includes(bomb),
            containsMaliciousSlide1: rawSvg.includes("Malicious Slide 1"),
            containsSlide2: rawSvg.includes("Second Native Slide"),
            anyObservedSlide1OrBomb: observed.some(src => {
              const decoded = decodeURIComponent(src);
              return decoded.includes("Malicious Slide 1") || decoded.includes(bomb) || /image-set/i.test(decoded);
            }),
          };
        }, bombPngB64);
        expect(imgEvidence.complete).toBe(true);
        expect(imgEvidence.naturalWidth).toBeGreaterThan(0);
        expect(imgEvidence.naturalHeight).toBeGreaterThan(0);
        expect(imgEvidence.alt).toContain("2");
        expect(imgEvidence.rootStyle).toBeNull();
        expect(imgEvidence.styleTagCount).toBe(0);
        expect(imgEvidence.foreignObjectCount).toBe(0);
        expect(imgEvidence.missingPlaceholderCount).toBe(1);
        expect(imgEvidence.containsImageSet).toBe(false);
        expect(imgEvidence.containsBomb).toBe(false);
        expect(imgEvidence.containsMaliciousSlide1).toBe(false);
        expect(imgEvidence.containsSlide2).toBe(true);
        expect(imgEvidence.anyObservedSlide1OrBomb).toBe(false);

        await writeFile(gateFile, "go");
      } finally {
        await page.evaluate(id => window.documents.editor.close(id), heldStage.sessionId).catch(() => {});
      }
    } finally {
      await electronApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("real Electron iframe media store quota rejection triggers single session-level static fallback without per-slide failure alerts", async () => {
    test.skip(Boolean(process.env.OFFICEDEX_PACKAGED_EXECUTABLE), "Fixture OfficeCLI override applies to development builds.");
    test.setTimeout(90_000);
    await chmod(fixtureBinary, 0o755);

    const directory = await mkdtemp(path.join(tmpdir(), "officedex-quota-fallback-e2e-"));
    const userData = path.join(directory, "data");
    const slide2GateFile = path.join(directory, "release-quota-slide2.flag");
    const gateFile = path.join(directory, "release-quota-done.flag");
    await mkdir(userData);

    const electronApp = await launchDesktop(userData, {
      OFFICEDEX_DEV_OFFICECLI_BINARY: fixtureBinary,
      OFFICEDEX_LIVE_STAGE_GATE_FILE: gateFile,
    });
    try {
      const page = await electronApp.firstWindow();
      await page.waitForURL("https://workspace.officedex.local/");
      await expect(page.locator("#dx-sidebar")).toBeVisible();
      const notice = page.getByRole("button", { name: "Got it", exact: true });
      if (await notice.isVisible()) await notice.click();

      const hostRequest = requestDesktopHost(page);
      await hostRequest("PUT", "/v1/models", {
        type: "openai",
        protocol: "chat",
        baseUrl: "https://offline-smoke.invalid/v1",
        model: "gpt-4o",
        apiKey: "offline-smoke-key",
      });
      await hostRequest("PUT", "/v1/models/selection", { id: "custom" });

      await submitOffice(
        page,
        "pptx",
        `Create a presentation triggering real live stage media quota exhaustion. [quota-burst] [slide2-gate:${slide2GateFile}] [gate:${gateFile}]`,
      );

      // Slide 1 (3 x 2.85 MB = 8.55 MB <= 16 MB) MUST draw natively inside the real Kit iframe!
      const liveDeck = page.locator('[data-testid="shell-live-deck"]');
      await expect(liveDeck).toBeVisible({ timeout: 30_000 });
      await expect(liveDeck).toHaveAttribute("data-drawn-slides", "1", { timeout: 30_000 });

      // Release Slide 2 (+8.55 MB -> 17.1 MB > 16 MB):
      // Main editor-port rejects `store` with LIVE_STAGE_QUOTA_EXCEEDED -> real mount.mjs restores err.code ->
      // real svg-slide-host preserves LIVE_STAGE_QUOTA_EXCEEDED -> real Shell falls back ONCE to static PresentationStage
      // with ZERO per-slide failure alerts!
      await writeFile(slide2GateFile, "go");
      const staticImg = page.locator("img.shell-streamed-slide");
      await expect(staticImg).toBeVisible({ timeout: 30_000 });
      await expect(liveDeck).toHaveCount(0);
      await expect(page.locator('[data-testid="shell-static-deck-warning"], [data-testid="shell-live-deck-warning"]')).toHaveCount(0);

      const staticReady = await staticImg.evaluate(async (el: HTMLImageElement) => {
        if (!el.complete) {
          await new Promise<void>(resolve => {
            el.addEventListener("load", () => resolve(), { once: true });
            el.addEventListener("error", () => resolve(), { once: true });
          });
        }
        return { complete: el.complete, naturalWidth: el.naturalWidth, alt: el.getAttribute("alt") };
      });
      expect(staticReady.complete).toBe(true);
      expect(staticReady.naturalWidth).toBeGreaterThan(0);

      await writeFile(gateFile, "go");
      await expect.poll(async () => {
        const entries = await readdir(userData);
        return entries.filter(name => name.startsWith("deck-live-stage-")).length;
      }, { timeout: 15_000 }).toBe(0);
    } finally {
      await electronApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
