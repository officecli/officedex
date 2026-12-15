import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopAPI, DesktopTask, DrawingAsset } from "../shared/types";
import { PresentationStage } from "./PresentationStage";
import { latestSlide, StreamingSlide } from "./StreamingSlide";

afterEach(cleanup);
const svg = (content: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9">${content}</svg>`;

it("discards the previous deck when the stream starts a new outline", () => {
  expect(latestSlide([
    { seq: 1, op: "slide.svg", svg: svg("<text>Previous</text>") },
    { seq: 2, op: "deck.begin", slides: 3 },
    { seq: 3, op: "slide.begin", slide: 1 },
  ])).toBeUndefined();
});

it("draws the latest complete page and ignores the late image result from the previous revision", async () => {
  const image = Promise.withResolvers<DrawingAsset>();
  const readDrawingAsset = vi.fn(() => image.promise);
  const api = { readDrawingAsset } as unknown as DesktopAPI;
  const onError = vi.fn();
  const old = { seq: 2, op: "slide.svg", slide: 1, svg: svg('<image href="cover.png"/>'),
    assets: [{ name: "cover.png", digest: "cover" }] };
  const ops = [{ seq: 1, op: "deck.begin", assetsDir: "pool" }, old];
  const task = { id: "deck", status: "running", vibeOps: ops } as DesktopTask;
  const view = render(<PresentationStage task={task} api={api} onError={onError} />);
  expect(readDrawingAsset).toHaveBeenCalledExactlyOnceWith("pool", "cover");
  view.rerender(<PresentationStage task={{ ...task, vibeOps: [...ops,
    { seq: 3, op: "slide.svg", slide: 2, svg: svg("<text>Revised</text>") },
  ] }} api={api} onError={onError} />);
  const page = await screen.findByRole("img", { name: "Slide 2" });
  const source = page.getAttribute("src")!;
  expect(decodeURIComponent(source)).toContain("Revised");
  await act(async () => image.resolve({ digest: "cover", contentType: "image/png", base64: "AA==" }));
  expect(page.getAttribute("src")).toBe(source);
  expect(onError).not.toHaveBeenCalled();
});

it("deduplicates repeated image asset references via viewBox symbol/use while preserving per-instance id, size, aspect ratio, clipping, and avoiding root/descendant ID collisions", async () => {
  const payload = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAABeK7cBAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
  render(
    <PresentationStage
      streamedSlide={{
        type: "pptx.vibe_ops",
        sessionId: "s1",
        taskId: "t1",
        slideIndex: 0,
        phase: "ready",
        svg:
          '<svg id="odx-slide-img-0" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9">' +
          '<g id="odx-slide-img-1"><rect id="odx-slide-sym-0" x="0" y="0" width="1" height="1"/></g>' +
          '<image id="hero-logo" x="0" y="0" width="4" height="2" preserveAspectRatio="xMidYMid meet" clip-path="url(#clipA)" href="logo.png"/>' +
          '<image id="hero-banner" x="8" y="1" width="6" height="5" preserveAspectRatio="xMidYMid slice" transform="rotate(5)" href="logo.png"/>' +
          '<image x="12" y="0" width="3" height="3" preserveAspectRatio="xMidYMid meet" href="logo.png"/>' +
          '<use href="#hero-logo" x="2" y="2"/>' +
          "</svg>",
        assets: { "logo.png": { data: payload, mimeType: "image/png" } },
      }}
    />,
  );
  const img = await screen.findByRole("img", { name: "Slide 1" });
  const decoded = decodeURIComponent(img.getAttribute("src") ?? "");
  const rawSvg = decoded.replace(/^data:image\/svg\+xml;charset=utf-8,/, "");
  expect(rawSvg.split(payload).length - 1).toBe(1);

  const parsed = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
  // Every id in the serialized SVG (including root <svg>) must be unique!
  expect(parsed.documentElement.getAttribute("id")).toBe("odx-slide-img-0");
  const allIds = Array.from(parsed.querySelectorAll("[id]")).map(el => el.getAttribute("id")!);
  expect(allIds).toContain("odx-slide-img-0");
  expect(new Set(allIds).size).toBe(allIds.length);

  const defImages = parsed.querySelectorAll("defs image");
  expect(defImages.length).toBe(1);
  expect(defImages[0].getAttribute("id")).not.toBe("odx-slide-img-0");
  expect(defImages[0].getAttribute("id")).not.toBe("odx-slide-img-1");
  expect(defImages[0].getAttribute("width")).toBe("2");
  expect(defImages[0].getAttribute("height")).toBe("1");

  const symbols = Array.from(parsed.querySelectorAll("defs symbol"));
  expect(symbols.length).toBe(2); // "xMidYMid meet" and "xMidYMid slice"
  for (const sym of symbols) {
    expect(sym.getAttribute("id")).not.toBe("odx-slide-sym-0");
    expect(sym.getAttribute("viewBox")).toBe("0 0 2 1");
  }
  const byAspect = new Map(symbols.map(sym => [sym.getAttribute("preserveAspectRatio"), sym.getAttribute("id")]));
  expect(byAspect.has("xMidYMid meet")).toBe(true);
  expect(byAspect.has("xMidYMid slice")).toBe(true);

  const instances = Array.from(parsed.querySelectorAll("svg > use"));
  expect(instances.length).toBe(4);
  expect(instances[0].getAttribute("id")).toBe("hero-logo");
  expect(instances[0].getAttribute("href")).toBe(`#${byAspect.get("xMidYMid meet")}`);
  expect(instances[0].getAttribute("width")).toBe("4");
  expect(instances[0].getAttribute("height")).toBe("2");
  expect(instances[0].getAttribute("clip-path")).toBe("url(#clipA)");
  expect(instances[1].getAttribute("id")).toBe("hero-banner");
  expect(instances[1].getAttribute("href")).toBe(`#${byAspect.get("xMidYMid slice")}`);
  expect(instances[1].getAttribute("width")).toBe("6");
  expect(instances[1].getAttribute("height")).toBe("5");
  expect(instances[1].getAttribute("transform")).toBe("rotate(5)");
  expect(instances[2].getAttribute("href")).toBe(`#${byAspect.get("xMidYMid meet")}`);
  // Existing reference <use href="#hero-logo"/> still points to the preserved #hero-logo instance!
  expect(instances[3].getAttribute("href")).toBe("#hero-logo");
});

it("sanitizes oversized inline data:image pixel bombs, corrupt images, <feImage> bombs, and CSS url(data:) on root <svg> and validated <image> elements", async () => {
  const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const makePngChunk = (type: string, data: Buffer) => {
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
  const bombDataUrl = `data:image/png;base64,${ihdrBomb.toString("base64")}`;
  render(
    <PresentationStage
      streamedSlide={{
        type: "pptx.vibe_ops",
        sessionId: "s1",
        taskId: "t2",
        slideIndex: 0,
        phase: "ready",
        svg:
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9" style="background-image:image-set(&quot;da\\&#10;ta:image/png;base64,${ihdrBomb.toString("base64")}&quot; 1x)">` +
          `<style>rect { background-image: image-set("da\\\nta:image/png;base64,${ihdrBomb.toString("base64")}" 1x); }</style>` +
          `<defs><filter id="f"><feImage href="${bombDataUrl}"/></filter></defs>` +
          `<rect id="styled" x="0" y="0" width="2" height="2" style="background-image:url(${bombDataUrl})"/>` +
          `<image id="valid-with-bad-style" x="0" y="0" width="2" height="2" href="data:image/png;base64,${validPng}" style="background-image:url(${bombDataUrl})"/>` +
          `<image x="1" y="1" width="5" height="4" href="${bombDataUrl}"/>` +
          `<image x="7" y="1" width="5" height="4" href="data:image/png;base64,AAAA"/>` +
          `</svg>`,
      }}
    />,
  );
  const img = await screen.findByRole("img", { name: "Slide 1" });
  const rawSvg = decodeURIComponent(img.getAttribute("src") ?? "").replace(/^data:image\/svg\+xml;charset=utf-8,/, "");
  const parsed = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
  expect(parsed.documentElement.getAttribute("style")).toBeNull();
  expect(parsed.querySelectorAll("style").length).toBe(0);
  expect(parsed.querySelector("#valid-with-bad-style")?.getAttribute("style")).toBeNull();
  expect(parsed.querySelectorAll("image").length).toBe(1);
  expect(parsed.querySelectorAll("feImage").length).toBe(0);
  expect(parsed.querySelector("#styled")?.getAttribute("style")).toBeNull();
  expect(parsed.querySelectorAll('rect[data-missing-asset="true"]').length).toBe(2);
});

it("normalizes omitted root SVG xmlns and never fires onImageReady when img.decode() rejects (R42 P2-1 & P2-4)", async () => {
  const onReady = vi.fn();
  const onError = vi.fn();
  const origDecode = HTMLImageElement.prototype.decode;
  Object.defineProperty(HTMLImageElement.prototype, "decode", {
    configurable: true,
    writable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  try {
    const { rerender } = render(
      <PresentationStage
        streamedSlide={{
          type: "pptx.vibe_ops",
          sessionId: "s-ns",
          taskId: "t-ns",
          slideIndex: 0,
          phase: "ready",
          svg: '<svg viewBox="0 0 1280 720"><rect x="10" y="10" width="200" height="100" fill="#2563eb"/></svg>',
        }}
        renderKey="k-ns"
        onImageReady={onReady}
      />,
    );
    const img = await screen.findByRole("img", { name: "Slide 1" });
    expect(decodeURIComponent(img.getAttribute("src") ?? "")).toContain('xmlns="http://www.w3.org/2000/svg"');
    await waitFor(() => expect(onReady).toHaveBeenCalledWith("k-ns"));

    // Now make decode() reject: StreamingSlide MUST NOT call onImageReady and MUST surface an error!
    onReady.mockClear();
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn().mockRejectedValue(new Error("Simulated decode failure")),
    });
    rerender(
      <PresentationStage
        streamedSlide={{
          type: "pptx.vibe_ops",
          sessionId: "s-ns",
          taskId: "t-ns",
          slideIndex: 1,
          phase: "ready",
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect x="0" y="0" width="50" height="50" fill="#ef4444"/></svg>',
        }}
        renderKey="k-bad-decode"
        onImageReady={onReady}
      />,
    );
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Simulated decode failure"));
    expect(onReady).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    if (origDecode) {
      Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, writable: true, value: origDecode });
    } else {
      delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
    }
  }
});

it("R50 P2-3: StreamingSlide enforces cumulative 32-image-ref cap across separate style attributes", async () => {
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const styleRect = `<rect style="background:url(data:image/png;base64,${tinyPng})" width="1" height="1"/>`;
  const onError = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "",
        op: {
          op: "slide.svg",
          slide: 1,
          svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">${styleRect.repeat(33)}</svg>`,
        },
      }}
      api={{ readDrawingAsset: vi.fn() }}
      onError={onError}
    />,
  );
  await waitFor(() => expect(onError).toHaveBeenCalled());
});

it("R51 P2-2: StreamingSlide resolves external assets for <feImage> and shares the read cache with <image>", async () => {
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const readDrawingAsset = vi.fn().mockResolvedValue({
    digest: "d-hero",
    base64: tinyPng,
    contentType: "image/png",
  });
  const onError = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: {
          op: "slide.svg",
          slide: 1,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><filter id="f"><feImage href="hero\nimage.png"/></filter></defs><rect width="100" height="100" filter="url(#f)"/><image x="100" width="100" height="100" href="hero\nimage.png"/></svg>',
          assets: [{ name: "hero image.png", digest: "d-hero" }],
        },
      }}
      api={{ readDrawingAsset }}
      onError={onError}
      placeholderOnMissingAsset
    />,
  );
  const img = await screen.findByRole("img", { name: "Slide 1" });
  const decoded = decodeURIComponent(img.getAttribute("src") ?? "");
  expect(onError).not.toHaveBeenCalled();
  expect(readDrawingAsset).toHaveBeenCalledTimes(1);
  expect(decoded).toContain("<feImage");
  expect(decoded).toContain(`data:image/png;base64,${tinyPng}`);
});

it("R52 P2-2: StreamingSlide enforces the 5 MiB expanded SVG cap in UTF-8 bytes (not UTF-16 code units)", async () => {
  // Build a valid ~1.55 MiB PNG (base64 ~2.07 MiB) so 2 embedded <feImage> copies fit under 5 MiB,
  // while Chinese prose (~950 KiB UTF-8 = ~324K UTF-16 chars) + 3 copies exceeds 5 MiB UTF-8 bytes
  // (~5.15 MiB -> > 5,242,880 bytes) even though total JS string `.length` is still < 5,242,880!
  const tinyPngBytes = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
    c => c.charCodeAt(0),
  );
  const makeChunk = (chunkType: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = chunkType.charCodeAt(i);
    out.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) {
      c ^= out[i];
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0, false);
    return out;
  };
  const padLen = 1_150_000;
  const textChunkData = new Uint8Array(5 + padLen);
  textChunkData.set([0x4e, 0x6f, 0x74, 0x65, 0x00], 0);
  textChunkData.fill(0x41, 5);
  const tEXt = makeChunk("tEXt", textChunkData);
  const bigPng = new Uint8Array(tinyPngBytes.length + tEXt.length);
  bigPng.set(tinyPngBytes.subarray(0, -12), 0);
  bigPng.set(tEXt, tinyPngBytes.length - 12);
  bigPng.set(tinyPngBytes.subarray(-12), tinyPngBytes.length - 12 + tEXt.length);
  const bigPngBase64 = Buffer.from(bigPng).toString("base64");

  // ~310,000 CJK chars = ~930,000 UTF-8 bytes (< 1 MiB SVG input), plus 3 x ~1.53 MiB base64
  // = ~5.53 MiB UTF-8 (> 5,242,880 bytes), while UTF-16 `.length` is ~4.91M (< 5,242,880 chars)!
  const cjk = "汉".repeat(310_000);
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><filter id="f1"><feImage href="big.png"/></filter><filter id="f2"><feImage href="big.png"/></filter><filter id="f3"><feImage href="big.png"/></filter></defs><text>${cjk}</text></svg>`;
  const readDrawingAsset = vi.fn().mockResolvedValue({
    digest: "d-big",
    base64: bigPngBase64,
    contentType: "image/png",
  });

  // Strict mode (placeholderOnMissingAsset=false): MUST reject via onError!
  const strictError = vi.fn();
  const { unmount } = render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: svgMarkup, assets: [{ name: "big.png", digest: "d-big" }] },
      }}
      api={{ readDrawingAsset }}
      onError={strictError}
    />,
  );
  await waitFor(() => expect(strictError).toHaveBeenCalled());
  unmount();

  // Fallback mode (placeholderOnMissingAsset=true): drops the 3rd excess <feImage> so final SVG stays <= 5 MiB UTF-8!
  const fallbackError = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: svgMarkup, assets: [{ name: "big.png", digest: "d-big" }] },
      }}
      api={{ readDrawingAsset }}
      onError={fallbackError}
      placeholderOnMissingAsset
    />,
  );
  const img = await screen.findByRole("img", { name: "Slide 1" });
  const decoded = decodeURIComponent((img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(fallbackError).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(decoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect((decoded.match(/<feImage\b/g) ?? []).length).toBe(2);

  // R53 P2-2: Near-limit SVG whose pre-serialization estimate is <= 5 MiB UTF-8, but XMLSerializer
  // attribute escaping (`title='"""...'` -> `title="&quot;&quot;&quot;..."`) pushes final UTF-8 bytes > 5 MiB:
  // strict mode rejects, while resilient fallback mode prunes embedded `<feImage>` after serialization!
  cleanup();
  const dataUrlBytes = new TextEncoder().encode(`data:image/png;base64,${bigPngBase64}`).byteLength;
  const remainingForBase = 5 * 1024 * 1024 - 3 * dataUrlBytes - 500;
  const quoteCount = 2_000; // expands by +10,000 bytes when XMLSerializer escapes `"` -> `&quot;`
  const fillerBytes = Math.max(0, remainingForBase - quoteCount - 200);
  const nearLimitSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs><filter id="f1"><feImage href="big.png"/></filter><filter id="f2"><feImage href="big.png"/></filter><filter id="f3"><feImage href="big.png"/></filter></defs><rect id='${'"'.repeat(quoteCount)}'/><text>${"a".repeat(fillerBytes)}</text></svg>`;
  expect(new TextEncoder().encode(nearLimitSvg).byteLength + 3 * dataUrlBytes).toBeLessThan(5 * 1024 * 1024);

  const nearLimitStrictError = vi.fn();
  const { unmount: unmountStrict } = render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: nearLimitSvg, assets: [{ name: "big.png", digest: "d-big" }] },
      }}
      api={{ readDrawingAsset }}
      onError={nearLimitStrictError}
    />,
  );
  await waitFor(() => expect(nearLimitStrictError).toHaveBeenCalled());
  unmountStrict();

  const nearLimitFallbackError = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: nearLimitSvg, assets: [{ name: "big.png", digest: "d-big" }] },
      }}
      api={{ readDrawingAsset }}
      onError={nearLimitFallbackError}
      placeholderOnMissingAsset
    />,
  );
  const nearLimitImg = await screen.findByRole("img", { name: "Slide 1" });
  const nearLimitDecoded = decodeURIComponent((nearLimitImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(nearLimitFallbackError).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(nearLimitDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect((nearLimitDecoded.match(/<feImage\b/g) ?? []).length).toBe(2);

  // R54 P2-2 & R55 P3-1/P3-2: (a) Lossless metadata stripping (`data-note`) runs FIRST while
  // preserving rendering attrs like `dx` and valid images, (b) when repeated `<defs>` images
  // themselves overflow 5 MiB (no bulky metadata), pruning removes orphan `<symbol>` + whitespace
  // empty `<defs>`, and (c) image-free SVG whose core attribute escaping crosses 5 MiB produces a
  // valid <= 5 MiB lightweight cover even with emoji surrogate pairs right at index 236/237 (R55 P2-2)!
  cleanup();
  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const readTiny = vi.fn().mockResolvedValue({ digest: "d-tiny", base64: tinyPngB64, contentType: "image/png" });
  const longDx = Array.from({ length: 40 }, () => "10").join(" ");
  const r54Svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs>\n  \n</defs><rect x="100" y="100" width="250" height="120" fill="#004477" data-note='${'"'.repeat(874_000)}'/><image href="a.png" width="60" height="40"/><image href="a.png" width="60" height="40"/><text x="50" y="50" dx="${longDx}">Page body</text></svg>`;
  const r54Err = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r54Svg, assets: [{ name: "a.png", digest: "d-tiny" }] },
      }}
      api={{ readDrawingAsset: readTiny }}
      onError={r54Err}
      placeholderOnMissingAsset
    />,
  );
  const r54Img = await screen.findByRole("img", { name: "Slide 1" });
  const r54Decoded = decodeURIComponent((r54Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(r54Err).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r54Decoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r54Decoded).toContain("Page body");
  expect(r54Decoded).toContain(`dx="${longDx}"`);
  expect(r54Decoded).not.toContain("data-note");
  expect(r54Decoded).not.toContain('data-missing-asset="true"');

  // When repeated `<defs>` images + core rendering payload overflow 5 MiB (no removable metadata),
  // pruning removes orphan `<symbol>` AND whitespace-formatted empty `<defs>` cleanly!
  cleanup();
  const r54DefsOverflowSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><defs>\n  \n</defs><rect id='${'"'.repeat(700_000)}' width="10" height="10"/><image href="big.png" width="60" height="40"/><image href="big.png" width="60" height="40"/><text x="50" y="50">Defs pruned</text></svg>`;
  const r54DefsErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r54DefsOverflowSvg, assets: [{ name: "big.png", digest: "d-big" }] },
      }}
      api={{ readDrawingAsset }}
      onError={r54DefsErr}
      placeholderOnMissingAsset
    />,
  );
  const r54DefsImg = await screen.findByRole("img", { name: "Slide 1" });
  const r54DefsDecoded = decodeURIComponent((r54DefsImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(r54DefsErr).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r54DefsDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r54DefsDecoded).toContain("Defs pruned");
  expect(r54DefsDecoded).not.toContain("odx-slide-sym");
  expect(r54DefsDecoded).not.toContain("<defs");

  // Pure image-free SVG whose core attribute escaping (`id='"""...'`, < 1 MiB raw -> > 5 MiB serialized)
  // exceeds 5 MiB AND has an emoji surrogate pair crossing UTF-16 index 236/237 -> lightweight fallback
  // cover MUST clip on code-point boundaries without throwing URIError!
  cleanup();
  const emojiBoundaryLine = `${"a".repeat(236)}${"🎉".repeat(12)}`;
  const textHeavySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text x="40" y="60">Readable Headline</text><text x="40" y="120">${emojiBoundaryLine}</text><rect id='${'"'.repeat(880_000)}' x="0" y="0" width="10" height="10"/></svg>`;
  const r54TextErr = vi.fn();
  render(
    <StreamingSlide
      page={{ slide: 1, assetsDir: "", op: { op: "slide.svg", slide: 1, svg: textHeavySvg } }}
      api={{ readDrawingAsset: vi.fn() }}
      onError={r54TextErr}
      placeholderOnMissingAsset
    />,
  );
  const r54TextImg = await screen.findByRole("img", { name: "Slide 1" });
  const r54TextDecoded = decodeURIComponent((r54TextImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(r54TextErr).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r54TextDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r54TextDecoded).toContain("Readable Headline");
  expect(r54TextDecoded).toContain("🎉...");

  // R56 P3, R57 P3-1 & R58 P3: Metadata attributes referenced by plain (`[data-note]`), CSS-escaped
  // (`[\64 ata-note]`), OR non-ASCII (`[data-\e9]` -> `data-é`) attribute selectors inside `<style>`
  // MUST NOT be silently stripped!
  for (const [selector, label, attrName] of [
    ["[data-note]", "Styled Body", "data-note"],
    ["[\\64 ata-note]", "Escaped Styled Body", "data-note"],
    ["[data-\\e9]", "Non-ASCII Styled Body", "data-é"],
  ]) {
    cleanup();
    const styledAttrSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>${selector} { fill: red; }</style><rect x="0" y="0" width="100" height="100" ${attrName}='${'"'.repeat(880_000)}'/><text x="20" y="40">${label}</text></svg>`;
    const r56StyledErr = vi.fn();
    render(
      <StreamingSlide
        page={{ slide: 1, assetsDir: "", op: { op: "slide.svg", slide: 1, svg: styledAttrSvg } }}
        api={{ readDrawingAsset: vi.fn() }}
        onError={r56StyledErr}
        placeholderOnMissingAsset
      />,
    );
    const r56StyledImg = await screen.findByRole("img", { name: "Slide 1" });
    const r56StyledDecoded = decodeURIComponent((r56StyledImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
    expect(r56StyledErr).not.toHaveBeenCalled();
    expect(new TextEncoder().encode(r56StyledDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(r56StyledDecoded).not.toContain(selector);
    expect(r56StyledDecoded).toContain(label);
  }

  // R59 P3: Deduplicating repeated `<image>` elements into `<use href="#odx-slide-sym-...">` MUST
  // preserve custom/CSS-targeted attributes (including non-ASCII `data-é` matched by `[data-\e9]`)!
  cleanup();
  const dedupStyledSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>[data-\\e9="1"] { opacity: 0.4; }</style><image href="a.png" x="0" y="0" width="100" height="100" data-é="1" aria-label="first"/><image href="a.png" x="120" y="0" width="100" height="100" data-é="2" aria-label="second"/></svg>`;
  const r59Err = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: dedupStyledSvg, assets: [{ name: "a.png", digest: "d-tiny" }] },
      }}
      api={{ readDrawingAsset: readTiny }}
      onError={r59Err}
      placeholderOnMissingAsset
    />,
  );
  const r59Img = await screen.findByRole("img", { name: "Slide 1" });
  const r59Decoded = decodeURIComponent((r59Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(r59Err).not.toHaveBeenCalled();
  expect(r59Decoded).toContain("odx-slide-sym-");
  expect(r59Decoded).toContain('data-é="1"');
  expect(r59Decoded).toContain('data-é="2"');
  expect(r59Decoded).toContain('aria-label="first"');
  expect(r59Decoded).toContain('aria-label="second"');

  // R60 P3: When `<style>` targets the `<image>` element type selector (e.g. `image[data-\e9="1"]`),
  // repeated `<image>` elements MUST remain `<image>` (not rewritten to `<use>`) whenever direct inlining
  // fits within the 5 MiB cap, so element-type CSS rules continue matching!
  cleanup();
  const imageSelectorSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>@media all { image[data-\\e9="1"] { opacity: 0.4; } }</style><image href="a.png" x="0" y="0" width="100" height="100" data-é="1" aria-label="first"/><image href="a.png" x="120" y="0" width="100" height="100" data-é="2" aria-label="second"/></svg>`;
  const r60Err = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: imageSelectorSvg, assets: [{ name: "a.png", digest: "d-tiny" }] },
      }}
      api={{ readDrawingAsset: readTiny }}
      onError={r60Err}
      placeholderOnMissingAsset
    />,
  );
  const r60Img = await screen.findByRole("img", { name: "Slide 1" });
  const r60Decoded = decodeURIComponent((r60Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r60Doc = new DOMParser().parseFromString(r60Decoded, "image/svg+xml");
  expect(r60Err).not.toHaveBeenCalled();
  expect(r60Doc.querySelectorAll("image[aria-label]").length).toBe(2);
  expect(r60Doc.querySelector("use")).toBeNull();
  expect(r60Decoded).toContain('data-é="1"');

  // R61 P2-2: Whole-slide deduplicated budget reservation under CSS `image.a` selector:
  // two ~1.93 MiB valid PNGs arranged as A, B, A, B fit comfortably when deduplicated (~3.86 MiB <= 5 MiB),
  // so CSS fidelity MUST NOT greedily inline A and starve B into a missing-asset placeholder!
  cleanup();
  const makeBigPngBase64 = (fillByte: number) => {
    const chunkData = new Uint8Array(5 + 1_450_000);
    chunkData.set([0x4e, 0x6f, 0x74, 0x65, 0x00], 0);
    chunkData.fill(fillByte, 5);
    const chunk = makeChunk("tEXt", chunkData);
    const png = new Uint8Array(tinyPngBytes.length + chunk.length);
    png.set(tinyPngBytes.subarray(0, -12), 0);
    png.set(chunk, tinyPngBytes.length - 12);
    png.set(tinyPngBytes.subarray(-12), tinyPngBytes.length - 12 + chunk.length);
    return Buffer.from(png).toString("base64");
  };
  const bigABase64 = makeBigPngBase64(0x41);
  const bigBBase64 = makeBigPngBase64(0x42);
  const ababSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>image.a { opacity: 0.7; }</style><image class="a" href="a.png" x="0" y="0" width="100" height="100"/><image class="b" href="b.png" x="120" y="0" width="100" height="100"/><image class="a" href="a.png" x="240" y="0" width="100" height="100"/><image class="b" href="b.png" x="360" y="0" width="100" height="100"/></svg>`;
  const r61Err = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: {
          op: "slide.svg",
          slide: 1,
          svg: ababSvg,
          assets: [
            { name: "a.png", digest: "d-big-a" },
            { name: "b.png", digest: "d-big-b" },
          ],
        },
      }}
      api={{
        readDrawingAsset: vi.fn(async (_dir: string, digest: string) => ({
          digest,
          base64: digest === "d-big-a" ? bigABase64 : bigBBase64,
          contentType: "image/png",
        })),
      }}
      onError={r61Err}
      placeholderOnMissingAsset
    />,
  );
  const r61Img = await screen.findByRole("img", { name: "Slide 1" });
  const r61Decoded = decodeURIComponent((r61Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r61Doc = new DOMParser().parseFromString(r61Decoded, "image/svg+xml");
  expect(r61Err).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r61Decoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r61Doc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);
  expect(r61Doc.querySelectorAll("use.a, use.b").length).toBe(4);

  // R62 P2: Near-limit SVG with XML-escaping expansion (`title='"""...'`) + `image.b` CSS selector +
  // repeated valid PNG + `<feImage>`: deduplicated size fits (~3.5 MiB <= 5 MiB) while direct inlining
  // would exceed 5 MiB after XML escaping -> MUST stay deduplicated in BOTH strict and fallback modes
  // without dropping `<feImage>` or turning any valid image into a placeholder!
  const escapePaddedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>image.b { opacity: 0.7; }</style><defs><filter id="fx"><feImage href="f.png"/></filter></defs><rect title='${'"'.repeat(260_000)}' width="10" height="10" filter="url(#fx)"/><image class="b" href="b.png" x="0" y="0" width="100" height="100"/><image class="b" href="b.png" x="120" y="0" width="100" height="100"/></svg>`;
  for (const fallbackMode of [false, true]) {
    cleanup();
    const r62Err = vi.fn();
    render(
      <StreamingSlide
        page={{
          slide: 1,
          assetsDir: "inline",
          op: {
            op: "slide.svg",
            slide: 1,
            svg: escapePaddedSvg,
            assets: [
              { name: "b.png", digest: "d-big-b" },
              { name: "f.png", digest: "d-tiny-f" },
            ],
          },
        }}
        api={{
          readDrawingAsset: vi.fn(async (_dir: string, digest: string) => ({
            digest,
            base64: digest === "d-big-b" ? bigBBase64 : tinyPngB64,
            contentType: "image/png",
          })),
        }}
        onError={r62Err}
        placeholderOnMissingAsset={fallbackMode}
      />,
    );
    const r62Img = await screen.findByRole("img", { name: "Slide 1" });
    const r62Decoded = decodeURIComponent((r62Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
    const r62Doc = new DOMParser().parseFromString(r62Decoded, "image/svg+xml");
    expect(r62Err).not.toHaveBeenCalled();
    expect(new TextEncoder().encode(r62Decoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(r62Doc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);
    expect((r62Decoded.match(/<feImage\b/g) ?? []).length).toBe(1);
    expect(r62Doc.querySelectorAll("use.b").length).toBe(2);
  }

  // R63 P2-1: Deduplicating a tiny repeated 1x1 PNG (`<defs>/<symbol>/<use>`) adds ~200+ bytes of
  // markup compared to direct `<image>`. On a near-5 MiB SVG (direct size <= 5 MiB, deduped size > 5 MiB),
  // BOTH CSS (`image.b`) and non-CSS variants MUST keep/expand the tiny repeated images as direct `<image>`
  // in BOTH strict and fallback modes, preserving `<feImage>` and staying <= 5 MiB!
  const tinyDataUrlLen = new TextEncoder().encode(`data:image/png;base64,${tinyPngB64}`).byteLength;
  for (const withStyle of [false, true]) {
    const styleBlock = withStyle ? "<style>image.b { opacity: 0.7; }</style>" : "";
    const shellTemplate = (quotes: number, pad: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">${styleBlock}<defs><filter id="fx"><feImage href="f.png"/></filter></defs><rect title='${'"'.repeat(quotes)}' data-pad="${"a".repeat(pad)}" width="10" height="10" filter="url(#fx)"/><image class="b" href="t.png" x="0" y="0" width="10" height="10"/><image class="b" href="t.png" x="20" y="0" width="10" height="10"/></svg>`;
    const baseProbe = new XMLSerializer().serializeToString(
      new DOMParser().parseFromString(shellTemplate(873_600, 0), "image/svg+xml").documentElement,
    );
    const directBytesWith0Pad = new TextEncoder().encode(baseProbe).byteLength + 3 * (tinyDataUrlLen - 5);
    const exactPad = 5 * 1024 * 1024 - directBytesWith0Pad - 20;
    expect(exactPad).toBeGreaterThan(0);
    const tightTinySvg = shellTemplate(873_600, exactPad);
    for (const fallbackMode of [false, true]) {
      cleanup();
      const r63Err = vi.fn();
      render(
        <StreamingSlide
          page={{
            slide: 1,
            assetsDir: "inline",
            op: {
              op: "slide.svg",
              slide: 1,
              svg: tightTinySvg,
              assets: [
                { name: "t.png", digest: "d-tiny-t" },
                { name: "f.png", digest: "d-tiny-f" },
              ],
            },
          }}
          api={{
            readDrawingAsset: vi.fn(async (_dir: string, digest: string) => ({
              digest,
              base64: tinyPngB64,
              contentType: "image/png",
            })),
          }}
          onError={r63Err}
          placeholderOnMissingAsset={fallbackMode}
        />,
      );
      const r63Img = await screen.findByRole("img", { name: "Slide 1" });
      const r63Decoded = decodeURIComponent((r63Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
      const r63Doc = new DOMParser().parseFromString(r63Decoded, "image/svg+xml");
      expect(r63Err).not.toHaveBeenCalled();
      expect(new TextEncoder().encode(r63Decoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
      expect(r63Doc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);
      expect((r63Decoded.match(/<feImage\b/g) ?? []).length).toBe(1);
      expect(r63Doc.querySelectorAll("image.b").length).toBe(2);
      expect(r63Doc.querySelectorAll("use.b").length).toBe(0);
    }
  }

  // R64 P2: Exact 1-byte-below-5-MiB boundary (`5 MiB - 1 B` direct) with a 1x1 PNG repeated 3 times
  // (where heuristic overhead estimate could differ by a few bytes from actual XMLSerializer output!):
  // actual serialized byte comparison MUST preserve direct `<image>` and `<feImage>` in ALL 4 modes!
  for (const withStyle of [false, true]) {
    const styleBlock = withStyle ? "<style>image.b { opacity: 0.7; }</style>" : "";
    const make3xSvg = (pad: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">${styleBlock}<defs><filter id="fx"><feImage href="f.png"/></filter></defs><rect title='${'"'.repeat(873_550)}' data-pad="${"a".repeat(pad)}" width="10" height="10" filter="url(#fx)"/><image class="b" href="t.png" x="0" y="0" width="10" height="10"/><image class="b" href="t.png" x="20" y="0" width="10" height="10"/><image class="b" href="t.png" x="40" y="0" width="10" height="10"/></svg>`;
    const probeDoc = new DOMParser().parseFromString(make3xSvg(0), "image/svg+xml");
    for (const el of Array.from(probeDoc.querySelectorAll("image, feImage"))) {
      el.setAttribute("href", `data:image/png;base64,${tinyPngB64}`);
    }
    const probeBytes = new TextEncoder().encode(new XMLSerializer().serializeToString(probeDoc.documentElement)).byteLength;
    const padToExactMinus1 = 5 * 1024 * 1024 - 1 - probeBytes;
    expect(padToExactMinus1).toBeGreaterThan(0);
    const exactMinus1Svg = make3xSvg(padToExactMinus1);
    for (const fallbackMode of [false, true]) {
      cleanup();
      const r64Err = vi.fn();
      render(
        <StreamingSlide
          page={{
            slide: 1,
            assetsDir: "inline",
            op: {
              op: "slide.svg",
              slide: 1,
              svg: exactMinus1Svg,
              assets: [
                { name: "t.png", digest: "d-tiny-t" },
                { name: "f.png", digest: "d-tiny-f" },
              ],
            },
          }}
          api={{
            readDrawingAsset: vi.fn(async (_dir: string, digest: string) => ({
              digest,
              base64: tinyPngB64,
              contentType: "image/png",
            })),
          }}
          onError={r64Err}
          placeholderOnMissingAsset={fallbackMode}
        />,
      );
      const r64Img = await screen.findByRole("img", { name: "Slide 1" });
      const r64Decoded = decodeURIComponent((r64Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
      const r64Doc = new DOMParser().parseFromString(r64Decoded, "image/svg+xml");
      expect(r64Err).not.toHaveBeenCalled();
      expect(new TextEncoder().encode(r64Decoded).byteLength).toBe(5 * 1024 * 1024 - 1);
      expect(r64Doc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);
      expect((r64Decoded.match(/<feImage\b/g) ?? []).length).toBe(1);
      expect(r64Doc.querySelectorAll("image.b").length).toBe(3);
      expect(r64Doc.querySelectorAll("use.b").length).toBe(0);
    }
  }
}, 45_000);

it("R65 P2: preserves exact 5 MiB - 1 B external <image>/<feImage> and direct <image> CSS fidelity without premature dropping", async () => {
  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const tinyPngBytes = Uint8Array.from(Buffer.from(tinyPngB64, "base64"));
  const makeChunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) {
      c ^= out[i];
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0, false);
    return out;
  };
  const makePaddedPngBase64 = (padBytes: number) => {
    const chunkData = new Uint8Array(5 + padBytes);
    chunkData.set([0x4e, 0x6f, 0x74, 0x65, 0x00], 0);
    chunkData.fill(0x42, 5);
    const chunk = makeChunk("tEXt", chunkData);
    const png = new Uint8Array(tinyPngBytes.length + chunk.length);
    png.set(tinyPngBytes.subarray(0, -12), 0);
    png.set(chunk, tinyPngBytes.length - 12);
    png.set(tinyPngBytes.subarray(-12), tinyPngBytes.length - 12 + chunk.length);
    return Buffer.from(png).toString("base64");
  };
  const bigBBase64 = makePaddedPngBase64(1_450_000);
  const tightBBase64 = makePaddedPngBase64(1_965_800);

  // R65 P2-1 & R66 P3-1: External `<image>` and `<feImage>` whose RAW `svg + 2 * dataUrlBytes`
  // genuinely EXCEEDS 5 MiB (no quote escaping!) while actual serialized output after subtracting
  // the replaced 247-byte `href` is literally `5 MiB - 1 B` MUST NOT be dropped prematurely!
  const longAssetName = `${"asset-".repeat(40)}pic.png`;
  const tightDataUrlLen = new TextEncoder().encode(`data:image/png;base64,${tightBBase64}`).byteLength;
  const makeTightExternalSvg = (pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><defs><filter id="fx"><feImage href="${longAssetName}"/></filter></defs><rect width="1" height="1" filter="url(#fx)" data-pad="${"a".repeat(pad)}"/><image href="${longAssetName}" width="1" height="1"/></svg>`;
  const r65ProbeDoc = new DOMParser().parseFromString(makeTightExternalSvg(0), "image/svg+xml");
  for (const el of Array.from(r65ProbeDoc.querySelectorAll("image, feImage"))) {
    el.setAttribute("href", `data:image/png;base64,${tightBBase64}`);
  }
  const r65ProbeBytes = new TextEncoder().encode(new XMLSerializer().serializeToString(r65ProbeDoc.documentElement)).byteLength;
  const r65Pad = 5 * 1024 * 1024 - 1 - r65ProbeBytes;
  expect(r65Pad).toBeGreaterThan(0);
  const r65TightSvg = makeTightExternalSvg(r65Pad);
  // Confirm naive `rawSvg + 2 * dataUrlBytes` genuinely exceeds 5 MiB (would fail under old logic!).
  expect(new TextEncoder().encode(r65TightSvg).byteLength + 2 * tightDataUrlLen).toBeGreaterThan(5 * 1024 * 1024);
  for (const fallbackMode of [false, true]) {
    cleanup();
    const r65Err = vi.fn();
    render(
      <StreamingSlide
        page={{
          slide: 1,
          assetsDir: "inline",
          op: {
            op: "slide.svg",
            slide: 1,
            svg: r65TightSvg,
            assets: [{ name: longAssetName, digest: "d-r65-big" }],
          },
        }}
        api={{
          readDrawingAsset: vi.fn(async () => ({
            digest: "d-r65-big",
            base64: tightBBase64,
            contentType: "image/png",
          })),
        }}
        onError={r65Err}
        placeholderOnMissingAsset={fallbackMode}
      />,
    );
    const r65Img = await screen.findByRole("img", { name: "Slide 1" });
    const r65Decoded = decodeURIComponent((r65Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
    const r65Doc = new DOMParser().parseFromString(r65Decoded, "image/svg+xml");
    expect(r65Err).not.toHaveBeenCalled();
    expect(new TextEncoder().encode(r65Decoded).byteLength).toBe(5 * 1024 * 1024 - 1);
    expect(r65Doc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);
    expect((r65Decoded.match(/<feImage\b/g) ?? []).length).toBe(1);
    expect(r65Doc.querySelectorAll("image").length).toBe(1);
  }

  // R65 P2-2 & R66 P2-2: Two repeated external PNGs with `<style>image.b[decoding], #marker + image.b { opacity: 0; }</style>`
  // and an author-authored empty `<defs id="marker"/>`, whose direct-inlined serialized size is
  // literally `5 MiB - 1 B`, MUST restore the original `<image>` attributes (`decoding="async"`) AND
  // preserve the author's `<defs id="marker"/>` so BOTH `image.b[decoding]` and `#marker + image.b` match!
  const makeCssBoundarySvg = (pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><style>image.b[decoding], #marker + image.b { opacity: 0; }</style><rect title='${'"'.repeat(225_000)}' data-pad="${"a".repeat(pad)}" width="10" height="10"/><defs id="marker"/><image class="b" decoding="async" href="${longAssetName}" x="0" y="0" width="100" height="100"/><image class="b" decoding="async" href="${longAssetName}" x="120" y="0" width="100" height="100"/></svg>`;
  const cssProbeDoc = new DOMParser().parseFromString(makeCssBoundarySvg(0), "image/svg+xml");
  for (const el of Array.from(cssProbeDoc.querySelectorAll("image"))) {
    el.setAttribute("href", `data:image/png;base64,${bigBBase64}`);
  }
  const cssProbeBytes = new TextEncoder().encode(new XMLSerializer().serializeToString(cssProbeDoc.documentElement)).byteLength;
  const cssPad = 5 * 1024 * 1024 - 1 - cssProbeBytes;
  expect(cssPad).toBeGreaterThan(0);
  const cssBoundarySvg = makeCssBoundarySvg(cssPad);
  for (const fallbackMode of [false, true]) {
    cleanup();
    const r65CssErr = vi.fn();
    render(
      <StreamingSlide
        page={{
          slide: 1,
          assetsDir: "inline",
          op: {
            op: "slide.svg",
            slide: 1,
            svg: cssBoundarySvg,
            assets: [{ name: longAssetName, digest: "d-r65-css" }],
          },
        }}
        api={{
          readDrawingAsset: vi.fn(async () => ({
            digest: "d-r65-css",
            base64: bigBBase64,
            contentType: "image/png",
          })),
        }}
        onError={r65CssErr}
        placeholderOnMissingAsset={fallbackMode}
      />,
    );
    const r65CssImg = await screen.findByRole("img", { name: "Slide 1" });
    const r65CssDecoded = decodeURIComponent((r65CssImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
    const r65CssDoc = new DOMParser().parseFromString(r65CssDecoded, "image/svg+xml");
    expect(r65CssErr).not.toHaveBeenCalled();
    expect(new TextEncoder().encode(r65CssDecoded).byteLength).toBe(5 * 1024 * 1024 - 1);
    expect(r65CssDoc.querySelectorAll("image.b[decoding]").length).toBe(2);
    expect(r65CssDoc.querySelectorAll("#marker + image.b").length).toBe(1);
    expect(r65CssDoc.querySelectorAll("use.b").length).toBe(0);
  }

  // R67 P2-1: Lossless cleanup (unstyled bulky `title` AND unreferenced empty `<defs/>`) MUST run
  // BEFORE dropping `<feImage>` or valid `<image>` elements, and MUST preserve author `<defs id="marker"/>`!
  cleanup();
  const r67TitleSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>#marker + image.b { opacity: 0; }</style><rect title='${'"'.repeat(600_000)}' width="10" height="10"/><defs id="marker"/><image class="b" href="pic.png" width="10" height="10"/><image class="b" href="pic.png" x="20" width="10" height="10"/></svg>`;
  const r67TitleErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r67TitleSvg, assets: [{ name: "pic.png", digest: "d-r67-pic" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r67-pic", base64: bigBBase64, contentType: "image/png" })) }}
      onError={r67TitleErr}
      placeholderOnMissingAsset
    />,
  );
  const r67TitleImg = await screen.findByRole("img", { name: "Slide 1" });
  const r67TitleDecoded = decodeURIComponent((r67TitleImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r67TitleDoc = new DOMParser().parseFromString(r67TitleDecoded, "image/svg+xml");
  expect(r67TitleErr).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r67TitleDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r67TitleDoc.querySelector("#marker")).not.toBeNull();
  expect(r67TitleDoc.querySelectorAll("image.b").length).toBe(2);
  expect(r67TitleDoc.querySelectorAll("#marker + image.b").length).toBe(1);
  expect(r67TitleDoc.querySelectorAll('[data-missing-asset="true"]').length).toBe(0);

  // Empty unreferenced `<defs/>` causing a 6-byte overflow (with no removable metadata) MUST be
  // removed before `<feImage>` so both `<feImage>` elements stay intact!
  cleanup();
  const makeEmptyDefsSvg = (pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><defs/><defs><filter id="fx1"><feImage href="f.png"/></filter><filter id="fx2"><feImage href="f.png"/></filter></defs><rect width="1" height="1" filter="url(#fx1)"/><text>${"a".repeat(pad)}</text></svg>`;
  const edProbeDoc = new DOMParser().parseFromString(makeEmptyDefsSvg(1), "image/svg+xml");
  for (const el of Array.from(edProbeDoc.querySelectorAll("feImage"))) {
    el.setAttribute("href", `data:image/png;base64,${tightBBase64}`);
  }
  const edProbeBytes = new TextEncoder().encode(new XMLSerializer().serializeToString(edProbeDoc.documentElement)).byteLength;
  const edPad = 1 + (5 * 1024 * 1024 + 6 - edProbeBytes); // 6 bytes over 5 MiB; removing `<defs/>` (-7 bytes) brings it to 5 MiB - 1 B!
  expect(edPad).toBeGreaterThan(0);
  const r67EmptyDefsErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: makeEmptyDefsSvg(edPad), assets: [{ name: "f.png", digest: "d-r67-fx" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r67-fx", base64: tightBBase64, contentType: "image/png" })) }}
      onError={r67EmptyDefsErr}
      placeholderOnMissingAsset
    />,
  );
  const r67EmptyDefsImg = await screen.findByRole("img", { name: "Slide 1" });
  const r67EmptyDefsDecoded = decodeURIComponent((r67EmptyDefsImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  expect(r67EmptyDefsErr).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r67EmptyDefsDecoded).byteLength).toBe(5 * 1024 * 1024 - 1);
  expect((r67EmptyDefsDecoded.match(/<feImage\b/g) ?? []).length).toBe(2);

  // R67 P2-2: Non-type CSS selectors referencing `<image>`-only attributes (e.g. `.b[decoding]`)
  // MUST keep repeated `<image>` elements as `<image>` when fitting within 5 MiB so `.b[decoding]` matches!
  cleanup();
  const nonTypeAttrCssSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>.b[decoding] { opacity: 0; }</style><image class="b" decoding="async" href="t.png" width="10" height="10"/><image class="b" decoding="async" href="t.png" x="20" width="10" height="10"/></svg>`;
  const r67AttrCssErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: nonTypeAttrCssSvg, assets: [{ name: "t.png", digest: "d-r67-tiny" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r67-tiny", base64: tinyPngB64, contentType: "image/png" })) }}
      onError={r67AttrCssErr}
      placeholderOnMissingAsset
    />,
  );
  const r67AttrCssImg = await screen.findByRole("img", { name: "Slide 1" });
  const r67AttrCssDecoded = decodeURIComponent((r67AttrCssImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r67AttrCssDoc = new DOMParser().parseFromString(r67AttrCssDecoded, "image/svg+xml");
  expect(r67AttrCssErr).not.toHaveBeenCalled();
  expect(r67AttrCssDoc.querySelectorAll(".b[decoding]").length).toBe(2);
  expect(r67AttrCssDoc.querySelectorAll("image.b[decoding]").length).toBe(2);
  expect(r67AttrCssDoc.querySelectorAll("use").length).toBe(0);

  // R68 P2-1: Empty `<defs/>` referenced by CSS (`defs + rect`) MUST NOT be deleted as lossless
  // cleanup even on a 6-byte overflow — preserve `defs + rect` matching!
  cleanup();
  const makeCssDefsSvg = (pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><style>defs + rect { opacity: 0; }</style><defs/><rect width="1" height="1"/><defs><filter id="fx1"><feImage href="f.png"/></filter><filter id="fx2"><feImage href="f.png"/></filter></defs><text>${"a".repeat(pad)}</text></svg>`;
  const cssDefsProbe = new DOMParser().parseFromString(makeCssDefsSvg(1), "image/svg+xml");
  for (const el of Array.from(cssDefsProbe.querySelectorAll("feImage"))) {
    el.setAttribute("href", `data:image/png;base64,${tightBBase64}`);
  }
  const cssDefsProbeBytes = new TextEncoder().encode(new XMLSerializer().serializeToString(cssDefsProbe.documentElement)).byteLength;
  const cssDefsPad = 1 + (5 * 1024 * 1024 + 6 - cssDefsProbeBytes);
  expect(cssDefsPad).toBeGreaterThan(0);
  const r68DefsCssErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: makeCssDefsSvg(cssDefsPad), assets: [{ name: "f.png", digest: "d-r68-fx" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r68-fx", base64: tightBBase64, contentType: "image/png" })) }}
      onError={r68DefsCssErr}
      placeholderOnMissingAsset
    />,
  );
  const r68DefsCssImg = await screen.findByRole("img", { name: "Slide 1" });
  const r68DefsCssDecoded = decodeURIComponent((r68DefsCssImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r68DefsCssDoc = new DOMParser().parseFromString(r68DefsCssDecoded, "image/svg+xml");
  expect(r68DefsCssErr).not.toHaveBeenCalled();
  expect(new TextEncoder().encode(r68DefsCssDecoded).byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(r68DefsCssDoc.querySelectorAll("defs + rect").length).toBe(1);

  // R68 P2-2: (a) `.b[href="pic.png"]` keeps matching after external `href` is embedded as `data:`
  // via `[data-odx-orig-href="pic.png"]` mirroring, and (b) `.b:not(use)` preserves direct `<image>`!
  cleanup();
  const r68HrefAndNotUseSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>@media all { .b[href="pic.png"] { opacity: 0; } .b:not(use) { stroke: red; } }</style><image class="b" href="pic.png" width="10" height="10"/><image class="b" href="pic.png" x="20" width="10" height="10"/></svg>`;
  const r68CssErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r68HrefAndNotUseSvg, assets: [{ name: "pic.png", digest: "d-r68-pic" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r68-pic", base64: tinyPngB64, contentType: "image/png" })) }}
      onError={r68CssErr}
      placeholderOnMissingAsset
    />,
  );
  const r68CssImg = await screen.findByRole("img", { name: "Slide 1" });
  const r68CssDecoded = decodeURIComponent((r68CssImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length));
  const r68CssDoc = new DOMParser().parseFromString(r68CssDecoded, "image/svg+xml");
  expect(r68CssErr).not.toHaveBeenCalled();
  expect(r68CssDoc.querySelector("style")?.textContent).toContain('.b[data-odx-orig-href="pic.png"]');
  expect(r68CssDoc.querySelectorAll('.b[data-odx-orig-href="pic.png"]').length).toBe(2);
  expect(r68CssDoc.querySelectorAll(".b:not(use)").length).toBe(2);
  expect(r68CssDoc.querySelectorAll("use").length).toBe(0);

  // R69 P2-1: (a) `<rect/><defs/><rect/>` with `rect + rect` MUST NOT drop `<defs/>` (would falsely
  // turn `rect + rect` from 0 matches into 1!), and (b) `<defs>` group pruning under overflow MUST
  // still preserve author `<defs/>` when `defs + rect` depends on it!
  cleanup();
  const makeAdjSiblingSvg = (pad: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><style>rect + rect { opacity: 0; }</style><rect width="1" height="1"/><defs/><rect width="1" height="1"/><defs><filter id="fx1"><feImage href="f.png"/></filter><filter id="fx2"><feImage href="f.png"/></filter></defs><text>${"a".repeat(pad)}</text></svg>`;
  const adjProbe = new DOMParser().parseFromString(makeAdjSiblingSvg(1), "image/svg+xml");
  for (const el of Array.from(adjProbe.querySelectorAll("feImage"))) {
    el.setAttribute("href", `data:image/png;base64,${tightBBase64}`);
  }
  const adjPad = 1 + (5 * 1024 * 1024 + 6 - new TextEncoder().encode(new XMLSerializer().serializeToString(adjProbe.documentElement)).byteLength);
  expect(adjPad).toBeGreaterThan(0);
  const r69AdjErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: makeAdjSiblingSvg(adjPad), assets: [{ name: "f.png", digest: "d-r69-adj" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r69-adj", base64: tightBBase64, contentType: "image/png" })) }}
      onError={r69AdjErr}
      placeholderOnMissingAsset
    />,
  );
  const r69AdjImg = await screen.findByRole("img", { name: "Slide 1" });
  const r69AdjDoc = new DOMParser().parseFromString(
    decodeURIComponent((r69AdjImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r69AdjErr).not.toHaveBeenCalled();
  expect(r69AdjDoc.querySelectorAll("rect + rect").length).toBe(0);

  cleanup();
  const r69PruneDefsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>defs + rect { opacity: 0; }</style><defs/><rect id='${'"'.repeat(700_000)}' width="10" height="10"/><image href="pic.png" width="10" height="10"/><image href="pic.png" x="20" width="10" height="10"/></svg>`;
  const r69PruneErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r69PruneDefsSvg, assets: [{ name: "pic.png", digest: "d-r69-prune" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r69-prune", base64: tightBBase64, contentType: "image/png" })) }}
      onError={r69PruneErr}
      placeholderOnMissingAsset
    />,
  );
  const r69PruneImg = await screen.findByRole("img", { name: "Slide 1" });
  const r69PruneDoc = new DOMParser().parseFromString(
    decodeURIComponent((r69PruneImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r69PruneErr).not.toHaveBeenCalled();
  expect(r69PruneDoc.querySelectorAll("defs + rect").length).toBe(1);

  // R69 P2-2: (a) CSS hex-escaped `[\68 ref="pic.png"]` MUST rewrite cleanly without splitting at
  // the hex-escape trailing space, and (b) `image[href]` MUST still match inline `data:` `<image>`!
  cleanup();
  const r69EscHrefSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>.ext[\\68 ref="pic.png"] { opacity: 0; } image[href] { stroke: blue; }</style><image class="ext" href="pic.png" width="10" height="10"/><image class="inl" href="data:image/png;base64,${tinyPngB64}" x="20" width="10" height="10"/></svg>`;
  const r69EscErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r69EscHrefSvg, assets: [{ name: "pic.png", digest: "d-r69-esc" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r69-esc", base64: tinyPngB64, contentType: "image/png" })) }}
      onError={r69EscErr}
      placeholderOnMissingAsset
    />,
  );
  const r69EscImg = await screen.findByRole("img", { name: "Slide 1" });
  const r69EscDoc = new DOMParser().parseFromString(
    decodeURIComponent((r69EscImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r69EscErr).not.toHaveBeenCalled();
  expect(r69EscDoc.querySelector("style")?.textContent).toContain('.ext[data-odx-orig-href="pic.png"]');
  expect(r69EscDoc.querySelector("style")?.textContent).toContain("image[href]");
  expect(r69EscDoc.querySelectorAll('.ext[href="pic.png"]:not([data-odx-orig-href]), .ext[data-odx-orig-href="pic.png"]').length).toBe(1);
  expect(r69EscDoc.querySelectorAll("image[href]").length).toBe(2);
});

it("R70 P2: preserves empty <defs/> CSS matching on dedup and separates href vs xlink:href without truncating inline data URLs", async () => {
  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  // Build valid CRC32-checked PNGs (for >5 MiB forced dedup test and >256-char inline PNG test)
  const makePaddedPngB64 = (payloadBytes: number) => {
    const base = Buffer.from(tinyPngB64, "base64");
    const iend = base.subarray(base.length - 12);
    const typeBuf = Buffer.from("tEXt");
    const body = Buffer.concat([Buffer.from("Note\0"), Buffer.alloc(payloadBytes, 0x41)]);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(body.length, 0);
    let c = 0xffffffff;
    for (const chunkPart of [typeBuf, body]) {
      for (let i = 0; i < chunkPart.length; i += 1) {
        c ^= chunkPart[i];
        for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([base.subarray(0, base.length - 12), lenBuf, typeBuf, body, crcBuf, iend]).toString("base64");
  };
  const mediumInlinePngB64 = makePaddedPngB64(300);
  const largeExternalPngB64 = makePaddedPngB64(1_450_000);

  // R70 P2-1 (under 5 MiB): Deduplicating repeated images MUST NOT insert nodes into an author's
  // empty `<defs/>` when `defs:empty + rect` depends on `<defs/>` remaining empty!
  const r70DefsEmptySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>defs:empty + rect { fill: red; }</style><defs/><rect width="10" height="10"/><image href="pic.png" width="10" height="10"/><image href="pic.png" x="20" width="10" height="10"/></svg>`;
  const r70DefsEmptyErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r70DefsEmptySvg, assets: [{ name: "pic.png", digest: "d-r70-empty" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r70-empty", base64: mediumInlinePngB64, contentType: "image/png" })) }}
      onError={r70DefsEmptyErr}
      placeholderOnMissingAsset
    />,
  );
  const r70DefsEmptyImg = await screen.findByRole("img", { name: "Slide 1" });
  const r70DefsEmptyDoc = new DOMParser().parseFromString(
    decodeURIComponent((r70DefsEmptyImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r70DefsEmptyErr).not.toHaveBeenCalled();
  expect(r70DefsEmptyDoc.querySelectorAll("defs:empty + rect").length).toBe(1);
  expect(r70DefsEmptyDoc.querySelectorAll("defs").length).toBe(1);

  // R70 P2-1 (over 5 MiB): Even when repeated large images MUST deduplicate into `<defs>`,
  // `ensureDefs()` skips the author's empty `<defs/>` and appends a separate `<defs>` at the end
  // so `defs:empty + rect` STILL matches `1`!
  cleanup();
  const r70Over5mDefsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>defs:empty + rect { fill: red; }</style><defs/><rect width="10" height="10"/><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r70Over5mErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r70Over5mDefsSvg, assets: [{ name: "big.png", digest: "d-r70-big" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r70-big", base64: largeExternalPngB64, contentType: "image/png" })) }}
      onError={r70Over5mErr}
      placeholderOnMissingAsset
    />,
  );
  const r70Over5mImg = await screen.findByRole("img", { name: "Slide 1" });
  const r70Over5mDoc = new DOMParser().parseFromString(
    decodeURIComponent((r70Over5mImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r70Over5mErr).not.toHaveBeenCalled();
  expect(r70Over5mDoc.querySelectorAll("svg > use").length).toBe(3);
  expect(r70Over5mDoc.querySelectorAll("defs:empty + rect").length).toBe(1);

  // R70 P2-2: (a) Plain `href` and `xlink:href` stay namespace-separated (`image[href]` MUST NOT
  // falsely match `xlink:href`-only `<image>`), and (b) valid inline `data:` PNGs longer than 256
  // chars keep their full untruncated `href` so suffix selectors `[href$="..."]` keep matching!
  cleanup();
  const longValidPngDataUrl = `data:image/png;base64,${mediumInlinePngB64}`;
  expect(longValidPngDataUrl.length).toBeGreaterThan(256);
  const longSuffix = longValidPngDataUrl.slice(-16);
  const r70HrefNsSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><style>image[href] { opacity: 1; } image[href$="${longSuffix}"] { stroke: green; } .ext[\\68 ref="pic.png"] { opacity: 0.5; } .xl[xlink\\:href="x.png"] { opacity: 0.25; } image:not([href="pic.png"]) { stroke-width: 2; }</style><image class="ext" href="pic.png" width="10" height="10"/><image class="xl" xlink:href="x.png" x="15" width="10" height="10"/><image class="inl" href="${longValidPngDataUrl}" x="30" width="10" height="10"/></svg>`;
  const r70HrefNsErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: {
          op: "slide.svg",
          slide: 1,
          svg: r70HrefNsSvg,
          assets: [
            { name: "pic.png", digest: "d-r70-plain" },
            { name: "x.png", digest: "d-r70-xlink" },
          ],
        },
      }}
      api={{
        readDrawingAsset: vi.fn(async (_dir, digest) => ({
          digest,
          base64: digest === "d-r70-plain" ? mediumInlinePngB64 : tinyPngB64,
          contentType: "image/png",
        })),
      }}
      onError={r70HrefNsErr}
      placeholderOnMissingAsset
    />,
  );
  const r70HrefNsImg = await screen.findByRole("img", { name: "Slide 1" });
  const r70HrefNsDoc = new DOMParser().parseFromString(
    decodeURIComponent((r70HrefNsImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r70HrefNsErr).not.toHaveBeenCalled();
  // Plain `image[href]` matches ONLY `.ext` + `.inl` (2), NEVER `.xl` (xlink:href-only)!
  expect(r70HrefNsDoc.querySelectorAll("image[href]").length).toBe(2);
  expect(r70HrefNsDoc.querySelector(".xl")?.hasAttribute("href")).toBe(false);
  expect(r70HrefNsDoc.querySelector(".xl")?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toMatch(/^data:image\/png;base64,/);
  // Every rewritten rule selector in `<style>` matches the exact intended element set!
  const r70StyleRules = Array.from((r70HrefNsDoc.querySelector("style")?.textContent ?? "").matchAll(/([^{}]+)\{/g)).map(m => m[1].trim());
  expect(r70StyleRules).toHaveLength(5);
  expect(Array.from(r70HrefNsDoc.querySelectorAll(r70StyleRules[0])).map(el => el.getAttribute("class"))).toEqual(["ext", "inl"]);
  // Even though `.ext` was ALSO embedded with the exact same `mediumInlinePngB64` ending in `longSuffix`,
  // `image[href$="<longSuffix>"]` matches ONLY `.inl` (not `.ext` whose original href was `pic.png`)!
  expect(Array.from(r70HrefNsDoc.querySelectorAll(r70StyleRules[1])).map(el => el.getAttribute("class"))).toEqual(["inl"]);
  expect(Array.from(r70HrefNsDoc.querySelectorAll(r70StyleRules[2])).map(el => el.getAttribute("class"))).toEqual(["ext"]);
  expect(Array.from(r70HrefNsDoc.querySelectorAll(r70StyleRules[3])).map(el => el.getAttribute("class"))).toEqual(["xl"]);
  expect(Array.from(r70HrefNsDoc.querySelectorAll(r70StyleRules[4])).map(el => el.getAttribute("class"))).toEqual(["xl", "inl"]);

  // R71 P2-1: Forced >5 MiB dedup MUST preserve BOTH `defs:empty + rect`, `svg > :first-child`,
  // AND `svg > rect:last-child` (tail `<rect>` must remain `:last-child`)!
  cleanup();
  const r71LastChildSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>svg > :first-child { opacity: 1; } defs:empty + rect { fill: red; } svg > rect:last-child { opacity: 0; }</style><defs/><rect class="head" width="10" height="10"/><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/><rect class="tail" width="10" height="10"/></svg>`;
  const r71LastChildErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r71LastChildSvg, assets: [{ name: "big.png", digest: "d-r71-big" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r71-big", base64: largeExternalPngB64, contentType: "image/png" })) }}
      onError={r71LastChildErr}
      placeholderOnMissingAsset
    />,
  );
  const r71LastChildImg = await screen.findByRole("img", { name: "Slide 1" });
  const r71LastChildDoc = new DOMParser().parseFromString(
    decodeURIComponent((r71LastChildImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r71LastChildErr).not.toHaveBeenCalled();
  expect(r71LastChildDoc.querySelectorAll("svg > use").length).toBe(3);
  expect(r71LastChildDoc.querySelectorAll("svg > :first-child").length).toBe(1);
  expect(r71LastChildDoc.querySelector("svg > :first-child")?.localName).toBe("style");
  expect(r71LastChildDoc.querySelectorAll("defs:empty + rect").length).toBe(1);
  expect(r71LastChildDoc.querySelectorAll("svg > rect:last-child").length).toBe(1);
  expect(r71LastChildDoc.querySelector("svg > rect:last-child")?.getAttribute("class")).toBe("tail");

  // R71 P2-2 & P2-3: (a) Dual-attribute `<image href="pic.png" xlink:href="x.png">` AND dual inline
  // `xlink:href="data:..."` keep matching `image[xlink\:href="x.png"]` / `image[xlink\:href$="..."]`
  // even after `normalizePreviewSvg` strips active shadowed `xlink:href`; (b) nested `:is([href$="..."])`
  // / `:where([href$="..."])` still excludes rewritten external images sharing the same PNG!
  cleanup();
  const r71DualAndIsSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><style>image[xlink\\:href="x.png"] { opacity: 0.3; } image[xlink\\:href$="${longSuffix}"] { opacity: 0.4; } image:is([href$="${longSuffix}"]) { stroke: green; } image:where(.missing, [href$="${longSuffix}"]) { stroke-width: 3; }</style><image class="dual-ext" href="pic.png" xlink:href="x.png" width="10" height="10"/><image class="dual-inl" href="pic.png" xlink:href="${longValidPngDataUrl}" x="15" width="10" height="10"/><image class="inl" href="${longValidPngDataUrl}" x="30" width="10" height="10"/></svg>`;
  const r71DualErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r71DualAndIsSvg, assets: [{ name: "pic.png", digest: "d-r71-plain" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r71-plain", base64: mediumInlinePngB64, contentType: "image/png" })) }}
      onError={r71DualErr}
      placeholderOnMissingAsset
    />,
  );
  const r71DualImg = await screen.findByRole("img", { name: "Slide 1" });
  const r71DualDoc = new DOMParser().parseFromString(
    decodeURIComponent((r71DualImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r71DualErr).not.toHaveBeenCalled();
  // Active shadowed `xlink:href` was removed for security, while passive mirror preserves CSS matching.
  expect(r71DualDoc.querySelector(".dual-ext")?.hasAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe(false);
  expect(r71DualDoc.querySelector(".dual-inl")?.hasAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe(false);
  const r71Rules = Array.from((r71DualDoc.querySelector("style")?.textContent ?? "").matchAll(/([^{}]+)\{/g)).map(m => m[1].trim());
  expect(r71Rules).toHaveLength(4);
  expect(Array.from(r71DualDoc.querySelectorAll(r71Rules[0])).map(el => el.getAttribute("class"))).toEqual(["dual-ext"]);
  expect(Array.from(r71DualDoc.querySelectorAll(r71Rules[1])).map(el => el.getAttribute("class"))).toEqual(["dual-inl"]);
  expect(Array.from(r71DualDoc.querySelectorAll(r71Rules[2])).map(el => el.getAttribute("class"))).toEqual(["inl"]);
  expect(Array.from(r71DualDoc.querySelectorAll(r71Rules[3])).map(el => el.getAttribute("class"))).toEqual(["inl"]);

  // R72 P2-3: Lifting `:is(image[href="pic.png"])` after a compound prefix MUST merge type selectors
  // cleanly (`image:is(image[href="pic.png"])` -> 1, `.card:is(image[href="pic.png"])` -> 1,
  // `rect:is(image[href="pic.png"])` -> 0), never producing malformed `imageimage[...]`!
  cleanup();
  const r72TypeMergeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>image:is(image[href="pic.png"]) { opacity: 0.3; } .card:is(image[href="pic.png"]) { stroke: red; } rect:is(image[href="pic.png"]) { opacity: 0.1; }</style><image class="card" href="pic.png" width="10" height="10"/></svg>`;
  const r72TypeMergeErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r72TypeMergeSvg, assets: [{ name: "pic.png", digest: "d-r72-merge" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r72-merge", base64: mediumInlinePngB64, contentType: "image/png" })) }}
      onError={r72TypeMergeErr}
      placeholderOnMissingAsset
    />,
  );
  const r72TypeMergeImg = await screen.findByRole("img", { name: "Slide 1" });
  const r72TypeMergeDoc = new DOMParser().parseFromString(
    decodeURIComponent((r72TypeMergeImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r72TypeMergeErr).not.toHaveBeenCalled();
  const r72MergeRules = Array.from((r72TypeMergeDoc.querySelector("style")?.textContent ?? "").matchAll(/([^{}]+)\{/g)).map(m => m[1].trim());
  expect(r72MergeRules).toHaveLength(3);
  expect(r72MergeRules[0]).not.toContain("imageimage");
  expect(r72TypeMergeDoc.querySelectorAll(r72MergeRules[0]).length).toBe(1);
  expect(r72TypeMergeDoc.querySelectorAll(r72MergeRules[1]).length).toBe(1);
  expect(r72TypeMergeDoc.querySelectorAll(r72MergeRules[2]).length).toBe(0);

  // R72 P2-4: Forced >5 MiB dedup with 27 adjacent `<rect/>` elements before 3 repeated large images
  // MUST scan past the first 24 children and insert `<defs>` after the 27th `<rect/>` so BOTH
  // `svg > rect:first-child` (1) and `rect + rect` (26) stay intact!
  cleanup();
  const rects27 = Array.from({ length: 27 }, (_, idx) => `<rect class="r${idx}" width="1" height="1"/>`).join("");
  const r72ManyChildrenSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${rects27}<style>svg > rect:first-child { opacity: 0.5; } rect + rect { fill: blue; }</style><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r72ManyErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r72ManyChildrenSvg, assets: [{ name: "big.png", digest: "d-r72-big" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r72-big", base64: largeExternalPngB64, contentType: "image/png" })) }}
      onError={r72ManyErr}
      placeholderOnMissingAsset
    />,
  );
  const r72ManyImg = await screen.findByRole("img", { name: "Slide 1" });
  const r72ManyDoc = new DOMParser().parseFromString(
    decodeURIComponent((r72ManyImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r72ManyErr).not.toHaveBeenCalled();
  expect(r72ManyDoc.querySelectorAll("svg > use").length).toBe(3);
  expect(r72ManyDoc.querySelectorAll("svg > rect:first-child").length).toBe(1);
  expect(r72ManyDoc.querySelectorAll("rect + rect").length).toBe(26);

  // R73 P2-2: Complex `:is()` ancestor chains (`g > :is(svg image[href="pic.png"])`) keep matching
  // (never flattened into `g > svg image[...]`), AND `:where([href="pic.png"])` stays wrapped in
  // `:where(...)` so zero specificity is preserved!
  cleanup();
  const r73IsWhereSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>g > :is(svg image[href="pic.png"]) { opacity: 0.3; } :where([href="pic.png"]) { stroke: red; }</style><g><image class="card" href="pic.png" width="10" height="10"/></g></svg>`;
  const r73IsWhereErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r73IsWhereSvg, assets: [{ name: "pic.png", digest: "d-r73-is" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r73-is", base64: mediumInlinePngB64, contentType: "image/png" })) }}
      onError={r73IsWhereErr}
      placeholderOnMissingAsset
    />,
  );
  const r73IsWhereImg = await screen.findByRole("img", { name: "Slide 1" });
  const r73IsWhereDoc = new DOMParser().parseFromString(
    decodeURIComponent((r73IsWhereImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r73IsWhereErr).not.toHaveBeenCalled();
  const r73Rules = Array.from((r73IsWhereDoc.querySelector("style")?.textContent ?? "").matchAll(/([^{}]+)\{/g)).map(m => m[1].trim());
  expect(r73Rules).toHaveLength(2);
  expect(r73IsWhereDoc.querySelectorAll(r73Rules[0]).length).toBe(1);
  expect(r73Rules[1]).toContain(":where(");
  expect(r73Rules[1]).not.toMatch(/(?:^|,)\s*\[/);
  expect(r73IsWhereDoc.querySelectorAll(r73Rules[1]).length).toBe(1);

  // R73 P2-3: Forced >5 MiB dedup MUST NOT mutate an existing non-empty author `<defs>` when
  // `defs > linearGradient:only-child stop` depends on `<linearGradient>` staying `:only-child`!
  cleanup();
  const r73OnlyChildDefsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>defs > linearGradient:only-child stop { stop-opacity: 0.5; }</style><defs><linearGradient id="g1"><stop offset="0%" stop-color="#f00"/></linearGradient></defs><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r73OnlyChildErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r73OnlyChildDefsSvg, assets: [{ name: "big.png", digest: "d-r73-only" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r73-only", base64: largeExternalPngB64, contentType: "image/png" })) }}
      onError={r73OnlyChildErr}
      placeholderOnMissingAsset
    />,
  );
  const r73OnlyChildImg = await screen.findByRole("img", { name: "Slide 1" });
  const r73OnlyChildDoc = new DOMParser().parseFromString(
    decodeURIComponent((r73OnlyChildImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r73OnlyChildErr).not.toHaveBeenCalled();
  expect(r73OnlyChildDoc.querySelectorAll("svg > use").length).toBe(3);
  expect(r73OnlyChildDoc.querySelectorAll("defs > linearGradient:only-child stop").length).toBe(1);

  // R73 P2-4: Even when 650 shapes + 2 positional selectors have NO zero-regression `<defs>` slot,
  // `ensureDefs()` MUST cap total `querySelectorAll` probe work to O(1) (`<= 80` calls, not 1,300+)!
  cleanup();
  const rects650 = Array.from({ length: 650 }, (_, idx) => `<rect class="s${idx}" width="1" height="1"/>`).join("");
  const r73BoundedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>svg > :nth-child(2) { opacity: 0.5; } svg > :nth-last-child(2) { fill: green; }</style>${rects650}<text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r73BoundedErr = vi.fn();
  const origDocQsa = Document.prototype.querySelectorAll;
  let probeQsaCalls = 0;
  const qsaSpy = vi.spyOn(Document.prototype, "querySelectorAll").mockImplementation(function (this: Document, selector: string) {
    if (selector.includes("nth-child") || selector.includes("nth-last-child")) {
      probeQsaCalls += 1;
    }
    return origDocQsa.call(this, selector);
  });
  try {
    render(
      <StreamingSlide
        page={{
          slide: 1,
          assetsDir: "inline",
          op: { op: "slide.svg", slide: 1, svg: r73BoundedSvg, assets: [{ name: "big.png", digest: "d-r73-650" }] },
        }}
        api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r73-650", base64: largeExternalPngB64, contentType: "image/png" })) }}
        onError={r73BoundedErr}
        placeholderOnMissingAsset
      />,
    );
    await screen.findByRole("img", { name: "Slide 1" });
    expect(r73BoundedErr).not.toHaveBeenCalled();
    expect(probeQsaCalls).toBeGreaterThan(0);
    expect(probeQsaCalls).toBeLessThanOrEqual(64);
  } finally {
    qsaSpy.mockRestore();
  }

  // R74 P2-2 & P2-3: (a) `:is(#sentinel, [href="pic.png"])` keeps `#sentinel` in EVERY rewritten
  // `:is(...)` branch so ID specificity is preserved; (b) `:is(image.special[href="pic.png"] + rect)`
  // preserves `image.special` on BOTH branches and matches ONLY `wanted` (never `unwanted`)!
  cleanup();
  const r74IsSpecAndHeadSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>:is(#sentinel, [href="pic.png"]) { opacity: 0.5; } :is(image.special[href="pic.png"] + rect) { fill: green; }</style><image class="special" href="pic.png" width="10" height="10"/><rect id="wanted" width="10" height="10"/><image href="pic.png" x="20" width="10" height="10"/><rect id="unwanted" width="10" height="10"/></svg>`;
  const r74IsErr = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r74IsSpecAndHeadSvg, assets: [{ name: "pic.png", digest: "d-r74-is" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r74-is", base64: mediumInlinePngB64, contentType: "image/png" })) }}
      onError={r74IsErr}
      placeholderOnMissingAsset
    />,
  );
  const r74IsImg = await screen.findByRole("img", { name: "Slide 1" });
  const r74IsDoc = new DOMParser().parseFromString(
    decodeURIComponent((r74IsImg.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r74IsErr).not.toHaveBeenCalled();
  const r74Rules = Array.from((r74IsDoc.querySelector("style")?.textContent ?? "").matchAll(/([^{}]+)\{/g)).map(m => m[1].trim());
  expect(r74Rules).toHaveLength(2);
  // Every `:is(...)` branch of rule 0 retains `#sentinel` for identical (1,0,0) specificity!
  const rule0IsCalls = r74Rules[0].match(/:is\([^)]*\)/g) ?? [];
  expect(rule0IsCalls.length).toBeGreaterThanOrEqual(1);
  for (const call of rule0IsCalls) {
    expect(call).toContain("#sentinel");
  }
  expect(r74IsDoc.querySelectorAll(r74Rules[0]).length).toBe(2);
  // Rule 1 matches ONLY `wanted` (never `unwanted`)!
  expect(Array.from(r74IsDoc.querySelectorAll(r74Rules[1])).map(el => el.id)).toEqual(["wanted"]);

  // R74 P2-4: Probe nodes for `<defs>` reuse MUST match real `<image>` + `<symbol>` child count
  // so `defs > linearGradient:nth-last-child(3) stop` stays `0` instead of flipping to `1`!
  cleanup();
  const r74NthLast3Svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>defs > linearGradient:nth-last-child(3) stop { stop-opacity: 0.1; }</style><defs><linearGradient id="g1"><stop offset="0%" stop-color="#f00"/></linearGradient></defs><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r74NthLast3Err = vi.fn();
  render(
    <StreamingSlide
      page={{
        slide: 1,
        assetsDir: "inline",
        op: { op: "slide.svg", slide: 1, svg: r74NthLast3Svg, assets: [{ name: "big.png", digest: "d-r74-nth3" }] },
      }}
      api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r74-nth3", base64: largeExternalPngB64, contentType: "image/png" })) }}
      onError={r74NthLast3Err}
      placeholderOnMissingAsset
    />,
  );
  const r74NthLast3Img = await screen.findByRole("img", { name: "Slide 1" });
  const r74NthLast3Doc = new DOMParser().parseFromString(
    decodeURIComponent((r74NthLast3Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
    "image/svg+xml",
  );
  expect(r74NthLast3Err).not.toHaveBeenCalled();
  expect(r74NthLast3Doc.querySelectorAll("svg > use").length).toBe(3);
  expect(r74NthLast3Doc.querySelectorAll("defs > linearGradient:nth-last-child(3) stop").length).toBe(0);

  // R74 P2-5: 65 distinct structure rules MUST NOT exhaust queryBudget during baselines and skip
  // anchor scoring — total queries (baselines + probes) stay <= 64 AND `svg > rect:nth-child(2)`
  // stays `1` by placing `<defs>` at the safe tail slot!
  cleanup();
  const rules65 = [
    "svg > rect:nth-child(2) { fill: green; }",
    ...Array.from({ length: 64 }, (_, k) => `svg > .p${k}:nth-child(${k + 3}) { opacity: 0.9; }`),
  ].join(" ");
  const r74Rules65Svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>${rules65}</style><rect class="target" width="10" height="10"/><text>${"a".repeat(200_000)}</text><image href="big.png" width="10" height="10"/><image href="big.png" x="20" width="10" height="10"/><image href="big.png" x="40" width="10" height="10"/></svg>`;
  const r74Rules65Err = vi.fn();
  let rules65QsaCalls = 0;
  const qsaSpy65 = vi.spyOn(Document.prototype, "querySelectorAll").mockImplementation(function (this: Document, selector: string) {
    if (selector.includes("nth-child")) rules65QsaCalls += 1;
    return origDocQsa.call(this, selector);
  });
  try {
    render(
      <StreamingSlide
        page={{
          slide: 1,
          assetsDir: "inline",
          op: { op: "slide.svg", slide: 1, svg: r74Rules65Svg, assets: [{ name: "big.png", digest: "d-r74-65" }] },
        }}
        api={{ readDrawingAsset: vi.fn(async () => ({ digest: "d-r74-65", base64: largeExternalPngB64, contentType: "image/png" })) }}
        onError={r74Rules65Err}
        placeholderOnMissingAsset
      />,
    );
    const r74Rules65Img = await screen.findByRole("img", { name: "Slide 1" });
    const r74Rules65Doc = new DOMParser().parseFromString(
      decodeURIComponent((r74Rules65Img.getAttribute("src") ?? "").slice("data:image/svg+xml;charset=utf-8,".length)),
      "image/svg+xml",
    );
    expect(r74Rules65Err).not.toHaveBeenCalled();
    expect(rules65QsaCalls).toBeGreaterThan(0);
    expect(rules65QsaCalls).toBeLessThanOrEqual(64);
    expect(r74Rules65Doc.querySelectorAll("svg > rect:nth-child(2)").length).toBe(1);
  } finally {
    qsaSpy65.mockRestore();
  }
});
