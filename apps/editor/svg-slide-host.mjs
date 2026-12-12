import {
  decodeStrictBase64,
  maxPresentationPreviewAssetBytes,
  maxPresentationPreviewAssetCount,
  maxPresentationPreviewImagePixels,
  maxPresentationPreviewImageRefs,
  maxPresentationPreviewSlidePixels,
  maxPresentationPreviewSlides,
  maxPresentationPreviewSvgBytes,
  normalizePreviewSvg,
  validateDataImageUrl,
  validateEncodedImage,
  validateSvgInlineImages,
} from "../../packages/contracts/src/preview-image-validator.mjs";

export const EMBEDDED_SVG_SLIDE_HOST_KEY = "__presentationSvgSlide";

const MAX_LIVE_STAGE_SLIDES = maxPresentationPreviewSlides;
const MAX_SLIDE_OBJECTS = 250;
const MAX_SVG_TAGS = 1500;
const MAX_IMAGE_REFS = maxPresentationPreviewImageRefs;
const MAX_DECODED_IMAGE_BYTES = 3 * 1024 * 1024 + 65_536;
const DECODE_PREFLIGHT_TIMEOUT_MS = 2_000;
const FIXED_CHUNK_SIZE = 3;
const FIXED_BEAT_MS = 75;
const WHOLE_SLIDE_ATTENTION = Object.freeze({ left: 9, top: 9, width: 942, height: 522, wholeSlide: true });
const ATTENTION_SLIDE_WIDTH = 960;
const ATTENTION_SLIDE_HEIGHT = 540;
const ATTENTION_PADDING_PT = 4;
const PARTIAL_ERROR_ALLOWLIST = new Set(["image.missing-asset"]);
const KNOWN_LIVE_STAGE_ERROR_CODES = new Set([
  "LIVE_STAGE_UNSUPPORTED",
  "LIVE_STAGE_SESSION_CLOSED",
  "LIVE_STAGE_QUOTA_EXCEEDED",
  "LIVE_STAGE_TIMEOUT",
  "LIVE_STAGE_SLIDE_ERROR",
  "LIVE_STAGE_CANCELLED",
]);
const UTF8_ENCODER = new TextEncoder();

function liveStageError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function isAbortLikeError(error) {
  return Boolean(error && typeof error === "object" && error.name === "AbortError");
}

function classifySlideHostError(error, signal, fallbackMessage = "Failed to process slide") {
  if (signal?.aborted || isAbortLikeError(error)) {
    return abortError();
  }
  if (typeof error?.code === "string" && KNOWN_LIVE_STAGE_ERROR_CODES.has(error.code)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error ?? fallbackMessage);
  for (const knownCode of KNOWN_LIVE_STAGE_ERROR_CODES) {
    if (message.startsWith(`${knownCode}:`)) {
      return liveStageError(knownCode, message.slice(knownCode.length + 1).trim() || fallbackMessage);
    }
  }
  return liveStageError("LIVE_STAGE_SLIDE_ERROR", message);
}

async function defaultDecodeImagePreflight(bytes, mimeType, signal, timeoutMs = DECODE_PREFLIGHT_TIMEOUT_MS) {
  if (typeof globalThis.createImageBitmap !== "function" || typeof Blob !== "function") {
    return undefined;
  }
  if (signal?.aborted) throw abortError();
  const blob = new Blob([bytes], { type: mimeType });
  let timer;
  let onAbort;
  let racedOut = false;
  const decodePromise = Promise.resolve().then(() => globalThis.createImageBitmap(blob));
  // Ensure any late-resolving ImageBitmap after timeout or abort is explicitly closed so GPU/bitmap memory never leaks.
  void decodePromise.then(
    bitmap => {
      if (racedOut && typeof bitmap?.close === "function") bitmap.close();
    },
    () => {},
  );
  try {
    const bitmap = await Promise.race([
      decodePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          racedOut = true;
          reject(liveStageError("LIVE_STAGE_SLIDE_ERROR", "Slide image decode preflight timed out"));
        }, timeoutMs);
        onAbort = () => {
          racedOut = true;
          reject(abortError());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    try {
      const width = Number(bitmap?.width ?? 0);
      const height = Number(bitmap?.height ?? 0);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Decoded slide image has invalid dimensions");
      }
      return { width, height };
    } finally {
      if (typeof bitmap?.close === "function") bitmap.close();
    }
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function preflightDecodeCheckedImages(checkedCache, { decodeImage = defaultDecodeImagePreflight, decodeTimeoutMs, signal } = {}) {
  if (!checkedCache || checkedCache.size === 0 || typeof decodeImage !== "function") return;
  let decodedTotalPixels = 0;
  for (const [rawData, checked] of checkedCache.entries()) {
    if (signal?.aborted) throw abortError();
    if (!checked?.ok) continue;
    const base64 = /^data:/i.test(rawData) ? rawData.slice(rawData.indexOf(",") + 1) : rawData;
    const bytes = decodeStrictBase64(base64);
    if (!bytes) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Slide image payload could not be decoded");
    }
    let decoded;
    try {
      decoded = await decodeImage(bytes, checked.mimeType, signal, decodeTimeoutMs);
    } catch (error) {
      throw classifySlideHostError(error, signal, "Slide image failed decode preflight");
    }
    if (!decoded) continue;
    const pixels = decoded.width * decoded.height;
    if (pixels <= 0 || pixels > maxPresentationPreviewImagePixels) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Decoded slide image exceeds pixel limit");
    }
    decodedTotalPixels += pixels * (checked.frameCount ?? 1);
    if (decodedTotalPixels > maxPresentationPreviewSlidePixels) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Decoded slide images exceed slide pixel budget");
    }
  }
}

function fontShorthand(request) {
  const families = String(request.fontFamily ?? "")
    .split(",")
    .map(family => family.trim())
    .filter(Boolean)
    .map(family => (/^['"]/u.test(family) || /^[\w-]+$/u.test(family) ? family : `"${family}"`))
    .join(", ");
  return `${request.italic ? "italic " : ""}${request.fontWeight ?? 400} ${request.fontSize ?? 16}px ${families || "sans-serif"}`;
}

/**
 * Browser Canvas 2D text measurer matching `@shimo/svg-slide`'s `TextMeasurer`
 * contract. Returns `undefined` when no 2D canvas context is available so the
 * compiler falls back to its deterministic estimate.
 */
export function createBrowserTextMeasurer(targetDocument = globalThis.document) {
  let ctx = null;
  function getContext() {
    if (ctx) return ctx;
    if (typeof OffscreenCanvas !== "undefined") {
      ctx = new OffscreenCanvas(1, 1).getContext("2d");
    } else if (targetDocument && typeof targetDocument.createElement === "function") {
      ctx = targetDocument.createElement("canvas").getContext("2d");
    }
    return ctx;
  }
  if (!getContext()) return undefined;
  return async requests => {
    if (targetDocument?.fonts?.ready) {
      try { await targetDocument.fonts.ready; } catch {}
    }
    const context = getContext();
    if (!context) return [];
    return requests.map(request => {
      const fontSize = Number.isFinite(request.fontSize) && request.fontSize > 0 ? request.fontSize : 16;
      const letterSpacing = Number.isFinite(request.letterSpacing) ? request.letterSpacing : 0;
      context.font = fontShorthand(request);
      const nativeSpacing = "letterSpacing" in context;
      if (nativeSpacing) context.letterSpacing = letterSpacing ? `${letterSpacing}px` : "0px";
      const lines = String(request.text ?? "").split("\n");
      let width = 0;
      for (const line of lines) {
        let measured = context.measureText(line).width;
        if (!nativeSpacing && letterSpacing && line.length > 1) {
          measured += (line.length - 1) * letterSpacing;
        }
        if (measured > width) width = measured;
      }
      if (nativeSpacing) context.letterSpacing = "0px";
      const metrics = context.measureText("\u56fdAg");
      const ascent = Number.isFinite(metrics.fontBoundingBoxAscent) && metrics.fontBoundingBoxAscent > 0
        ? metrics.fontBoundingBoxAscent
        : fontSize * 0.93;
      const descent = Number.isFinite(metrics.fontBoundingBoxDescent) && metrics.fontBoundingBoxDescent > 0
        ? metrics.fontBoundingBoxDescent
        : fontSize * 0.25;
      return { width, ascent, descent };
    });
  };
}

function normalizeCompilerAssets(assets, { initialEncodedChars = 0, initialPixels = 0 } = {}) {
  if (assets === undefined) {
    return { assets: undefined, totalEncodedChars: initialEncodedChars, totalPixels: initialPixels };
  }
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Invalid SVG slide image assets");
  }
  const entries = Object.entries(assets);
  if (entries.length === 0) {
    return { assets: undefined, totalEncodedChars: initialEncodedChars, totalPixels: initialPixels };
  }
  if (entries.length > maxPresentationPreviewAssetCount) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide image asset count exceeds limit");
  }
  const result = Object.create(null);
  let totalEncodedChars = initialEncodedChars;
  let totalDecodedBytes = 0;
  let totalPixels = initialPixels;
  let count = 0;
  for (const [name, entry] of entries) {
    if (name === "." || name === ".." || name === "__proto__" || name === "constructor" || name === "prototype") {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Invalid SVG slide asset name");
    }
    const data = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && typeof entry.data === "string"
        ? entry.data
        : undefined;
    const mimeType = entry && typeof entry === "object" && typeof entry.mimeType === "string" ? entry.mimeType : undefined;
    if (!data) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", `Invalid image asset data for ${name}`);
    }
    const remainingChars = maxPresentationPreviewAssetBytes - totalEncodedChars;
    if (data.length > remainingChars) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide image assets exceed byte budget");
    }
    const checked = validateEncodedImage(data, mimeType, { maxBase64Chars: remainingChars });
    if (!checked.ok) {
      throw liveStageError(
        "LIVE_STAGE_SLIDE_ERROR",
        checked.reason === "asset-too-large"
          ? "SVG slide image assets exceed pixel or animation budget"
          : "SVG slide image asset has an invalid or unsupported format",
      );
    }
    totalEncodedChars += data.length;
    totalDecodedBytes += checked.decodedBytes;
    if (totalDecodedBytes > MAX_DECODED_IMAGE_BYTES) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide image assets exceed decoded byte budget");
    }
    if (totalPixels + checked.effectivePixels > maxPresentationPreviewSlidePixels) {
      throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide image assets exceed decoded pixel budget");
    }
    totalPixels += checked.effectivePixels;
    result[name] = data;
    count += 1;
  }
  return { assets: count > 0 ? result : undefined, totalEncodedChars, totalPixels };
}

function createMissingImagePlaceholderNode(node) {
  return {
    kind: "shape",
    id: node.id ? `${node.id}-placeholder` : "missing-image-placeholder",
    preset: "Rectangle",
    left: node.left,
    top: node.top,
    width: node.width,
    height: node.height,
    ...(typeof node.rotation === "number" && Number.isFinite(node.rotation) ? { rotation: node.rotation } : {}),
    fill: { type: "solid", color: "#E2E8F0", alpha: 1 },
    stroke: { color: "#CBD5E1", alpha: 1, width: 1 },
  };
}

function inspectAndValidateIrNodes(nodes, state = { total: 0, renderable: 0, imageRefs: 0, decodedBytes: 0, totalPixels: 0, missingPlaceholders: 0, checkedCache: new Map() }) {
  const transformed = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node.kind === "group") {
      const beforeRenderable = state.renderable;
      state.total += 1;
      const children = inspectAndValidateIrNodes(node.children, state).nodes;
      if (state.renderable > beforeRenderable) state.renderable += 1;
      if (children.length > 0) {
        transformed.push({ ...node, children });
      }
    } else if (node.kind === "image") {
      state.total += 1;
      state.imageRefs += 1;
      if (typeof node.data === "string" && node.data.length > 0) {
        let checked = state.checkedCache.get(node.data);
        if (!checked) {
          checked = /^data:/i.test(node.data)
            ? validateDataImageUrl(node.data)
            : validateEncodedImage(node.data);
          state.checkedCache.set(node.data, checked);
          if (checked.ok) {
            state.decodedBytes += checked.decodedBytes;
          }
        }
        if (!checked.ok) {
          throw liveStageError(
            "LIVE_STAGE_SLIDE_ERROR",
            checked.reason === "asset-too-large"
              ? "SVG slide image exceeds pixel, byte, or animation limit"
              : "SVG slide contains an invalid or unsupported image",
          );
        }
        if (state.decodedBytes > MAX_DECODED_IMAGE_BYTES) {
          throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide images exceed decoded byte budget");
        }
        if (state.totalPixels + checked.effectivePixels > maxPresentationPreviewSlidePixels) {
          throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide images exceed decoded pixel budget");
        }
        state.totalPixels += checked.effectivePixels;
        state.renderable += 1;
        transformed.push(node);
      } else if (
        Number.isFinite(node.left) && Number.isFinite(node.top) &&
        Number.isFinite(node.width) && Number.isFinite(node.height) &&
        node.width > 0 && node.height > 0
      ) {
        // Replace missing images IN-PLACE with a placeholder shape node so z-order and `<g>`
        // grouping are preserved and placeholders never cover foreground titles or text.
        state.missingPlaceholders += 1;
        transformed.push(createMissingImagePlaceholderNode(node));
      }
    } else {
      state.total += 1;
      state.renderable += 1;
      transformed.push(node);
    }
  }
  return { ...state, nodes: transformed };
}

function abortError() {
  const err = new DOMException("LIVE_STAGE_CANCELLED: Live stage drawing was cancelled", "AbortError");
  return err;
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function resetSlideBackground(slide) {
  if (typeof slide?.background?.fill?.clear === "function") {
    slide.background.fill.clear();
  } else if (typeof slide?.background?.fill?.setSolidFill === "function") {
    slide.background.fill.setSolidFill({ color: "#FFFFFF" });
  }
}

async function clearShapeSelection(context) {
  try {
    if (typeof context.presentation.setSelectedShapes !== "function") return;
    context.presentation.setSelectedShapes([]);
    await context.sync();
  } catch {
    // Empty shape selection is advisory on older Kit builds.
  }
}

const placeholderPalette = {
  background: "#F6F7F9", accent: "#6366F1", text: "#1E293B", muted: "#475569", divider: "#D9DFE4",
};

export async function seedLivePresentationPlaceholders(
  presentationApi,
  { totalSlides, badgeText, theme, slides: outline },
  { placeholders, isDrawn, selectedSlide = 1, signal },
) {
  if (signal?.aborted) throw abortError();
  const palette = { ...placeholderPalette, ...theme };
  const byNumber = new Map(outline.map(page => [page.slide, page]));
  const pending = [];
  for (let slide = 1; slide <= totalSlides; slide++) {
    if (isDrawn(slide)) continue;
    const { title = "", bullets = [] } = byNumber.get(slide) ?? {};
    const fingerprint = JSON.stringify([badgeText, palette, title, bullets]);
    if (placeholders.get(slide) !== fingerprint) pending.push({ slide, title, bullets, fingerprint });
  }
  if (!pending.length) return { totalSlides, seeded: [] };
  try {
    await presentationApi.getJsApi().PowerPoint.run(async context => {
      const { presentation } = context;
      const { slides } = presentation;
      const count = slides.getCount();
      await context.sync();
      if (signal?.aborted) throw abortError();
      let total = count.value;
      while (total < totalSlides) { slides.add(); total++; }
      if (total !== count.value) await context.sync();
      if (signal?.aborted) throw abortError();
      const selected = slides.getItemAt(Math.min(total, selectedSlide) - 1);
      selected.load("id");
      const targets = pending.map(page => {
        const target = slides.getItemAt(page.slide - 1);
        target.shapes.load("items");
        return target;
      });
      await context.sync();
      if (signal?.aborted) throw abortError();
      for (const [i, page] of pending.entries()) {
        const target = targets[i];
        const { shapes } = target;
        for (const shape of shapes.items ?? []) shape.delete();
        target.background.fill.setSolidFill({ color: palette.background });
        const box = (left, top, width, height) => ({ left, top, width, height });
        const rect = (preset, position, fill) => {
          const shape = shapes.addGeometricShape(preset, position);
          shape.fill.setSolidColor(fill);
          shape.lineFormat.visible = false;
        };
        const text = (value, position, size, color, bold = false, badge = false) => {
          const shape = shapes.addTextBox(value, position);
          if (badge) shape.fill.setSolidColor(palette.divider);
          else shape.fill.clear();
          shape.lineFormat.visible = false;
          const frame = shape.textFrame;
          frame.leftMargin = frame.rightMargin = badge ? 10 : 0;
          frame.topMargin = frame.bottomMargin = badge ? 5 : 0;
          frame.wordWrap = true;
          const { font } = frame.textRange;
          font.size = size;
          font.color = color;
          font.bold = bold;
        };
        rect("Rectangle", box(0, 0, 960, 6), palette.accent);
        text(`${String(page.slide).padStart(2, "0")} · ${badgeText}`, box(704, 36, 200, 36), 16, palette.text, true, true);
        text(page.title || String(page.slide).padStart(2, "0"), box(56, 112, 848, 112), 34, palette.text, true);
        if (page.bullets.length) {
          text(page.bullets.map(value => `• ${value}`).join("\n"), box(56, 244, 840, 208), 16, palette.muted);
        } else {
          rect("RoundRectangle", box(56, 250, 490, 14), palette.divider);
          rect("RoundRectangle", box(56, 291, 330, 14), palette.divider);
        }
      }
      presentation.setSelectedSlides?.([selected.id]);
      await context.sync();
      if (signal?.aborted) throw abortError();
      for (const { slide, fingerprint } of pending) placeholders.set(slide, fingerprint);
      await clearShapeSelection(context);
    });
    if (signal?.aborted) throw abortError();
  } catch (error) {
    throw classifySlideHostError(error, signal, "Failed to seed live stage placeholders");
  }
  return { totalSlides, seeded: pending.map(page => page.slide) };
}

function nodeAttentionBounds(node) {
  if (!node || typeof node !== "object") return null;
  if (node.kind === "group") {
    const childBounds = computeChunkAttentionBounds(node.children, { allowWholeSlideFallback: false, padding: 0 });
    if (childBounds) return childBounds;
  }
  if (node.kind === "line") {
    const x1 = Number(node.x1);
    const y1 = Number(node.y1);
    const x2 = Number(node.x2);
    const y2 = Number(node.y2);
    if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const width = Math.max(8, Math.abs(x2 - x1));
      const height = Math.max(8, Math.abs(y2 - y1));
      return { left, top, width, height };
    }
    return null;
  }
  const left = Number(node.left);
  const top = Number(node.top);
  const width = Number(node.width);
  const height = Number(node.height);
  if (
    Number.isFinite(left) &&
    Number.isFinite(top) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return { left, top, width, height };
  }
  return null;
}

/**
 * Computes the union bounding box (in PowerPoint points) of a chunk of IR nodes
 * for `context.presentation.focusAttention(...)`, matching v1's per-group glowing
 * attention choreography.
 */
export function computeChunkAttentionBounds(nodes, { allowWholeSlideFallback = true, padding = ATTENTION_PADDING_PT } = {}) {
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const bounds = nodeAttentionBounds(node);
    if (!bounds) continue;
    minLeft = Math.min(minLeft, bounds.left);
    minTop = Math.min(minTop, bounds.top);
    maxRight = Math.max(maxRight, bounds.left + bounds.width);
    maxBottom = Math.max(maxBottom, bounds.top + bounds.height);
  }
  if (!Number.isFinite(minLeft) || !Number.isFinite(minTop) || maxRight <= minLeft || maxBottom <= minTop) {
    return allowWholeSlideFallback ? { ...WHOLE_SLIDE_ATTENTION } : null;
  }
  const left = Math.max(9, Math.min(ATTENTION_SLIDE_WIDTH - 17, minLeft - padding));
  const top = Math.max(9, Math.min(ATTENTION_SLIDE_HEIGHT - 17, minTop - padding));
  const right = Math.max(left + 8, Math.min(ATTENTION_SLIDE_WIDTH - 9, maxRight + padding));
  const bottom = Math.max(top + 8, Math.min(ATTENTION_SLIDE_HEIGHT - 9, maxBottom + padding));
  const width = right - left;
  const height = bottom - top;
  if (
    allowWholeSlideFallback &&
    width >= WHOLE_SLIDE_ATTENTION.width * 0.9 &&
    height >= WHOLE_SLIDE_ATTENTION.height * 0.9
  ) {
    return { ...WHOLE_SLIDE_ATTENTION };
  }
  return { left, top, width, height };
}

/**
 * Shared pre-compile and post-compile validator used by BOTH
 * `globalThis.__presentationSvgSlide.draw()` and `drawLivePresentationSlide()`.
 * Guarantees that invalid diagnostics, oversized/corrupt external or inline
 * images, excessive object counts, and 0-renderable slides are rejected BEFORE
 * mutating the presentation slide.
 */
function prepareSlideForCompile(svg, assets) {
  if (typeof svg !== "string" || !svg.trim()) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Missing slide SVG");
  }
  if (svg.length > maxPresentationPreviewSvgBytes || UTF8_ENCODER.encode(svg).byteLength > maxPresentationPreviewSvgBytes) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide exceeds byte budget");
  }

  const inlineCheck = validateSvgInlineImages(svg);
  if (!inlineCheck.ok) {
    throw liveStageError(
      "LIVE_STAGE_SLIDE_ERROR",
      inlineCheck.reason === "asset-too-large"
        ? "SVG slide or inline image exceeds byte, pixel, or animation budget"
        : "SVG inline image has an invalid or unsupported format",
    );
  }
  const normalizedSvg = inlineCheck.svg;
  if (
    normalizedSvg.length > maxPresentationPreviewSvgBytes ||
    UTF8_ENCODER.encode(normalizedSvg).byteLength > maxPresentationPreviewSvgBytes
  ) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "SVG slide exceeds byte budget");
  }
  let effectiveAssets = assets;
  if (
    assets !== null &&
    typeof assets === "object" &&
    !Array.isArray(assets) &&
    inlineCheck.strippedAssetNames.length > 0
  ) {
    const strippedSet = new Set(inlineCheck.strippedAssetNames);
    const filtered = Object.create(null);
    for (const [name, entry] of Object.entries(assets)) {
      if (strippedSet.has(name)) continue;
      filtered[name] = entry;
    }
    effectiveAssets = filtered;
  }
  const normalized = normalizeCompilerAssets(effectiveAssets, {
    initialEncodedChars: inlineCheck.totalBytes,
    initialPixels: inlineCheck.totalPixels,
  });
  return { normalizedSvg, inlineCheck, normalized };
}

async function compileAndValidateSlide(compileFn, svg, assets, { signal, decodeImage, decodeTimeoutMs } = {}) {
  if (signal?.aborted) throw abortError();
  const { normalizedSvg, inlineCheck, normalized } = prepareSlideForCompile(svg, assets);
  if (inlineCheck.tagCount > MAX_SVG_TAGS) {
    throw liveStageError(
      "LIVE_STAGE_SLIDE_ERROR",
      `SVG slide exceeds element complexity limit (${inlineCheck.tagCount} > ${MAX_SVG_TAGS})`,
    );
  }
  if (inlineCheck.imageTagCount > MAX_IMAGE_REFS) {
    throw liveStageError(
      "LIVE_STAGE_SLIDE_ERROR",
      `SVG slide exceeds image reference limit (${inlineCheck.imageTagCount} > ${MAX_IMAGE_REFS})`,
    );
  }

  let compiled;
  try {
    // Always pass a null-prototype asset map so `svg-slide.js` never resolves inherited
    // `Object.prototype` properties (e.g. `href="toString"`) as fake image data.
    compiled = await compileFn(normalizedSvg, { assets: normalized.assets ?? Object.create(null) });
  } catch (error) {
    throw classifySlideHostError(error, signal, "SVG slide compilation failed");
  }
  if (signal?.aborted) throw abortError();

  const diagnostics = Array.isArray(compiled?.diagnostics) ? compiled.diagnostics : [];
  const blockingErrors = diagnostics.filter(
    item => item?.severity === "error" && !PARTIAL_ERROR_ALLOWLIST.has(item?.rule),
  );
  if (!compiled?.ir || blockingErrors.length > 0) {
    const first = blockingErrors[0] ?? diagnostics.find(item => item?.severity === "error");
    const err = liveStageError(
      "LIVE_STAGE_SLIDE_ERROR",
      `SVG slide cannot be compiled: ${first?.message ?? "no drawable content"}`,
    );
    // Valid SVG slides that already passed shared CSS/image security validation and fail only due
    // to native compiler capability gaps (`*.unsupported` such as `filter.unsupported` for `<feImage>`,
    // local `<use>` / `element.use`, `clip.non-image`, `style.blend-mode`, `stroke.gradient`,
    // `text.child`, `<pattern>`/`<mask>`, or safe passive `element.forbidden` tags such as `<style>`,
    // `<switch>`, or `mask` attributes) can render cleanly in the per-slide static preview overlay
    // without closing the native live-stage session (R52/R63/R74 P2). Never widen this to genuinely
    // forbidden active/HTML tags (`<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`).
    const FORBIDDEN_ACTIVE_SVG_TAGS = new Set(["script", "foreignobject", "iframe", "object", "embed"]);
    const COMPILER_CAPABILITY_GAP_RULES = new Set([
      "element.use",
      "clip.non-image",
      "style.blend-mode",
      "stroke.gradient",
      "text.child",
    ]);
    const isCompilerCapabilityGap = item => {
      if (typeof item?.rule !== "string") return false;
      if (item.rule.endsWith(".unsupported") || COMPILER_CAPABILITY_GAP_RULES.has(item.rule)) {
        return true;
      }
      if (item.rule === "element.forbidden") {
        const tag = typeof item?.element?.tag === "string" ? item.element.tag.toLowerCase() : "";
        const msg = typeof item?.message === "string" ? item.message : "";
        if (!tag || FORBIDDEN_ACTIVE_SVG_TAGS.has(tag)) return false;
        if (/(?:script|foreignobject|iframe|object|embed)/i.test(msg)) return false;
        return true;
      }
      if (item.rule === "paint.missing-reference" && /<(?:pattern|mask)\b/i.test(normalizedSvg)) {
        return true;
      }
      return false;
    };
    const hasCapabilityGap = blockingErrors.some(isCompilerCapabilityGap);
    if (
      hasCapabilityGap &&
      blockingErrors.every(item => isCompilerCapabilityGap(item) || item.rule === "slide.empty")
    ) {
      err.staticPreviewFallback = true;
    }
    throw err;
  }

  const stats = inspectAndValidateIrNodes(compiled.ir.nodes);
  if (stats.total > MAX_SLIDE_OBJECTS) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", `SVG slide exceeds object limit (${stats.total} > ${MAX_SLIDE_OBJECTS})`);
  }
  if (stats.imageRefs > MAX_IMAGE_REFS) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", `SVG slide exceeds image reference limit (${stats.imageRefs} > ${MAX_IMAGE_REFS})`);
  }
  const missingAssets = diagnostics
    .filter(item => item?.rule === "image.missing-asset")
    .map(item => item.message);
  const hasValidBackground = Boolean(compiled.ir.background && typeof compiled.ir.background === "object");
  if (stats.renderable === 0 && !(hasValidBackground && stats.total === 0 && missingAssets.length === 0)) {
    throw liveStageError(
      "LIVE_STAGE_SLIDE_ERROR",
      missingAssets.length
        ? `SVG slide has no renderable objects (${missingAssets[0]})`
        : "SVG slide has no renderable objects",
    );
  }

  // Run bounded decode preflight BEFORE clearing or mutating any existing slide objects.
  await preflightDecodeCheckedImages(stats.checkedCache, { decodeImage, decodeTimeoutMs, signal });

  const resolvedIr = { ...compiled.ir, nodes: stats.nodes };
  return { compiled: { ...compiled, ir: resolvedIr }, diagnostics, stats, missingAssets };
}

/**
 * Installs `globalThis.__presentationSvgSlide` backed by the bundled
 * `svg-slide.js` compiler so live stage drawing and external callers share the
 * exact compiler and validation rules that OfficeCLI uses.
 */
export function installPresentationSvgSlideHost({
  compiler,
  measure = createBrowserTextMeasurer(),
  target = globalThis,
}) {
  if (!compiler || typeof compiler.compileSvg !== "function" || typeof compiler.applySlideIR !== "function") {
    throw new Error("Invalid svg-slide compiler module");
  }
  const measureOption = measure ? { measure } : {};
  const host = {
    version: 1,
    async compile(svg, options = {}) {
      const { normalizedSvg, normalized } = prepareSlideForCompile(svg, options.assets);
      const { assets: _rawAssets, ...rest } = options;
      return compiler.compileSvg(normalizedSvg, {
        ...measureOption,
        ...rest,
        assets: normalized.assets ?? Object.create(null),
      });
    },
    async lint(svg) {
      if (typeof compiler.lintSvg !== "function") {
        throw new Error("svg-slide compiler does not expose lintSvg");
      }
      const normalized = normalizePreviewSvg(svg);
      const result = await compiler.lintSvg(normalized.ok ? normalized.svg : svg, measureOption);
      return { ok: result.ok, diagnostics: result.diagnostics };
    },
    apply(context, slide, ir, options = {}) {
      return compiler.applySlideIR(context, slide, ir, options);
    },
    async draw(context, slide, svg, options = {}) {
      const { assets, signal, decodeImage, decodeTimeoutMs, ...applyOptions } = options;
      const { compiled, diagnostics, stats, missingAssets } = await compileAndValidateSlide(
        (source, compileOptions) => compiler.compileSvg(source, { ...measureOption, ...compileOptions }),
        svg,
        assets,
        { signal, decodeImage, decodeTimeoutMs },
      );
      if (signal?.aborted) throw abortError();
      const userOnChunk = applyOptions.onChunk;
      try {
        await compiler.applySlideIR(context, slide, compiled.ir, {
          ...applyOptions,
          onChunk: async (...chunkArgs) => {
            if (signal?.aborted) throw abortError();
            if (typeof userOnChunk === "function") {
              await userOnChunk(...chunkArgs);
            }
            if (signal?.aborted) throw abortError();
          },
        });
      } catch (error) {
        throw classifySlideHostError(error, signal, "Failed to apply slide");
      }
      if (signal?.aborted) throw abortError();
      return {
        objects: stats.renderable,
        diagnostics,
        ...(missingAssets.length ? { partial: true, missingAssets } : {}),
      };
    },
  };
  target[EMBEDDED_SVG_SLIDE_HOST_KEY] = host;
  return () => {
    if (target[EMBEDDED_SVG_SLIDE_HOST_KEY] === host) {
      delete target[EMBEDDED_SVG_SLIDE_HOST_KEY];
    }
  };
}

/**
 * Compiles and validates a `slide.svg` page BEFORE mutating the presentation,
 * rejects non-allowlisted error diagnostics, invalid/oversized external or inline
 * images, and empty/missing-only slides, resets the background cleanly on redraw,
 * draws placeholder boxes for partial missing assets, and checks `signal` at every
 * chunk boundary.
 */
export async function drawLivePresentationSlide(
  presentationApi,
  { slide: number, svg, assets, pace = "full", cover = true, camera },
  {
    host = globalThis[EMBEDDED_SVG_SLIDE_HOST_KEY],
    sleep = abortableSleep,
    decodeImage,
    decodeTimeoutMs,
    signal,
    onBeforeSlideMutate,
    onSlideSelected,
    onFirstChunkCommitted,
    chunkSize = FIXED_CHUNK_SIZE,
    beatMs = FIXED_BEAT_MS,
  } = {},
) {
  if (signal?.aborted) throw abortError();
  if (!Number.isInteger(number) || number < 1 || number > MAX_LIVE_STAGE_SLIDES) {
    const err = liveStageError("LIVE_STAGE_SLIDE_ERROR", "Invalid live stage slide number");
    err.untouched = true;
    throw err;
  }
  if (!host || typeof host.compile !== "function" || typeof host.apply !== "function") {
    const err = liveStageError("LIVE_STAGE_UNSUPPORTED", "__presentationSvgSlide is unavailable in this editor build");
    err.untouched = true;
    throw err;
  }

  // Compile, validate, and decode-preflight images BEFORE touching or clearing the target slide.
  // Any non-cancel error thrown before entering `PowerPoint.run` leaves Kit physically untouched.
  let compiled;
  let stats;
  let missingAssets;
  try {
    ({ compiled, stats, missingAssets } = await compileAndValidateSlide(
      (source, compileOptions) => host.compile(source, compileOptions),
      svg,
      assets,
      { signal, decodeImage, decodeTimeoutMs },
    ));

    // Let Shell mount and acknowledge the static cover BEFORE Kit clears shapes or switches slides.
    if (signal?.aborted) throw abortError();
    if (cover && typeof onBeforeSlideMutate === "function") {
      await onBeforeSlideMutate(number);
    }
    if (signal?.aborted) throw abortError();
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      error.code !== "LIVE_STAGE_CANCELLED" &&
      error.name !== "AbortError"
    ) {
      error.untouched = true;
    }
    throw error;
  }

  const irNodes = Array.isArray(compiled.ir.nodes) ? compiled.ir.nodes : [];
  const progressive = pace === "full";
  const boundedChunk = progressive
    ? (Number.isInteger(chunkSize) && chunkSize > 0 ? Math.min(chunkSize, 12) : FIXED_CHUNK_SIZE)
    : Math.max(1, irNodes.length);
  const boundedBeat = !progressive ? 0 :
    Number.isFinite(beatMs) && beatMs >= 0 ? Math.min(beatMs, 250) : FIXED_BEAT_MS;
  const totalChunks = Math.max(1, Math.ceil(irNodes.length / boundedChunk));
  const chunkPaceScale = totalChunks > 16 ? Math.max(0.35, 16 / totalChunks) : 1;
  const arriveMs = boundedBeat > 0 ? Math.round(boundedBeat * 2.2) : 0;
  const leadMs = boundedBeat > 0 ? Math.round(boundedBeat * 1.1 * chunkPaceScale) : 0;
  const settleMs = boundedBeat > 0 ? Math.round(boundedBeat * 0.7 * chunkPaceScale) : 0;
  const finishHoldMs = boundedBeat > 0 ? Math.round(boundedBeat * 6.5) : 0;

  let verifiedShapeCount;
  let verifiedImageCount;
  let slideSelected = false;
  try {
    await presentationApi.getJsApi().PowerPoint.run(async context => {
      if (signal?.aborted) throw abortError();
      const presentation = context.presentation;
      const slides = presentation.slides;
      const count = slides.getCount();
      await context.sync();
      if (signal?.aborted) throw abortError();
      let total = count.value;
      while (total < number) {
        slides.add();
        total += 1;
      }
      if (total !== count.value) await context.sync();
      if (signal?.aborted) throw abortError();

      const targetSlide = slides.getItemAt(number - 1);
      targetSlide.load("id");
      if (cover) targetSlide.shapes.load("items");
      await context.sync();
      if (signal?.aborted) throw abortError();

      // Clear existing shapes AND reset background when replacing with a background-less slide.
      const existing = cover && Array.isArray(targetSlide.shapes.items) ? targetSlide.shapes.items : [];
      const hadExistingShapes = existing.length > 0;
      for (const shape of existing) {
        if (typeof shape?.delete === "function") shape.delete();
      }
      if (cover && !compiled.ir.background) {
        resetSlideBackground(targetSlide);
      }
      if (camera?.follow !== false && typeof presentation.setSelectedSlides === "function") {
        presentation.setSelectedSlides([targetSlide.id]);
      }
      await context.sync();
      slideSelected = camera?.follow !== false;
      if (slideSelected) onSlideSelected?.(number);
      if (signal?.aborted) throw abortError();

      let attentionSupported = progressive && slideSelected && typeof presentation.focusAttention === "function";
      const focusRegion = async rect => {
        if (!attentionSupported || !rect) return;
        try {
          presentation.focusAttention(rect);
          await context.sync();
        } catch {
          // Attention framing is advisory and may not be exposed by all builds.
          attentionSupported = false;
        }
      };

      // Arriving on the slide: frame the full page with the attention glow and hold briefly
      // before the first stroke lands (matching v1 vibeReplay's slide arrival beat).
      await focusRegion({ ...WHOLE_SLIDE_ATTENTION });
      if (signal?.aborted) throw abortError();
      if (!hadExistingShapes && arriveMs > 0) {
        await sleep(arriveMs, signal);
        if (signal?.aborted) throw abortError();
      }

      // Move the glowing attention outline onto Chunk 0's target area BEFORE its shapes appear.
      if (irNodes.length > 0 && attentionSupported) {
        const firstBounds = computeChunkAttentionBounds(irNodes.slice(0, boundedChunk));
        if (firstBounds && !firstBounds.wholeSlide) {
          await focusRegion(firstBounds);
          if (signal?.aborted) throw abortError();
          if (leadMs > 0) {
            await sleep(leadMs, signal);
            if (signal?.aborted) throw abortError();
          }
        }
      }

      let firstChunkReported = false;
      let completedChunks = 0;
      await host.apply(context, targetSlide, compiled.ir, {
        chunkSize: boundedChunk,
        onChunk: async chunkInfo => {
          if (signal?.aborted) throw abortError();
          completedChunks += 1;
          if (!firstChunkReported) {
            firstChunkReported = true;
            onFirstChunkCommitted?.(number);
          }
          if (settleMs > 0) await sleep(settleMs, signal);
          if (signal?.aborted) throw abortError();

          const doneCount = Number.isInteger(chunkInfo?.done) ? chunkInfo.done : completedChunks * boundedChunk;
          if (attentionSupported && doneCount < irNodes.length) {
            const nextBounds = computeChunkAttentionBounds(irNodes.slice(doneCount, doneCount + boundedChunk));
            if (nextBounds) {
              await focusRegion(nextBounds);
              if (signal?.aborted) throw abortError();
              if (leadMs > 0) {
                await sleep(leadMs, signal);
                if (signal?.aborted) throw abortError();
              }
            }
          }
        },
      });
      if (signal?.aborted) throw abortError();
      await context.sync();
      if (!firstChunkReported) {
        firstChunkReported = true;
        onFirstChunkCommitted?.(number);
      }
      await clearShapeSelection(context);

      // Expand the attention glow back to frame the finished slide whole (matching v1 slide.end).
      await focusRegion({ ...WHOLE_SLIDE_ATTENTION });
      if (signal?.aborted) throw abortError();
      if (finishHoldMs > 0) {
        await sleep(finishHoldMs, signal);
        if (signal?.aborted) throw abortError();
      }
      try {
        targetSlide.shapes.load("items/id,name,type");
        await context.sync();
        if (Array.isArray(targetSlide.shapes.items)) {
          verifiedShapeCount = targetSlide.shapes.items.length;
          verifiedImageCount = targetSlide.shapes.items.filter(
            shape => /^(?:image|picture)$/i.test(String(shape?.type ?? "")),
          ).length;
        }
      } catch {
        // Advisory post-draw readback.
      }
    });
  } catch (error) {
    // Single-slide runtime errors inside a healthy presentation editor (e.g. corrupt image decode)
    // are page-level errors and must not be misclassified as LIVE_STAGE_SESSION_CLOSED.
    const classified = classifySlideHostError(error, signal, "Failed to draw slide");
    if (slideSelected) {
      classified.selectedSlide = number;
      classified.selectedSlideBlank = true;
      classified.slideCleared = true;
    }
    throw classified;
  }

  return {
    slide: number,
    ...(slideSelected && { selectedSlide: number, selectedSlideBlank: false }),
    objects: stats.renderable,
    ...(typeof verifiedShapeCount === "number" ? { nativeShapes: verifiedShapeCount } : {}),
    ...(typeof verifiedImageCount === "number" && verifiedImageCount > 0 ? { nativeImages: verifiedImageCount } : {}),
    partial: missingAssets.length > 0,
    ...(missingAssets.length ? { missingAssets } : {}),
  };
}

/**
 * Clears all shapes and resets background on an already-created slide
 * (used when an in-flight slide is evicted before its receipt settles).
 */
export async function resetLivePresentation(presentationApi, signal) {
  const powerpoint = presentationApi.getJsApi().PowerPoint;
  await powerpoint.run(async context => {
    const slides = context.presentation.slides;
    const count = slides.getCount();
    await context.sync();
    signal?.throwIfAborted();
    if (count.value === 0) slides.add();
    for (let i = count.value - 1; i >= 1; i--) slides.getItemAt(i).delete();
    await context.sync();
    signal?.throwIfAborted();
  });
  await clearLivePresentationSlide(presentationApi, { slide: 1 }, { signal });
}

export async function clearLivePresentationSlide(
  presentationApi,
  { slide: number, fallbackSlide },
  { signal, isCurrentlySelected = false, onSlideCleared } = {},
) {
  if (signal?.aborted) throw abortError();
  if (!Number.isInteger(number) || number < 1 || number > MAX_LIVE_STAGE_SLIDES) {
    throw liveStageError("LIVE_STAGE_SLIDE_ERROR", "Invalid live stage slide number");
  }
  let switchedToSlide;
  let slideCleared = false;
  try {
    await presentationApi.getJsApi().PowerPoint.run(async context => {
      if (signal?.aborted) throw abortError();
      const presentation = context.presentation;
      const slides = presentation.slides;
      const count = slides.getCount();
      await context.sync();
      if (signal?.aborted) throw abortError();
      if (number <= count.value) {
        const targetSlide = slides.getItemAt(number - 1);
        targetSlide.shapes.load("items");
        await context.sync();
        if (signal?.aborted) throw abortError();
        const existing = Array.isArray(targetSlide.shapes.items) ? targetSlide.shapes.items : [];
        for (const shape of existing) {
          if (typeof shape?.delete === "function") shape.delete();
        }
        resetSlideBackground(targetSlide);
        await context.sync();
        slideCleared = true;
        onSlideCleared?.(number);
        if (signal?.aborted) throw abortError();
      }
      if (
        isCurrentlySelected &&
        Number.isInteger(fallbackSlide) &&
        fallbackSlide >= 1 &&
        fallbackSlide <= count.value &&
        fallbackSlide !== number &&
        typeof presentation.setSelectedSlides === "function"
      ) {
        const fallbackTarget = slides.getItemAt(fallbackSlide - 1);
        fallbackTarget.load("id");
        await context.sync();
        if (signal?.aborted) throw abortError();
        presentation.setSelectedSlides([fallbackTarget.id]);
        await context.sync();
        switchedToSlide = fallbackSlide;
        if (signal?.aborted) throw abortError();
      }
    });
  } catch (error) {
    const classified = classifySlideHostError(error, signal, "Failed to clear slide");
    if (slideCleared) classified.slideCleared = true;
    throw classified;
  }
  return {
    slide: number,
    objects: 0,
    cleared: true,
    ...(switchedToSlide !== undefined ? { selectedSlide: switchedToSlide, selectedSlideBlank: false } : {}),
  };
}

/**
 * Workaround for a Kit `rc.22` paint bug where `paint()` resets
 * `[data-mop-attention-overlay="true"]`'s `left`/`top` to `scrollLeft`/`scrollTop`
 * (`0px, 0px`) and `updateAttentionOverlay()` skips restoring the slide offset when
 * the viewport rect is unchanged, pinning the glowing ring to the top-left of the
 * main canvas area instead of the centered slide.
 *
 * Keeps the attention overlay SVG aligned pixel-for-pixel with the active slide
 * `<svg>` inside `[data-mop-svg-viewport="true"]` across paints, zooms, resizes,
 * and scrolls.
 */
export function installLiveStageAttentionAlignment(root) {
  if (!root || typeof root.querySelector !== "function") return () => {};
  const win = root.ownerDocument?.defaultView ?? globalThis;
  const MutationObs = win.MutationObserver ?? globalThis.MutationObserver;
  const ResizeObs = win.ResizeObserver ?? globalThis.ResizeObserver;

  let syncing = false;
  let rafId;
  let observedViewport = null;
  let resizeObserver = null;

  const findSlideSvg = (viewport, overlay) => {
    const svgs = viewport.querySelectorAll("svg");
    for (const candidate of svgs) {
      if (candidate === overlay) continue;
      if (candidate.getAttribute("data-mop-attention-overlay") === "true") continue;
      if (candidate.style?.display === "none") continue;
      const rect = candidate.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return candidate;
    }
    return null;
  };

  const syncNow = () => {
    if (syncing) return;
    const overlay = root.querySelector('[data-mop-attention-overlay="true"]');
    if (!overlay || overlay.style?.display === "none") return;
    const viewport = overlay.closest?.('[data-mop-svg-viewport="true"]') ?? overlay.parentElement;
    if (!viewport) return;
    if (viewport !== observedViewport) {
      if (observedViewport) {
        observedViewport.removeEventListener?.("scroll", scheduleSync);
        resizeObserver?.unobserve?.(observedViewport);
      }
      observedViewport = viewport;
      observedViewport.addEventListener?.("scroll", scheduleSync, { passive: true });
      resizeObserver?.observe?.(observedViewport);
    }
    const slideSvg = findSlideSvg(viewport, overlay);
    if (!slideSvg) return;
    const vpRect = viewport.getBoundingClientRect();
    const slideRect = slideSvg.getBoundingClientRect();
    if (slideRect.width <= 0 || slideRect.height <= 0) return;

    const expectedLeft = Math.round((slideRect.left - vpRect.left + (viewport.scrollLeft || 0)) * 100) / 100;
    const expectedTop = Math.round((slideRect.top - vpRect.top + (viewport.scrollTop || 0)) * 100) / 100;
    const currentLeft = Number.parseFloat(overlay.style.left || "0");
    const currentTop = Number.parseFloat(overlay.style.top || "0");
    if (
      !Number.isFinite(currentLeft) ||
      !Number.isFinite(currentTop) ||
      Math.abs(currentLeft - expectedLeft) > 0.5 ||
      Math.abs(currentTop - expectedTop) > 0.5
    ) {
      syncing = true;
      try {
        overlay.style.left = `${expectedLeft}px`;
        overlay.style.top = `${expectedTop}px`;
      } finally {
        syncing = false;
      }
    }
  };

  const scheduleSync = () => {
    syncNow();
    if (rafId !== undefined || typeof win.requestAnimationFrame !== "function") return;
    rafId = win.requestAnimationFrame(() => {
      rafId = undefined;
      syncNow();
    });
  };

  const mutationObserver = typeof MutationObs === "function"
    ? new MutationObs(records => {
        if (syncing) return;
        for (const record of records) {
          if (record.type === "childList" || record.type === "attributes") {
            syncNow();
            break;
          }
        }
      })
    : null;
  mutationObserver?.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style"],
  });

  if (typeof ResizeObs === "function") {
    resizeObserver = new ResizeObs(() => scheduleSync());
    resizeObserver.observe(root);
  }
  win.addEventListener?.("resize", scheduleSync);
  scheduleSync();

  return () => {
    if (rafId !== undefined && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    mutationObserver?.disconnect();
    resizeObserver?.disconnect();
    observedViewport?.removeEventListener?.("scroll", scheduleSync);
    observedViewport = null;
    win.removeEventListener?.("resize", scheduleSync);
  };
}
