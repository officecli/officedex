import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EMBEDDED_SVG_SLIDE_HOST_KEY,
  clearLivePresentationSlide,
  computeChunkAttentionBounds,
  drawLivePresentationSlide,
  installLiveStageAttentionAlignment,
  installPresentationSvgSlideHost,
  seedLivePresentationPlaceholders,
} from "../svg-slide-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const presentationRoot = process.env.OFFICEDEX_P208_PRESENTATION
  ? path.resolve(process.env.OFFICEDEX_P208_PRESENTATION)
  : path.resolve(here, "../../../build/presentation");
const bundledSvgSlide = path.join(presentationRoot, "dist-ssr/svg-slide.js");

function makeFakePowerPoint(initialSlides = 1, initialShapesOnFirst = 1, { shapeSelection = true } = {}) {
  const ops = [];
  const slides = [];
  const makeShape = (kind, name) => ({
    kind,
    name,
    deleted: false,
    fill: {
      setSolidColor: color => ops.push(["fill.solid", name, color]),
      clear: () => ops.push(["fill.clear", name]),
      setGradientFill: g => ops.push(["fill.gradient", name, g.type]),
      transparency: 0,
    },
    lineFormat: { color: "", weight: 0, visible: true },
    textFrame: {
      leftMargin: 0, rightMargin: 0, topMargin: 0, bottomMargin: 0, wordWrap: true,
      verticalAlignment: "Top", autoSizeSetting: "",
      textRange: {
        font: {},
        paragraphFormat: {},
        getSubstring: () => ({ font: {}, paragraphFormat: {} }),
      },
    },
    setEffects: e => ops.push(["effects", name, Object.keys(e)]),
    flipHorizontal: () => ops.push(["flipH", name]),
    flipVertical: () => ops.push(["flipV", name]),
    delete() {
      this.deleted = true;
      ops.push(["shape.delete", name]);
    },
  });
  const makeSlide = index => {
    const id = `slide-${index + 1}`;
    const items = index === 0
      ? Array.from({ length: initialShapesOnFirst }, (_, idx) => makeShape("placeholder", `placeholder-${idx}`))
      : [];
    const shapes = {
      items,
      load: () => {},
      addTextBox: (text, options) => {
        const shape = makeShape("text", options?.name ?? "text");
        shape.text = text;
        items.push(shape);
        ops.push(["addTextBox", id, text]);
        return shape;
      },
      addGeometricShape: (preset, options) => {
        const shape = makeShape("shape", options?.name ?? preset);
        items.push(shape);
        ops.push(["addGeometricShape", id, preset, options?.name ?? preset]);
        return shape;
      },
      addLine: (type, options) => {
        const shape = makeShape("line", options?.name ?? "line");
        items.push(shape);
        ops.push(["addLine", id, type]);
        return shape;
      },
      addCustomGeometry: options => {
        const shape = makeShape("path", options?.name ?? "path");
        items.push(shape);
        ops.push(["addCustomGeometry", id]);
        return shape;
      },
      addImage: (base64, options) => {
        const shape = makeShape("image", options?.name ?? "image");
        shape.data = base64;
        items.push(shape);
        ops.push(["addImage", id, base64.slice(0, 12)]);
        return shape;
      },
      addGroup: children => makeShape("group", `group-${children.length}`),
    };
    return {
      id,
      load: () => {},
      background: {
        fill: {
          clear: () => ops.push(["bg.clear", id]),
          setSolidFill: fill => ops.push(["bg.solid", id, fill.color]),
          setGradientFill: fill => ops.push(["bg.gradient", id, fill.type]),
        },
      },
      shapes,
    };
  };
  for (let i = 0; i < initialSlides; i++) slides.push(makeSlide(i));
  const selected = [];
  const api = {
    getJsApi: () => ({
      PowerPoint: {
        async run(callback) {
          ops.push(["run"]);
          const context = {
            presentation: {
              slides: {
                getCount: () => ({ value: slides.length }),
                add: () => {
                  slides.push(makeSlide(slides.length));
                  ops.push(["slide.add", slides.length]);
                },
                getItemAt: index => slides[index],
              },
              setSelectedSlides: ids => {
                selected.push(ids);
                ops.push(["selectSlides", ...ids]);
              },
              ...(shapeSelection && { setSelectedShapes: ids => ops.push(["selectShapes", ids]) }),
            },
            async sync() {
              ops.push(["sync"]);
            },
          };
          return callback(context);
        },
      },
    }),
  };
  return { api, ops, slides, selected };
}

test("installPresentationSvgSlideHost exposes and cleans up __presentationSvgSlide", async () => {
  const target = {};
  const compiler = {
    compileSvg: async svg => ({
      ir: { version: 1, width: 960, height: 540, nodes: [{ kind: "shape", id: "card" }, { kind: "text", id: "title" }] },
      diagnostics: [{ severity: "warning", rule: "demo", message: `compiled ${svg.length}` }],
    }),
    lintSvg: async () => ({ ok: true, diagnostics: [] }),
    applySlideIR: async (context, slide, ir, options) => {
      for (let i = 0; i < ir.nodes.length; i++) {
        slide.shapes.addGeometricShape("Rectangle", { name: ir.nodes[i].id });
        if (options?.chunkSize && ((i + 1) % options.chunkSize === 0 || i + 1 === ir.nodes.length)) {
          await context.sync();
          await options.onChunk?.({ done: i + 1, total: ir.nodes.length });
        }
      }
    },
  };
  const uninstall = installPresentationSvgSlideHost({ compiler, measure: undefined, target });
  const host = target[EMBEDDED_SVG_SLIDE_HOST_KEY];
  assert.equal(host.version, 1);
  assert.deepEqual(await host.lint("<svg/>"), { ok: true, diagnostics: [] });

  const { api, ops, selected } = makeFakePowerPoint(1, 2);
  const beats = [];
  const drawn = await drawLivePresentationSlide(
    api,
    { slide: 2, svg: "<svg viewBox='0 0 1280 720'/>" },
    { host, chunkSize: 1, beatMs: 12, sleep: async ms => { beats.push(ms); } },
  );
  assert.deepEqual(drawn, { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2, nativeShapes: 2, partial: false });
  assert.deepEqual(beats, [26, 8, 8, 78]);
  assert.deepEqual(selected, [["slide-2"]]);
  assert.deepEqual(ops.filter(([name]) => name === "selectShapes"), [["selectShapes", []]]);
  assert.ok(ops.some(([name, count]) => name === "slide.add" && count === 2));

  // Redrawing slide 1 clears its pre-existing placeholder shapes and resets background.
  await drawLivePresentationSlide(
    api,
    { slide: 1, svg: "<svg viewBox='0 0 1280 720'/>" },
    { host, chunkSize: 2, beatMs: 0 },
  );
  assert.equal(ops.filter(([name]) => name === "shape.delete").length, 2);
  assert.ok(ops.some(([name, id]) => name === "bg.clear" && id === "slide-1"));

  // R24 P3-2: 33 commented `<image />` examples must NOT trigger the 32-image real-element limit.
  const commentedImagesSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><!-- ${"<image href=\"a.png\"/>".repeat(33)} --><text x="20" y="40">Hello</text></svg>`;
  const commentedDrawn = await drawLivePresentationSlide(
    api,
    { slide: 1, svg: commentedImagesSvg },
    { host, chunkSize: 3, beatMs: 0, sleep: async () => {} },
  );
  assert.equal(commentedDrawn.slide, 1);

  uninstall();
  assert.equal(EMBEDDED_SVG_SLIDE_HOST_KEY in target, false);
});

test("seeds a batch without touching ready slides or moving the camera, then covers the placeholder", async () => {
  const { api, ops, slides, selected } = makeFakePowerPoint(8);
  const placeholders = new Map();
  const seed = {
    totalSlides: 8,
    badgeText: "Drawing",
    slides: Array.from({ length: 8 }, (_, i) => ({ slide: i + 1, title: `Topic ${i + 1}`, bullets: ["One"] })),
  };
  const options = { placeholders, isDrawn: slide => slide === 1 || slide === 8, selectedSlide: 8 };
  assert.deepEqual(await seedLivePresentationPlaceholders(api, seed, options),
    { totalSlides: 8, seeded: [2, 3, 4, 5, 6, 7] });
  assert.equal(ops.filter(([op]) => op === "run").length, 1);
  assert.equal(slides[0].shapes.items.length, 1);
  assert.equal(slides[7].shapes.items.length, 0);
  assert.deepEqual(selected, [["slide-8"]]);
  assert.deepEqual(ops.filter(([op]) => op === "selectShapes"), [["selectShapes", []]]);
  assert.ok(slides[2].shapes.items.some(shape => shape.text === "Topic 3"));
  assert.deepEqual((await seedLivePresentationPlaceholders(api, seed, options)).seeded, []);
  assert.equal(ops.filter(([op]) => op === "run").length, 1);

  const old = [...slides[2].shapes.items];
  const host = {
    compile: async () => ({ ir: { nodes: [{ kind: "shape" }] }, diagnostics: [] }),
    apply: async (_ctx, slide) => slide.shapes.addGeometricShape("Rectangle", { name: "finished" }),
  };
  await drawLivePresentationSlide(api, { slide: 3, svg: "<svg viewBox='0 0 1280 720'/>", cover: true, pace: "compressed" }, { host });
  assert.ok(old.every(shape => shape.deleted));
  assert.ok(slides[2].shapes.items.some(shape => shape.name === "finished"));

  const legacy = makeFakePowerPoint(1, 0, { shapeSelection: false });
  assert.equal((await drawLivePresentationSlide(legacy.api, {
    slide: 1, svg: "<svg viewBox='0 0 1280 720'/>", pace: "compressed",
  }, { host })).objects, 1);
});

test("drawLivePresentationSlide rejects non-allowlisted errors with non-null IR, rejects background-only missing image, draws partial placeholder, and stops on abort", async () => {
  const target = {};
  const compiler = {
    compileSvg: async svg => {
      if (svg.includes("non-null-error")) {
        return {
          ir: { version: 1, width: 960, height: 540, nodes: [{ kind: "shape", id: "ok" }] },
          diagnostics: [{ severity: "error", rule: "element.forbidden", message: "Forbidden <script>" }],
        };
      }
      if (svg.includes("bg-only-missing")) {
        return {
          ir: {
            version: 1, width: 960, height: 540,
            background: { type: "solid", color: "#0F172A", alpha: 1 },
            nodes: [{ kind: "image", id: "pic", data: "", left: 10, top: 10, width: 100, height: 100 }],
          },
          diagnostics: [{ severity: "error", rule: "image.missing-asset", message: "Missing asset hero.png" }],
        };
      }
      return {
        ir: {
          version: 1, width: 960, height: 540,
          nodes: [
            { kind: "shape", id: "a" },
            { kind: "shape", id: "b" },
            { kind: "image", id: "hero", data: "", left: 50, top: 60, width: 200, height: 120 },
          ],
        },
        diagnostics: [{ severity: "error", rule: "image.missing-asset", message: "Missing asset hero.png" }],
      };
    },
    applySlideIR: async (context, slide, ir, options) => {
      for (let i = 0; i < ir.nodes.length; i++) {
        if (ir.nodes[i].kind !== "image" || ir.nodes[i].data) {
          slide.shapes.addGeometricShape("Rectangle", { name: ir.nodes[i].id });
        }
        if (options?.chunkSize && ((i + 1) % options.chunkSize === 0 || i + 1 === ir.nodes.length)) {
          await context.sync();
          await options.onChunk?.({ done: i + 1, total: ir.nodes.length });
        }
      }
    },
  };
  const uninstall = installPresentationSvgSlideHost({ compiler, measure: undefined, target });
  const host = target[EMBEDDED_SVG_SLIDE_HOST_KEY];
  try {
    const { api, ops } = makeFakePowerPoint(1, 2);
    // Non-null IR accompanied by severity: "error" (non-allowlisted) must fail BEFORE clearing shapes.
    await assert.rejects(
      drawLivePresentationSlide(api, { slide: 1, svg: "<svg>non-null-error</svg>" }, { host }),
      /LIVE_STAGE_SLIDE_ERROR.*Forbidden <script>/,
    );
    assert.equal(ops.filter(([name]) => name === "shape.delete").length, 0);

    // Background-only slide with missing hero image (0 renderable shapes) must fail BEFORE clearing shapes.
    await assert.rejects(
      drawLivePresentationSlide(api, { slide: 1, svg: "<svg>bg-only-missing</svg>" }, { host }),
      /LIVE_STAGE_SLIDE_ERROR.*no renderable objects/,
    );
    assert.equal(ops.filter(([name]) => name === "shape.delete").length, 0);

    // Partial slide draws valid shapes + placeholder box for missing image and reports partial: true.
    const partial = await drawLivePresentationSlide(api, { slide: 1, svg: "<svg>mixed</svg>" }, { host, beatMs: 0 });
    assert.deepEqual(partial, { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2, nativeShapes: 5, partial: true, missingAssets: ["Missing asset hero.png"] });
    assert.ok(ops.some(([name, , , shapeName]) => name === "addGeometricShape" && shapeName === "hero-placeholder"));

    // Abort mid-chunk stops immediately with AbortError.
    const controller = new AbortController();
    let chunks = 0;
    await assert.rejects(
      drawLivePresentationSlide(
        api,
        { slide: 1, svg: "<svg>mixed</svg>" },
        {
          host,
          chunkSize: 1,
          beatMs: 50,
          signal: controller.signal,
          sleep: async (_ms, sig) => {
            chunks += 1;
            controller.abort();
            if (sig?.aborted) throw new DOMException("aborted", "AbortError");
          },
        },
      ),
      { name: "AbortError" },
    );
    assert.equal(chunks, 1);
  } finally {
    uninstall();
  }
});

test("drawLivePresentationSlide throws LIVE_STAGE_UNSUPPORTED without __presentationSvgSlide", async () => {
  const { api } = makeFakePowerPoint();
  await assert.rejects(
    drawLivePresentationSlide(api, { slide: 1, svg: "<svg/>" }, { host: undefined }),
    /LIVE_STAGE_UNSUPPORTED/,
  );
});

test("bundled dist-ssr/svg-slide.js handles real slide drawing, non-null IR errors, bg-only missing image, and background reset", {
  skip: !existsSync(bundledSvgSlide) && process.env.OFFICEDEX_REQUIRE_REAL_SVG_SLIDE !== "1",
}, async () => {
  assert.equal(existsSync(bundledSvgSlide), true, `Missing ${bundledSvgSlide}`);
  const compiler = await import(pathToFileURL(bundledSvgSlide).href);
  const target = {};
  const uninstall = installPresentationSvgSlideHost({ compiler, measure: undefined, target });
  try {
    const { api, ops } = makeFakePowerPoint(1, 1);
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
      <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
      <rect x="80" y="96" width="520" height="220" rx="16" fill="#1E293B"/>
      <text x="112" y="176" font-family="Arial" font-size="40" font-weight="700" fill="#F8FAFC">Live Stage</text>
      <image x="660" y="96" width="520" height="320" href="hero.png"/>
    </svg>`;
    const beats = [];
    const result = await drawLivePresentationSlide(
      api,
      { slide: 1, svg, assets: { "hero.png": { data: pngBase64, mimeType: "image/png" } } },
      { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], chunkSize: 2, beatMs: 10, sleep: async ms => { beats.push(ms); } },
    );
    assert.ok(result.objects >= 3, `expected >= 3 objects, got ${result.objects}`);
    assert.equal(result.partial, false);
    assert.ok(beats.length >= 2, `expected chunked beats, got ${beats.length}`);
    assert.ok(ops.some(([name]) => name === "bg.solid"));
    assert.ok(ops.some(([name, , text]) => name === "addTextBox" && text === "Live Stage"));
    assert.ok(ops.some(([name]) => name === "addImage"));

    // 1. Real compiler non-null IR + severity: "error" (forbidden <foreignObject>) must fail BEFORE clearing slide 1
    //    and MUST NOT trigger staticPreviewFallback (active/HTML tags stay strictly rejected).
    const deletesBeforeError = ops.filter(([name]) => name === "shape.delete").length;
    const errorSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
      <rect x="80" y="96" width="520" height="220" fill="#1E293B"/>
      <foreignObject x="10" y="10" width="100" height="100"/>
    </svg>`;
    await assert.rejects(
      drawLivePresentationSlide(api, { slide: 1, svg: errorSvg }, { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 }),
      err => {
        assert.match(String(err?.message ?? ""), /LIVE_STAGE_SLIDE_ERROR/);
        assert.equal(err?.staticPreviewFallback, undefined);
        return true;
      },
    );
    assert.equal(ops.filter(([name]) => name === "shape.delete").length, deletesBeforeError);

    // 1b. R74 P2-6: Valid SVG hitting native compiler capability gaps (local `<use href="#r">`,
    //     `clip-path` on `<rect>`, `mix-blend-mode`, `mask`, gradient stroke) MUST set
    //     `staticPreviewFallback: true` + `untouched: true` so the slide renders statically!
    const capabilityGapSvgs = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><rect id="r" width="120" height="80" fill="#2563EB"/></defs><use href="#r" x="40" y="40"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><clipPath id="c"><circle cx="60" cy="60" r="40"/></clipPath></defs><rect width="120" height="120" fill="#2563EB" clip-path="url(#c)"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="120" height="120" fill="#2563EB" style="mix-blend-mode:multiply"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><mask id="m"><rect width="120" height="120" fill="#fff"/></mask></defs><rect width="120" height="120" fill="#2563EB" mask="url(#m)"/></svg>`,
    ];
    for (const gapSvg of capabilityGapSvgs) {
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: gapSvg }, { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 }),
        err => {
          assert.match(String(err?.message ?? ""), /LIVE_STAGE_SLIDE_ERROR/);
          assert.equal(err?.untouched, true);
          assert.equal(err?.staticPreviewFallback, true);
          return true;
        },
      );
    }
    assert.equal(ops.filter(([name]) => name === "shape.delete").length, deletesBeforeError);

    // 2. Real compiler background + missing hero image ONLY must fail BEFORE clearing slide 1.
    const bgOnlyMissing = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
      <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
      <image x="100" y="100" width="500" height="300" href="absent.png"/>
    </svg>`;
    await assert.rejects(
      drawLivePresentationSlide(api, { slide: 1, svg: bgOnlyMissing }, { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 }),
      /LIVE_STAGE_SLIDE_ERROR/,
    );
    assert.equal(ops.filter(([name]) => name === "shape.delete").length, deletesBeforeError);

    // 3. Redrawing slide 1 with NO background explicitly clears the previous #0F172A background.
    const noBgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
      <text x="112" y="176" font-family="Arial" font-size="40" font-weight="700" fill="#0F172A">Clean Redraw</text>
    </svg>`;
    await drawLivePresentationSlide(api, { slide: 1, svg: noBgSvg }, { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 });
    assert.ok(ops.some(([name, id]) => name === "bg.clear" && id === "slide-1"));

    // 4. Shared post-compile validation: direct global __presentationSvgSlide.draw MUST ALSO reject
    //    blocking error diagnostics (even with non-null IR), inline data:image pixel bombs, and 0-renderable slides BEFORE mutating.
    let applyCalls = 0;
    const guardedCompiler = {
      ...compiler,
      applySlideIR: (...args) => {
        applyCalls += 1;
        return compiler.applySlideIR(...args);
      },
    };
    const directTarget = {};
    const uninstallDirect = installPresentationSvgSlideHost({ compiler: guardedCompiler, measure: undefined, target: directTarget });
    try {
      const dummySlide = { shapes: { addGeometricShape: () => ({}), addTextBox: () => ({}) }, background: { fill: {} } };
      const dummyContext = { sync: async () => {} };
      await assert.rejects(
        directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, dummySlide, errorSvg),
        /LIVE_STAGE_SLIDE_ERROR/,
      );
      await assert.rejects(
        directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, dummySlide, bgOnlyMissing),
        /LIVE_STAGE_SLIDE_ERROR/,
      );
      // Inline 5000x5000 PNG data:image pixel bomb (CRC-valid PNG container) must be rejected by BOTH direct draw() and drawLivePresentationSlide().
      const makePngChunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        let c = 0xffffffff;
        for (const byte of body) {
          c ^= byte;
          for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
        return Buffer.concat([len, body, crc]);
      };
      const bombIhdr = Buffer.alloc(13);
      bombIhdr.writeUInt32BE(5000, 0);
      bombIhdr.writeUInt32BE(5000, 4);
      bombIhdr[8] = 8;
      bombIhdr[9] = 2;
      const ihdrBomb = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makePngChunk("IHDR", bombIhdr),
        makePngChunk("IDAT", Buffer.from([0x00])),
        makePngChunk("IEND", Buffer.alloc(0)),
      ]);
      const inlineBombSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <image x="40" y="40" width="400" height="300" href="data:image/png;base64,${ihdrBomb.toString("base64")}"/>
      </svg>`;
      await assert.rejects(
        directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, dummySlide, inlineBombSvg),
        /LIVE_STAGE_SLIDE_ERROR/,
      );
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: inlineBombSvg }, { host: directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 }),
        /LIVE_STAGE_SLIDE_ERROR/,
      );
      assert.equal(applyCalls, 0, "applySlideIR must never be called when validation fails");

      // An untagged runtime error thrown inside compile() OR applySlideIR() must be tagged LIVE_STAGE_SLIDE_ERROR,
      // while plain Error("aborted") with name === "AbortError" stays AbortError in BOTH draw() and drawLivePresentationSlide().
      const compileThrowingHost = {
        ...directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY],
        compile: async () => { throw new Error("unexpected compiler parse error"); },
      };
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: noBgSvg }, { host: compileThrowingHost, beatMs: 0 }),
        err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /unexpected compiler parse error/.test(err.message),
      );
      const plainAbortHost = {
        ...directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY],
        compile: async () => {
          const err = new Error("plain abort");
          err.name = "AbortError";
          throw err;
        },
      };
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: noBgSvg }, { host: plainAbortHost, beatMs: 0 }),
        err => err?.name === "AbortError" && err?.code !== "LIVE_STAGE_SLIDE_ERROR",
      );
      const failingHost = {
        ...directTarget[EMBEDDED_SVG_SLIDE_HOST_KEY],
        apply: async () => { throw new Error("离线图片无法解码"); },
      };
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: noBgSvg }, { host: failingHost, beatMs: 0 }),
        err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /离线图片无法解码/.test(err.message),
      );
      // Direct global __presentationSvgSlide.draw() also classifies untagged apply errors as LIVE_STAGE_SLIDE_ERROR
      // and preserves plain AbortError.
      const applyThrowTarget = {};
      const uninstallApplyThrow = installPresentationSvgSlideHost({
        compiler: { ...compiler, applySlideIR: async () => { throw new Error("direct apply boom"); } },
        measure: undefined,
        target: applyThrowTarget,
      });
      try {
        await assert.rejects(
          applyThrowTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, dummySlide, noBgSvg),
          err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /direct apply boom/.test(err.message),
        );
      } finally {
        uninstallApplyThrow();
      }
      // Public __presentationSvgSlide.draw() MUST abort without writing when `signal` aborts
      // during async decode preflight OR between chunks in applySlideIR!
      const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const imgAndRectsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="20" y="20" width="100" height="60" fill="#1E293B"/>
        <rect x="160" y="20" width="100" height="60" fill="#334155"/>
        <image x="300" y="20" width="100" height="60" href="hero.png"/>
      </svg>`;
      let preflightApplyCalls = 0;
      const preflightAbortTarget = {};
      const uninstallPreflightAbort = installPresentationSvgSlideHost({
        compiler: {
          ...compiler,
          applySlideIR: (...args) => {
            preflightApplyCalls += 1;
            return compiler.applySlideIR(...args);
          },
        },
        measure: undefined,
        target: preflightAbortTarget,
      });
      try {
        // (a) Abort during async decodeImage preflight -> decode settles -> draw() MUST NOT call applySlideIR!
        const decodeAbort = new AbortController();
        await assert.rejects(
          preflightAbortTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, dummySlide, imgAndRectsSvg, {
            assets: { "hero.png": { data: png1x1, mimeType: "image/png" } },
            signal: decodeAbort.signal,
            decodeImage: async () => {
              decodeAbort.abort();
              return { close() {} };
            },
          }),
          { name: "AbortError" },
        );
        assert.equal(preflightApplyCalls, 0, "draw() must never applySlideIR after signal aborts during preflight");

        // (b) Abort between chunks -> draw() MUST stop and throw AbortError before writing remaining chunks!
        const chunkAbort = new AbortController();
        let writtenShapes = 0;
        const countingSlide = {
          shapes: {
            addGeometricShape: () => { writtenShapes += 1; return { lineFormat: {} }; },
            addTextBox: () => { writtenShapes += 1; return {}; },
            addImage: () => { writtenShapes += 1; return {}; },
          },
          background: { fill: {} },
        };
        await assert.rejects(
          preflightAbortTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(dummyContext, countingSlide, imgAndRectsSvg, {
            assets: { "hero.png": { data: png1x1, mimeType: "image/png" } },
            signal: chunkAbort.signal,
            chunkSize: 1,
            onChunk: () => { chunkAbort.abort(); },
          }),
          { name: "AbortError" },
        );
        assert.equal(writtenShapes, 1, "draw() must stop between chunks once signal aborts");
      } finally {
        uninstallPreflightAbort();
      }
      // Bounded decode preflight failure must reject BEFORE deleting any prior shapes on the slide!
      const deletesBeforeDecodeFail = ops.filter(([name]) => name === "shape.delete").length;
      await assert.rejects(
        drawLivePresentationSlide(
          api,
          { slide: 1, svg, assets: { "hero.png": { data: pngBase64, mimeType: "image/png" } } },
          {
            host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
            beatMs: 0,
            decodeImage: async () => { throw new Error("corrupt entropy stream"); },
          },
        ),
        err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /corrupt entropy stream/.test(err.message),
      );
      assert.equal(ops.filter(([name]) => name === "shape.delete").length, deletesBeforeDecodeFail);

      // Late-settling ImageBitmap after abort OR timeout MUST be explicitly closed via bitmap.close().
      const origCreateImageBitmap = globalThis.createImageBitmap;
      try {
        for (const mode of ["abort", "timeout"]) {
          const decodeGate = Promise.withResolvers();
          let bitmapCloseCalls = 0;
          globalThis.createImageBitmap = () => decodeGate.promise;
          const abortCtrl = new AbortController();
          const pendingDraw = drawLivePresentationSlide(
            api,
            { slide: 1, svg, assets: { "hero.png": { data: pngBase64, mimeType: "image/png" } } },
            {
              host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
              beatMs: 0,
              signal: abortCtrl.signal,
              decodeTimeoutMs: mode === "timeout" ? 15 : 2_000,
            },
          );
          if (mode === "abort") {
            await new Promise(resolve => setTimeout(resolve, 10));
            abortCtrl.abort();
            await assert.rejects(pendingDraw, { name: "AbortError" });
          } else {
            await assert.rejects(pendingDraw, err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /timed out/.test(err.message));
          }
          assert.equal(ops.filter(([name]) => name === "shape.delete").length, deletesBeforeDecodeFail);
          decodeGate.resolve({ width: 1, height: 1, close() { bitmapCloseCalls += 1; } });
          await new Promise(resolve => setTimeout(resolve, 10));
          assert.equal(bitmapCloseCalls, 1, `late ImageBitmap must be closed on ${mode}`);
        }
      } finally {
        if (origCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
        else globalThis.createImageBitmap = origCreateImageBitmap;
      }

      // clearLivePresentationSlide removes shapes and resets background cleanly,
      // and rejects with AbortError (never { cleared: true }) if aborted after the first context.sync().
      const abortClearCtrl = new AbortController();
      let clearSyncs = 0;
      const abortingApi = {
        getJsApi: () => ({
          PowerPoint: {
            run: async fn => fn({
              presentation: {
                slides: {
                  getCount: () => ({ value: 1 }),
                  getItemAt: () => { throw new Error("should not access slide after abort"); },
                },
              },
              sync: async () => {
                clearSyncs += 1;
                if (clearSyncs === 1) abortClearCtrl.abort();
              },
            }),
          },
        }),
      };
      await assert.rejects(
        clearLivePresentationSlide(abortingApi, { slide: 1 }, { signal: abortClearCtrl.signal }),
        { name: "AbortError" },
      );
      const cleared = await clearLivePresentationSlide(api, { slide: 1 });
      assert.deepEqual(cleared, { slide: 1, objects: 0, cleared: true });
      assert.ok(ops.filter(([name]) => name === "shape.delete").length > deletesBeforeDecodeFail);

      // R45 P2-2, R46 P2-1, R49 P2-4 & R50 P3-1: Valid SVG-namespaced prefixed elements (`<s:svg>`, `<s:rect>`),
      // prolog comments/PIs containing `<svg>`, stripped inert `<image>` with corrupt manifest asset, and
      // 1,500 stripped foreign metadata elements MUST all compile & draw cleanly through real `dist-ssr/svg-slide.js`!
      for (const [prefixedSvg, slideAssets] of [
        ['<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns="" viewBox="0 0 1280 720"><s:rect x="20" y="20" width="200" height="120" fill="#2563EB"/><rect x="260" y="20" width="200" height="120" fill="#DC2626"/><meta/></s:svg>', undefined],
        ['<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><s:rect x="20" y="20" width="200" height="120" fill="#10B981"/><g xmlns="http://www.w3.org/1999/xhtml"><rect x="260" y="20" width="200" height="120" fill="#DC2626"/></g></svg>', undefined],
        ['<!-- slide template uses <svg> -->\n<?pi <svg>?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="20" y="20" width="200" height="120" fill="#2563EB"/></svg>\n<!-- end </svg> -->', undefined],
        ['<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata" viewBox="0 0 1280 720"><rect x="20" y="20" width="200" height="120" fill="#2563EB"/><image xlink:href="ghost.png" x="260" y="20" width="200" height="120"/></svg>', { "ghost.png": { mimeType: "image/png", data: "AAAA" } }],
        [`<svg xmlns="http://www.w3.org/2000/svg" xmlns:m="urn:metadata" viewBox="0 0 1280 720">${"<m:meta/>".repeat(1500)}<rect x="20" y="20" width="200" height="120" fill="#2563EB"/></svg>`, undefined],
      ]) {
        const addedShapes = [];
        const isolatedSlide = {
          id: "slide-mixed-ns",
          load() {},
          background: { fill: { clear() {}, setSolidFill() {} } },
          shapes: {
            items: addedShapes,
            load() {},
            addGeometricShape() {
              const shape = { fill: { setSolidFill() {} }, lineFormat: { setWeight() {} }, delete() {} };
              addedShapes.push(shape);
              return shape;
            },
          },
        };
        const isolatedApi = {
          getJsApi: () => ({
            PowerPoint: {
              run: async fn => fn({
                presentation: {
                  slides: { getCount: () => ({ value: 1 }), getItemAt: () => isolatedSlide },
                  setSelectedSlides() {},
                },
                sync: async () => {},
              }),
            },
          }),
        };
        const res = await drawLivePresentationSlide(
          isolatedApi,
          { slide: 1, svg: prefixedSvg, ...(slideAssets ? { assets: slideAssets } : {}) },
          { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 },
        );
        assert.equal(res.slide, 1);
        assert.equal(res.objects, 1);
        assert.equal(res.nativeShapes, 1);
        assert.equal(res.partial, false);
      }

      // R50 P2-1, R50 P2-2 & R51 P2-1: Literal newline/tab in `href` MUST resolve the space-keyed asset
      // identically across BOTH `drawLivePresentationSlide()` AND direct `__presentationSvgSlide.compile()`,
      // and `href="toString"` MUST NEVER match `Object.prototype.toString` (must report `partial: true`
      // + `missingAssets` whether or not other assets are passed)!
      const directCompiledWs = await target[EMBEDDED_SVG_SLIDE_HOST_KEY].compile(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><image x="20" y="20" width="120" height="120" href="my\nhero.png"/></svg>',
        { assets: { "my hero.png": { mimeType: "image/png", data: pngBase64 } } },
      );
      assert.deepEqual(
        (directCompiledWs.diagnostics ?? []).filter(d => d.rule === "image.missing-asset"),
        [],
        "direct __presentationSvgSlide.compile() must normalize literal newline in href before compiling",
      );
      assert.deepEqual(directCompiledWs.ir?.nodes?.map(n => n.kind), ["image"]);

      let wsNodeKinds = [];
      const wsRes = await drawLivePresentationSlide(
        api,
        {
          slide: 1,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><image x="20" y="20" width="120" height="120" href="my\nhero.png"/></svg>',
          assets: { "my hero.png": { mimeType: "image/png", data: pngBase64 } },
        },
        {
          beatMs: 0,
          host: {
            compile: (src, opts) => target[EMBEDDED_SVG_SLIDE_HOST_KEY].compile(src, opts),
            apply: async (_ctx, _slide, ir) => { wsNodeKinds = ir.nodes.map(n => n.kind); },
          },
        },
      );
      assert.equal(wsRes.partial, false);
      assert.deepEqual(wsNodeKinds, ["image"]);

      for (const protoAssets of [undefined, { "hero.png": { mimeType: "image/png", data: pngBase64 } }]) {
        const protoRes = await drawLivePresentationSlide(
          api,
          {
            slide: 1,
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="20" y="20" width="100" height="100" fill="#2563EB"/><image x="140" y="20" width="120" height="120" href="toString"/></svg>',
            ...(protoAssets ? { assets: protoAssets } : {}),
          },
          { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 },
        );
        assert.equal(protoRes.partial, true);
        assert.ok(Array.isArray(protoRes.missingAssets) && protoRes.missingAssets.length === 1);
      }

      // R52 P2-1, R59 P2 & R63 P2-2: Compiler capability gaps (`filter.unsupported` for `<feImage>`,
      // validated `<style>`, or both combined) MUST reject with `staticPreviewFallback: true` AND
      // `untouched: true`, while forbidden active/HTML tags (`<script>`, `<foreignObject>`, or
      // `<style>` combined with `<script>`/`<foreignObject>`) MUST NEVER set `staticPreviewFallback`.
      for (const capabilityGapSvg of [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><filter id="f"><feImage href="hero.png"/></filter></defs><rect x="20" y="20" width="100" height="100" filter="url(#f)"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>image.b { opacity: 0.7; }</style><image class="b" href="hero.png" x="20" y="20" width="100" height="100"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>image.b { opacity: 0.7; }</style><defs><filter id="f"><feImage href="hero.png"/></filter></defs><rect x="20" y="20" width="100" height="100" filter="url(#f)"/><image class="b" href="hero.png" x="20" y="20" width="100" height="100"/></svg>',
      ]) {
        await assert.rejects(
          () => drawLivePresentationSlide(
            api,
            {
              slide: 2,
              svg: capabilityGapSvg,
              assets: { "hero.png": { mimeType: "image/png", data: pngBase64 } },
            },
            { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 },
          ),
          err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && err?.staticPreviewFallback === true && err?.untouched === true,
        );
      }
      for (const forbiddenSvg of [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><script>alert(1)</script><rect x="20" y="20" width="100" height="100"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><foreignObject width="100" height="100"/><rect x="20" y="20" width="100" height="100"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>.a { fill: red; }</style><foreignObject width="100" height="100"/><rect class="a" x="20" y="20" width="100" height="100"/></svg>',
      ]) {
        await assert.rejects(
          () => drawLivePresentationSlide(
            api,
            {
              slide: 2,
              svg: forbiddenSvg,
            },
            { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 },
          ),
          err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && err?.staticPreviewFallback === undefined && err?.untouched === true,
        );
      }

      // R47 P2-2: XLink alias (`a:href` bound to XLink NS) draws as a real native image (partial: false),
      // while shadowed `xlink:href` (bound to `urn:metadata`) is NOT treated as an image reference!
      const aliasAssets = { "hero.png": { mimeType: "image/png", data: pngBase64 } };
      let aliasLastNodeKind = "";
      const aliasRes = await drawLivePresentationSlide(
        api,
        {
          slide: 1,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="10" y="10" width="30" height="30" fill="#111"/><image xmlns:a="http://www.w3.org/1999/xlink" a:href="hero.png" x="100" y="100" width="100" height="100"/></svg>',
          assets: aliasAssets,
        },
        {
          beatMs: 0,
          host: {
            compile: (src, opts) => compiler.compileSvg(src, opts),
            apply: async (_ctx, _slide, ir) => { aliasLastNodeKind = ir.nodes.at(-1)?.kind ?? ""; },
          },
        },
      );
      assert.equal(aliasRes.partial, false);
      assert.equal(aliasLastNodeKind, "image");

      let shadowNodeKinds = [];
      const shadowRes = await drawLivePresentationSlide(
        api,
        {
          slide: 1,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="10" y="10" width="30" height="30" fill="#111"/><image xmlns:xlink="urn:metadata" xlink:href="hero.png" x="100" y="100" width="100" height="100"/></svg>',
          assets: aliasAssets,
        },
        {
          beatMs: 0,
          host: {
            compile: (src, opts) => compiler.compileSvg(src, opts),
            apply: async (_ctx, _slide, ir) => { shadowNodeKinds = ir.nodes.map(n => n.kind); },
          },
        },
      );
      // R48 P2-1: Shadowed `xlink:href` produces NO image, NO gray placeholder shape, NO missing-asset warning, and partial: false!
      assert.deepEqual(shadowNodeKinds, ["shape"]);
      assert.equal(shadowRes.objects, 1);
      assert.equal(shadowRes.partial, false);
      assert.equal(shadowRes.missingAssets, undefined);
    } finally {
      uninstallDirect();
    }
  } finally {
    uninstall();
  }
});

test("real MOP/WASM + Office.js + dist-ssr/svg-slide.js draws slides with images, preserves prior slide on error, and resets background", {
  skip: !existsSync(bundledSvgSlide) && process.env.OFFICEDEX_REQUIRE_REAL_SVG_SLIDE !== "1",
}, async () => {
  const { createSvgSlideHost } = await import(
    pathToFileURL(path.join(presentationRoot, "tools/lib/svg-slide-host.mjs")).href
  );
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const workDir = await mkdtemp(path.join(tmpdir(), "officedex-real-mop-live-stage-"));
  const outDir = path.join(workDir, "out");
  const prevRuntime = process.env.SVG_SLIDE_RUNTIME;
  process.env.SVG_SLIDE_RUNTIME = "bundle";
  const svgHost = await createSvgSlideHost(presentationRoot, {});
  const target = {};
  const uninstall = installPresentationSvgSlideHost({ compiler: svgHost.compiler, measure: undefined, target });
  try {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const doc = await svgHost.execute(async PowerPoint => {
      const api = { getJsApi: () => ({ PowerPoint }) };
      const slide1 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
        <text x="112" y="176" font-family="Arial" font-size="40" font-weight="700" fill="#F8FAFC">Slide One</text>
        <image x="660" y="96" width="400" height="300" href="hero.png"/>
      </svg>`;
      const drawn1 = await drawLivePresentationSlide(
        api,
        { slide: 1, svg: slide1, assets: { "hero.png": { data: pngBase64, mimeType: "image/png" } } },
        { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], chunkSize: 1, beatMs: 0 },
      );
      assert.equal(drawn1.slide, 1);
      assert.equal(drawn1.partial, false);
      assert.ok(drawn1.objects >= 2);

      // Jumping to slide 3 adds intermediate slides and draws slide 3 cleanly.
      const slide3 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="80" y="96" width="520" height="220" rx="16" fill="#1E293B"/>
        <text x="112" y="176" font-family="Arial" font-size="36" fill="#FFFFFF">Slide Three</text>
      </svg>`;
      const drawn3 = await drawLivePresentationSlide(
        api,
        { slide: 3, svg: slide3 },
        { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], chunkSize: 2, beatMs: 0 },
      );
      assert.equal(drawn3.slide, 3);
      assert.ok(drawn3.objects >= 2);

      // Redrawing slide 1 with an error SVG must fail without wiping slide 1.
      const badSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <foreignObject x="0" y="0" width="100" height="100"/>
      </svg>`;
      await assert.rejects(
        drawLivePresentationSlide(api, { slide: 1, svg: badSvg }, { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 }),
        /LIVE_STAGE_SLIDE_ERROR/,
      );

      // Redrawing slide 1 with no background clears old shapes and resets background.
      const cleanRedraw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <text x="112" y="176" font-family="Arial" font-size="36" fill="#0F172A">Replaced</text>
      </svg>`;
      const drawn1Replaced = await drawLivePresentationSlide(
        api,
        { slide: 1, svg: cleanRedraw },
        { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], beatMs: 0 },
      );
      assert.equal(drawn1Replaced.objects, 1);

      // Missing-image placeholders MUST be inserted IN-PLACE in source z-order (and inside `<g>` groups),
      // so a missing hero/background image NEVER covers foreground titles or text — in BOTH
      // drawLivePresentationSlide() AND direct globalThis.__presentationSvgSlide.draw()!
      const layeredMissingSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <image id="cover" x="0" y="0" width="1280" height="720" href="missing-cover.png"/>
        <text id="title" x="112" y="176" font-family="Arial" font-size="40" fill="#111111">Foreground Title</text>
      </svg>`;
      const drawn2 = await drawLivePresentationSlide(
        api,
        { slide: 2, svg: layeredMissingSvg },
        { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], chunkSize: 1, beatMs: 0 },
      );
      assert.equal(drawn2.partial, true);
      assert.equal(drawn2.objects, 1);
      await PowerPoint.run(async ctx => {
        const s2 = ctx.presentation.slides.getItemAt(1);
        s2.shapes.load("items/id,name,type");
        await ctx.sync();
        assert.deepEqual(
          s2.shapes.items.map(s => [s.name, s.type]),
          [["cover-placeholder", "GeometricShape"], ["title", "TextBox"]],
          "drawLivePresentationSlide must place missing-image placeholder behind foreground title",
        );
      });

      // Verify direct globalThis.__presentationSvgSlide.draw() preserves the exact same z-order too!
      await PowerPoint.run(async ctx => {
        const s3 = ctx.presentation.slides.getItemAt(2);
        s3.shapes.load("items");
        await ctx.sync();
        for (const existing of s3.shapes.items) existing.delete();
        await ctx.sync();
        await target[EMBEDDED_SVG_SLIDE_HOST_KEY].draw(ctx, s3, layeredMissingSvg);
        await ctx.sync();
        s3.shapes.load("items/id,name,type");
        await ctx.sync();
        assert.deepEqual(
          s3.shapes.items.map(s => [s.name, s.type]),
          [["cover-placeholder", "GeometricShape"], ["title", "TextBox"]],
          "__presentationSvgSlide.draw() must place missing-image placeholder behind foreground title",
        );
      });
    }, outDir);
    assert.equal(doc.slideIds.length, 3);
  } finally {
    uninstall();
    await svgHost.close();
    if (prevRuntime === undefined) delete process.env.SVG_SLIDE_RUNTIME;
    else process.env.SVG_SLIDE_RUNTIME = prevRuntime;
    await rm(workDir, { recursive: true, force: true });
  }
});

test("drawLivePresentationSlide reports selectedSlide only after setSelectedSlides syncs (never on pre-check failure)", async () => {
  const { api } = makeFakePowerPoint(1, 0);
  const selectedEvents = [];
  const compiler = {
    compileSvg: async svg => ({
      ir: {
        version: 1,
        width: 960,
        height: 540,
        nodes: svg.includes("too-many-nodes")
          ? Array.from({ length: 251 }, (_, i) => ({ kind: "shape", id: `r-${i}` }))
          : [{ kind: "text", id: "t1" }],
      },
      diagnostics: [],
    }),
    applySlideIR: async (context, slide, ir) => {
      for (const node of ir.nodes) {
        slide.shapes.addGeometricShape("Rectangle", { name: node.id });
      }
      await context.sync();
    },
  };
  const target = {};
  const uninstall = installPresentationSvgSlideHost({ compiler, target });
  try {
    // 1. Pre-check failure (>250 compiled IR objects) MUST reject BEFORE touching Kit or calling onSlideSelected.
    await assert.rejects(
      () => drawLivePresentationSlide(
        api,
        { slide: 2, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>too-many-nodes</text></svg>' },
        {
          host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
          beatMs: 0,
          onSlideSelected: slideNum => selectedEvents.push(slideNum),
        },
      ),
      err => {
        assert.equal(err.code, "LIVE_STAGE_SLIDE_ERROR");
        assert.equal(err.selectedSlide, undefined, "pre-check failure must NOT mark target slide as selected");
        assert.equal(err.selectedSlideBlank, undefined);
        assert.equal(err.slideCleared, undefined);
        return true;
      },
    );
    assert.deepEqual(selectedEvents, []);

    // 2. Post-selection failure (host.apply throws AFTER setSelectedSlides synced) MUST report selectedSlide & selectedSlideBlank.
    const failingHost = {
      compile: target[EMBEDDED_SVG_SLIDE_HOST_KEY].compile,
      apply: async () => {
        throw new Error("corrupt shape during apply");
      },
    };
    await assert.rejects(
      () => drawLivePresentationSlide(
        api,
        { slide: 3, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="10" y="20">S3</text></svg>' },
        {
          host: failingHost,
          beatMs: 0,
          onSlideSelected: slideNum => selectedEvents.push(slideNum),
        },
      ),
      err => {
        assert.equal(err.code, "LIVE_STAGE_SLIDE_ERROR");
        assert.equal(err.selectedSlide, 3);
        assert.equal(err.selectedSlideBlank, true);
        assert.equal(err.slideCleared, true);
        return true;
      },
    );
    assert.deepEqual(selectedEvents, [3]);

    // 3. Clean draw returns selectedSlide === slide and selectedSlideBlank === false.
    const ok = await drawLivePresentationSlide(
      api,
      { slide: 4, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="10" y="20">S4</text></svg>' },
      {
        host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
        beatMs: 0,
        onSlideSelected: slideNum => selectedEvents.push(slideNum),
      },
    );
    assert.equal(ok.slide, 4);
    assert.equal(ok.selectedSlide, 4);
    assert.equal(ok.selectedSlideBlank, false);
    assert.deepEqual(selectedEvents, [3, 4]);

    // 4. R31 P2-1: Clearing the currently selected slide with a valid fallbackSlide switches Kit
    // selection to fallbackSlide and reports { selectedSlide: fallbackSlide, selectedSlideBlank: false }.
    const clearedEvents = [];
    const clearedSwitch = await clearLivePresentationSlide(
      api,
      { slide: 4, fallbackSlide: 1 },
      { isCurrentlySelected: true, onSlideCleared: n => clearedEvents.push(n) },
    );
    assert.deepEqual(clearedEvents, [4]);
    assert.deepEqual(clearedSwitch, {
      slide: 4,
      objects: 0,
      cleared: true,
      selectedSlide: 1,
      selectedSlideBlank: false,
    });

    // Clearing without a fallbackSlide invokes onSlideCleared and omits selectedSlide switch.
    const clearedNoFallback = await clearLivePresentationSlide(
      api,
      { slide: 1 },
      { isCurrentlySelected: true, onSlideCleared: n => clearedEvents.push(n) },
    );
    assert.deepEqual(clearedEvents, [4, 1]);
    assert.deepEqual(clearedNoFallback, { slide: 1, objects: 0, cleared: true });

    // 5. R35 P2: onFirstChunkCommitted fires ONCE right after chunk 1 syncs while chunk 2 is paused!
    const chunk2Gate = Promise.withResolvers();
    const firstChunkEvents = [];
    const multiChunkHost = {
      compile: async () => ({
        ir: { version: 1, width: 960, height: 540, nodes: [{ kind: "shape", id: "a" }, { kind: "shape", id: "b" }] },
        diagnostics: [],
      }),
      apply: async (context, slide, ir, options) => {
        slide.shapes.addGeometricShape("Rectangle", { name: ir.nodes[0].id });
        await context.sync();
        await options?.onChunk?.({ done: 1, total: 2 });
        await chunk2Gate.promise;
        slide.shapes.addGeometricShape("Rectangle", { name: ir.nodes[1].id });
        await context.sync();
        await options?.onChunk?.({ done: 2, total: 2 });
      },
    };
    const drawInProgress = drawLivePresentationSlide(
      api,
      { slide: 2, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><rect width="10" height="10"/></svg>' },
      {
        host: multiChunkHost,
        chunkSize: 1,
        beatMs: 0,
        onFirstChunkCommitted: slideNum => firstChunkEvents.push(slideNum),
      },
    );
    // Wait until chunk 1 commits and fires onFirstChunkCommitted while chunk 2 is still paused!
    for (let i = 0; i < 20 && firstChunkEvents.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(firstChunkEvents, [2], "onFirstChunkCommitted must fire immediately after chunk 1 commits");
    chunk2Gate.resolve();
    const multiDone = await drawInProgress;
    assert.equal(multiDone.slide, 2);
    assert.deepEqual(firstChunkEvents, [2], "onFirstChunkCommitted must fire at most once per draw");

    // 6. R38 P3: Valid background-only slide (ir.background present, 0 nodes, 0 missing assets) MUST succeed,
    // while truly empty slide (no background, 0 nodes) MUST still fail.
    const bgOnlyHost = {
      compile: async svg => ({
        ir: {
          version: 1,
          width: 1280,
          height: 720,
          ...(svg.includes("#123456") ? { background: { type: "solid", color: "#123456", alpha: 1 } } : {}),
          nodes: [],
        },
        diagnostics: [],
      }),
      apply: async () => {},
    };
    const bgOnlyResult = await drawLivePresentationSlide(
      api,
      { slide: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#123456"/></svg>' },
      { host: bgOnlyHost, beatMs: 0 },
    );
    assert.equal(bgOnlyResult.slide, 1);
    assert.equal(bgOnlyResult.selectedSlide, 1);
    assert.equal(bgOnlyResult.selectedSlideBlank, false);
    assert.equal(bgOnlyResult.objects, 0);
    assert.equal(bgOnlyResult.partial, false);

    await assert.rejects(
      () => drawLivePresentationSlide(
        api,
        { slide: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"></svg>' },
        { host: bgOnlyHost, beatMs: 0 },
      ),
      /LIVE_STAGE_SLIDE_ERROR.*no renderable objects/,
    );

    // 7. R40 P2: onBeforeSlideMutate MUST run AFTER pre-check passes and BEFORE any shape.delete or setSelectedSlides!
    const { api: orderApi, ops: orderOps, selected: orderSelected } = makeFakePowerPoint(1, 2);
    const prepareGate = Promise.withResolvers();
    let prepareEntered = false;
    const orderedDraw = drawLivePresentationSlide(
      orderApi,
      { slide: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>ok</text></svg>' },
      {
        host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
        beatMs: 0,
        onBeforeSlideMutate: async slideNum => {
          assert.equal(slideNum, 1);
          prepareEntered = true;
          await prepareGate.promise;
        },
      },
    );
    for (let i = 0; i < 20 && !prepareEntered; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(prepareEntered, true);
    assert.equal(orderOps.filter(([op]) => op === "shape.delete").length, 0, "must NOT delete shapes before cover ack");
    assert.deepEqual(orderSelected, [], "must NOT select target slide before cover ack");
    prepareGate.resolve();
    const orderedResult = await orderedDraw;
    assert.equal(orderedResult.slide, 1);
    assert.equal(orderOps.filter(([op]) => op === "shape.delete").length, 2);
    assert.deepEqual(orderSelected, [["slide-1"]]);

    // R41 P2-2: If onBeforeSlideMutate rejects (cover ACK timeout/disconnect), draw MUST abort BEFORE
    // clearing shapes or switching slides, preserving the prior slide and error code!
    const { api: timeoutApi, ops: timeoutOps, selected: timeoutSelected } = makeFakePowerPoint(1, 2);
    await assert.rejects(
      () => drawLivePresentationSlide(
        timeoutApi,
        { slide: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>ok</text></svg>' },
        {
          host: target[EMBEDDED_SVG_SLIDE_HOST_KEY],
          beatMs: 0,
          onBeforeSlideMutate: async () => {
            const err = new Error("LIVE_STAGE_SLIDE_ERROR: Static cover was not acknowledged (timeout)");
            err.code = "LIVE_STAGE_SLIDE_ERROR";
            throw err;
          },
        },
      ),
      err => {
        assert.equal(err.code, "LIVE_STAGE_SLIDE_ERROR");
        assert.equal(err.slideCleared, undefined);
        return true;
      },
    );
    assert.equal(timeoutOps.filter(([op]) => op === "shape.delete").length, 0);
    assert.deepEqual(timeoutSelected, []);

    // R43 P3-2: Direct __presentationSvgSlide.draw() MUST pass namespace-normalized SVG to the compiler
    // AND enforce maxPresentationPreviewSvgBytes AFTER normalization (matching Main's entry limit).
    const { maxPresentationPreviewSvgBytes } = await import("../../../packages/contracts/src/preview-image-validator.mjs");
    let seenCompiledSvg = "";
    const normTarget = {};
    const uninstallNorm = installPresentationSvgSlideHost({
      target: normTarget,
      compiler: {
        compileSvg: async source => {
          seenCompiledSvg = source;
          return { ir: { nodes: [{ kind: "shape", id: "r1" }] }, diagnostics: [] };
        },
        applySlideIR: async () => {},
      },
    });
    try {
      await normTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw({}, {}, '<svg viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>');
      assert.ok(seenCompiledSvg.includes('xmlns="http://www.w3.org/2000/svg"'));
      const open = '<svg viewBox="0 0 1280 720"><rect width="10" height="10"/><!--';
      const close = "--></svg>";
      const boundaryRaw = open + "a".repeat(maxPresentationPreviewSvgBytes - open.length - close.length) + close;
      assert.equal(Buffer.byteLength(boundaryRaw), maxPresentationPreviewSvgBytes);
      await assert.rejects(
        () => normTarget[EMBEDDED_SVG_SLIDE_HOST_KEY].draw({}, {}, boundaryRaw),
        err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && /byte.*budget/i.test(err.message),
      );
    } finally {
      uninstallNorm();
    }
  } finally {
    uninstall();
  }
});

test("computeChunkAttentionBounds and drawLivePresentationSlide choreograph whole-slide arrival, per-chunk focus regions, and whole-slide completion", async () => {
  assert.deepEqual(
    computeChunkAttentionBounds([
      { kind: "shape", left: 60, top: 80, width: 200, height: 100 },
      { kind: "line", x1: 60, y1: 210, x2: 320, y2: 210 },
    ]),
    { left: 56, top: 76, width: 268, height: 146 },
  );
  assert.deepEqual(
    computeChunkAttentionBounds([
      { kind: "group", children: [{ kind: "text", left: 400, top: 120, width: 300, height: 80 }] },
    ]),
    { left: 396, top: 116, width: 308, height: 88 },
  );
  assert.equal(computeChunkAttentionBounds([]).wholeSlide, true);

  const focused = [];
  const { api } = makeFakePowerPoint(1, 0);
  const origRun = api.getJsApi().PowerPoint.run;
  const wrappedApi = {
    getJsApi: () => ({
      PowerPoint: {
        run: async cb =>
          origRun(async context => {
            context.presentation.focusAttention = rect => {
              focused.push(rect);
            };
            return cb(context);
          }),
      },
    }),
  };

  const target = {};
  const uninstall = installPresentationSvgSlideHost({
    target,
    measure: undefined,
    compiler: {
      compileSvg: async () => ({
        ir: {
          version: 1,
          width: 960,
          height: 540,
          nodes: [
            { kind: "shape", id: "hdr", left: 40, top: 30, width: 300, height: 60 },
            { kind: "text", id: "sub", left: 40, top: 100, width: 280, height: 40 },
            { kind: "shape", id: "card", left: 500, top: 150, width: 360, height: 220 },
          ],
        },
        diagnostics: [],
      }),
      applySlideIR: async (context, slide, ir, options) => {
        for (let i = 0; i < ir.nodes.length; i++) {
          slide.shapes.addGeometricShape("Rectangle", { name: ir.nodes[i].id });
          if (options?.chunkSize && ((i + 1) % options.chunkSize === 0 || i + 1 === ir.nodes.length)) {
            await context.sync();
            await options.onChunk?.({ done: i + 1, total: ir.nodes.length });
          }
        }
      },
    },
  });
  try {
    await drawLivePresentationSlide(
      wrappedApi,
      { slide: 1, svg: "<svg viewBox='0 0 1280 720'/>" },
      { host: target[EMBEDDED_SVG_SLIDE_HOST_KEY], chunkSize: 2, beatMs: 0 },
    );
    assert.equal(focused.length, 4);
    assert.equal(focused[0].wholeSlide, true);
    // Chunk 0 (hdr + sub): union [40..340, 30..140] padded by 4pt
    assert.deepEqual(focused[1], { left: 36, top: 26, width: 308, height: 118 });
    // Chunk 1 (card): [500..860, 150..370] padded by 4pt
    assert.deepEqual(focused[2], { left: 496, top: 146, width: 368, height: 228 });
    // Completion: whole slide glow
    assert.equal(focused[3].wholeSlide, true);
  } finally {
    uninstall();
  }
});

test("live-stage full, compressed and instant pacing preserve new-slide and replacement semantics", async () => {
  for (const pace of ["full", "compressed", "instant"]) {
    const { api, ops } = makeFakePowerPoint(1, 1);
    const nodes = Array.from({ length: 5 }, (_, id) => ({ id: `node-${id}`, kind: "shape", left: 30, top: 30, width: 60, height: 60 }));
    const sleeps = [];
    let chunkSize;
    let covers = 0;
    await drawLivePresentationSlide(api, { slide: 1, svg: "<svg/>", pace, cover: pace === "full" }, {
      chunkSize: 2,
      sleep: async ms => { sleeps.push(ms); },
      onBeforeSlideMutate: async () => { covers += 1; },
      host: {
        compile: async () => ({ ir: { version: 1, width: 960, height: 540, nodes }, diagnostics: [] }),
        apply: async (context, slide, ir, options) => {
          chunkSize = options.chunkSize;
          for (const shape of ir.nodes) slide.shapes.addGeometricShape("Rectangle", { name: shape.id });
          await options.onChunk({ done: ir.nodes.length, total: ir.nodes.length });
        },
      },
    });
    assert.equal(covers, pace === "full" ? 1 : 0, pace);
    assert.equal(ops.filter(([op]) => op === "shape.delete").length, covers, pace);
    assert.equal(chunkSize, pace === "full" ? 2 : nodes.length, pace);
    if (pace === "full") assert.ok(sleeps.length > 1, pace);
    else assert.deepEqual(sleeps, [], pace);
  }
});

test("installLiveStageAttentionAlignment restores mop-attention-overlay offset when Kit paint resets it to 0px", () => {
  const observerCallbacks = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observerCallbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  }

  const overlay = {
    style: { display: "block", left: "0px", top: "0px" },
    getAttribute: name => (name === "data-mop-attention-overlay" ? "true" : null),
    closest: selector => (selector === '[data-mop-svg-viewport="true"]' ? viewport : null),
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 640, height: 360 }),
  };
  const slideSvg = {
    style: { display: "block" },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 260, top: 340, width: 640, height: 360 }),
  };
  const viewport = {
    scrollLeft: 12,
    scrollTop: 8,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 1000, height: 700 }),
    querySelectorAll: () => [slideSvg, overlay],
    addEventListener() {},
    removeEventListener() {},
  };
  const root = {
    ownerDocument: { defaultView: { MutationObserver: FakeMutationObserver, addEventListener() {}, removeEventListener() {} } },
    querySelector: selector => (selector === '[data-mop-attention-overlay="true"]' ? overlay : null),
  };

  const dispose = installLiveStageAttentionAlignment(root);
  try {
    // Initial sync aligns overlay to slideSvg offset inside viewport: (260 - 100 + 12 = 172, 340 - 200 + 8 = 148).
    assert.equal(overlay.style.left, "172px");
    assert.equal(overlay.style.top, "148px");

    // Simulate Kit rc.22 paint() clobbering left/top back to scrollLeft/scrollTop (0px, 0px).
    overlay.style.left = "0px";
    overlay.style.top = "0px";
    observerCallbacks[0]([{ type: "attributes", target: overlay, attributeName: "style" }]);
    assert.equal(overlay.style.left, "172px");
    assert.equal(overlay.style.top, "148px");
  } finally {
    dispose();
  }
});
