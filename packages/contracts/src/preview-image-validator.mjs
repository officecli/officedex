export const maxPresentationPreviewSlides = 200;
export const maxPresentationPreviewSvgBytes = 1024 * 1024;
export const maxPresentationPreviewAssetBytes = 4 * 1024 * 1024;
export const maxPresentationPreviewAssetCount = 16;
export const maxPresentationPreviewImageRefs = 32;
export const maxPresentationPreviewImagePixels = 16_777_216; // 16 MP per image (including animation frames)
export const maxPresentationPreviewSlidePixels = 33_554_432; // 32 MP total decoded pixels per slide
export const maxPresentationPreviewAnimationFrames = 16;
export const maxPresentationPreviewWireBytes = 5 * 1024 * 1024 + 131_072; // Serialized JSON UTF-8 cap
export const maxPresentationPreviewTaskBytes = 16 * 1024 * 1024;
export const maxPresentationPreviewFrameChars = 6 * 1024 * 1024;

export const previewImageMimeTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const previewMimeSet = new Set(previewImageMimeTypes);
const strictBase64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const validAssetNamePattern = /^[^\x00-\x1f\x7f/\\]{1,256}$/;
const dataImagePrefixPattern = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i;

export function isPreviewImageMime(value) {
  return typeof value === "string" && previewMimeSet.has(value);
}

export function isStrictBase64(value) {
  return typeof value === "string" && value.length > 0 && value.length % 4 === 0 && strictBase64Pattern.test(value);
}

export function decodeStrictBase64(base64) {
  if (!isStrictBase64(base64)) return undefined;
  try {
    if (typeof Buffer === "function") {
      return new Uint8Array(Buffer.from(base64, "base64"));
    }
    if (typeof globalThis.atob !== "function") return undefined;
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

function u16be(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function u16le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u24le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function u32be(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function fourCC(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunkCrc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = crc32Table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function detectImageMimeFromBytes(bytes) {
  if (!bytes || bytes.length < 4) return undefined;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function parsePngInfo(bytes) {
  if (bytes.length < 45) return undefined; // 8 sig + 25 IHDR + >=13 IDAT + 12 IEND
  if (detectImageMimeFromBytes(bytes) !== "image/png") return undefined;
  const ihdrLen = u32be(bytes, 8);
  if (ihdrLen !== 13 || fourCC(bytes, 12) !== "IHDR") return undefined;
  const ihdrCrc = u32be(bytes, 8 + 8 + ihdrLen);
  if (pngChunkCrc32(bytes, 12, 16 + ihdrLen) !== ihdrCrc) return undefined;
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  if (width === 0 || height === 0) return undefined;

  let frameCount = 1;
  let sawIdat = false;
  let sawIend = false;
  let offset = 8 + 4 + 4 + ihdrLen + 4; // 33
  while (offset + 12 <= bytes.length) {
    const chunkLen = u32be(bytes, offset);
    const type = fourCC(bytes, offset + 4);
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + chunkLen;
    const nextOffset = crcOffset + 4;
    if (nextOffset > bytes.length || nextOffset < offset) return undefined;
    if (pngChunkCrc32(bytes, offset + 4, crcOffset) !== u32be(bytes, crcOffset)) return undefined;
    if (type === "acTL") {
      if (sawIdat || chunkLen !== 8) return undefined;
      const numFrames = u32be(bytes, dataOffset);
      if (numFrames === 0) return undefined;
      frameCount = numFrames;
    } else if (type === "IDAT") {
      if (chunkLen > 0) sawIdat = true;
    } else if (type === "IEND") {
      if (chunkLen !== 0) return undefined;
      sawIend = true;
      offset = nextOffset;
      break;
    }
    offset = nextOffset;
  }
  if (!sawIdat || !sawIend) return undefined;
  return { mimeType: "image/png", width, height, frameCount };
}

function parseJpegInfo(bytes) {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawDqt = false;
  let sawDht = false;
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (!sawSof || !sawDqt || !sawDht || !sawSos) return undefined;
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const length = u16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return undefined;

    if (marker === 0xdb) {
      // Define Quantization Table (DQT): must contain at least one table header + payload.
      if (length < 3) return undefined;
      sawDqt = true;
      offset += length;
      continue;
    }

    if (marker === 0xc4) {
      // Define Huffman Table (DHT): must contain at least 17-byte header (tc/th + 16 lengths).
      if (length < 19) return undefined;
      sawDht = true;
      offset += length;
      continue;
    }

    if (marker === 0xda) {
      // Start of Scan: verify SOF + DQT + DHT preceded it, then walk entropy-coded scan
      // respecting 0xFF 0x00 stuffing & RST0-7 and requiring non-empty entropy scan data.
      if (!sawSof || !sawDqt || !sawDht || length < 6) return undefined;
      sawSos = true;
      offset += length;
      const scanStart = offset;
      let foundNextMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let nextPos = offset + 1;
        while (nextPos < bytes.length && bytes[nextPos] === 0xff) nextPos++;
        if (nextPos >= bytes.length) return undefined;
        const scanByte = bytes[nextPos];
        if (scanByte === 0x00 || (scanByte >= 0xd0 && scanByte <= 0xd7)) {
          offset = nextPos + 1;
          continue;
        }
        // Real non-stuffed JPEG marker following entropy-coded scan.
        if (offset === scanStart) return undefined;
        offset = nextPos - 1;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) return undefined;
      continue;
    }

    // Only accept browser-decodable Huffman DCT frames (SOF0 baseline, SOF1 extended, SOF2 progressive).
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (sawSof || length < 8) return undefined;
      const precision = bytes[offset + 2];
      height = u16be(bytes, offset + 3);
      width = u16be(bytes, offset + 5);
      const components = bytes[offset + 7];
      if ((precision !== 8 && precision !== 12) || width === 0 || height === 0 || (components !== 1 && components !== 3 && components !== 4)) {
        return undefined;
      }
      if (length !== 8 + components * 3) return undefined;
      sawSof = true;
    } else if (
      marker === 0xc3 ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      // Lossless / arithmetic / differential JPEG frames are not supported by standard Chromium/Kit decoders.
      return undefined;
    }
    offset += length;
  }
  if (!sawSof || !sawDqt || !sawDht || !sawSos || !sawEoi) return undefined;
  return { mimeType: "image/jpeg", width, height, frameCount: 1 };
}

function skipGifSubBlocks(bytes, offset) {
  while (offset < bytes.length) {
    const size = bytes[offset++];
    if (size === 0) return offset;
    if (offset + size > bytes.length) return -1;
    offset += size;
  }
  return -1;
}

function parseGifInfo(bytes, maxFrames) {
  if (bytes.length < 14) return undefined;
  if (detectImageMimeFromBytes(bytes) !== "image/gif") return undefined;
  const screenWidth = u16le(bytes, 6);
  const screenHeight = u16le(bytes, 8);
  if (screenWidth === 0 || screenHeight === 0) return undefined;
  const packed = bytes[10];
  let offset = 13;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + gctSize > bytes.length) return undefined;
    offset += gctSize;
  }
  let frameCount = 0;
  let maxW = screenWidth;
  let maxH = screenHeight;
  let sawTrailer = false;
  while (offset < bytes.length) {
    const introducer = bytes[offset++];
    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return undefined;
      const imgW = u16le(bytes, offset + 4);
      const imgH = u16le(bytes, offset + 6);
      const imgPacked = bytes[offset + 8];
      if (imgW > maxW) maxW = imgW;
      if (imgH > maxH) maxH = imgH;
      offset += 9;
      if (imgPacked & 0x80) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset + lctSize > bytes.length) return undefined;
        offset += lctSize;
      }
      if (offset >= bytes.length) return undefined;
      offset += 1; // LZW minimum code size
      offset = skipGifSubBlocks(bytes, offset);
      if (offset < 0) return undefined;
      frameCount += 1;
      if (frameCount > maxFrames) {
        return { mimeType: "image/gif", width: maxW, height: maxH, frameCount };
      }
      continue;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return undefined;
      offset += 1; // extension label
      offset = skipGifSubBlocks(bytes, offset);
      if (offset < 0) return undefined;
      continue;
    }
    return undefined;
  }
  if (frameCount === 0 || !sawTrailer) return undefined;
  return { mimeType: "image/gif", width: maxW, height: maxH, frameCount };
}

function hasValidWebpImagePayload(bytes, start, end) {
  let pos = start;
  let sawImage = false;
  while (pos + 8 <= end) {
    const id = fourCC(bytes, pos);
    const size = u32le(bytes, pos + 4);
    const dataStart = pos + 8;
    const next = dataStart + size + (size & 1);
    if (next > end || next <= pos) return false;
    if (id === "VP8 " && size >= 10 && bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
      sawImage = true;
    } else if (id === "VP8L" && size >= 5 && bytes[dataStart] === 0x2f) {
      sawImage = true;
    }
    pos = next;
  }
  return sawImage;
}

function parseWebpInfo(bytes, maxFrames) {
  if (bytes.length < 30) return undefined;
  if (detectImageMimeFromBytes(bytes) !== "image/webp") return undefined;
  const riffSize = u32le(bytes, 4);
  if (riffSize < 22 || 8 + riffSize > bytes.length) return undefined;
  const riffEnd = 8 + riffSize;
  const chunk = fourCC(bytes, 12);
  const chunkSize = u32le(bytes, 16);
  if (20 + chunkSize > riffEnd) return undefined;
  if (chunk === "VP8X") {
    if (chunkSize < 10) return undefined;
    const flags = bytes[20];
    const width = 1 + u24le(bytes, 24);
    const height = 1 + u24le(bytes, 27);
    if (width === 0 || height === 0) return undefined;
    const animated = (flags & 0x02) !== 0;
    let offset = 20 + chunkSize + (chunkSize & 1);
    let frameCount = 0;
    let hasStillImage = false;
    while (offset + 8 <= riffEnd) {
      const id = fourCC(bytes, offset);
      const size = u32le(bytes, offset + 4);
      const dataStart = offset + 8;
      const next = dataStart + size + (size & 1);
      if (next > riffEnd || next <= offset) return undefined;
      if (id === "ANMF") {
        // ANMF header is 16 bytes followed by sub-chunks that must contain a valid VP8/VP8L bitstream.
        if (size < 24 || !hasValidWebpImagePayload(bytes, dataStart + 16, dataStart + size)) return undefined;
        frameCount += 1;
        if (frameCount > maxFrames) {
          return { mimeType: "image/webp", width, height, frameCount };
        }
      } else if (id === "VP8 " && size >= 10 && bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
        hasStillImage = true;
      } else if (id === "VP8L" && size >= 5 && bytes[dataStart] === 0x2f) {
        hasStillImage = true;
      }
      offset = next;
    }
    if (animated) {
      return frameCount > 0 ? { mimeType: "image/webp", width, height, frameCount } : undefined;
    }
    return hasStillImage ? { mimeType: "image/webp", width, height, frameCount: 1 } : undefined;
  }
  if (chunk === "VP8L") {
    if (chunkSize < 10 || bytes[20] !== 0x2f) return undefined;
    const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return width > 0 && height > 0 ? { mimeType: "image/webp", width, height, frameCount: 1 } : undefined;
  }
  if (chunk === "VP8 ") {
    if (chunkSize < 10 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { mimeType: "image/webp", width, height, frameCount: 1 } : undefined;
  }
  return undefined;
}

/**
 * Strictly parses image header dimensions and animation frame counts from
 * already-decoded bytes. Returns `undefined` for corrupt/unrecognized headers
 * (never fails open).
 */
export function parseImageBytesInfo(
  bytes,
  expectedMimeType,
  { maxAnimationFrames = maxPresentationPreviewAnimationFrames } = {},
) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return undefined;
  const detected = detectImageMimeFromBytes(bytes);
  if (!detected) return undefined;
  if (expectedMimeType && detected !== expectedMimeType) return undefined;
  switch (detected) {
    case "image/png":
      return parsePngInfo(bytes);
    case "image/jpeg":
      return parseJpegInfo(bytes);
    case "image/gif":
      return parseGifInfo(bytes, maxAnimationFrames);
    case "image/webp":
      return parseWebpInfo(bytes, maxAnimationFrames);
    default:
      return undefined;
  }
}

export function validateImageBytes(
  bytes,
  expectedMimeType,
  {
    maxImagePixels = maxPresentationPreviewImagePixels,
    maxAnimationFrames = maxPresentationPreviewAnimationFrames,
  } = {},
) {
  const info = parseImageBytesInfo(bytes, expectedMimeType, { maxAnimationFrames });
  if (!info) return { ok: false, reason: "invalid-assets" };
  if (info.frameCount > maxAnimationFrames) {
    return { ok: false, reason: "asset-too-large" };
  }
  const effectivePixels = info.width * info.height * info.frameCount;
  if (!Number.isSafeInteger(effectivePixels) || effectivePixels <= 0 || effectivePixels > maxImagePixels) {
    return { ok: false, reason: "asset-too-large" };
  }
  return {
    ok: true,
    mimeType: info.mimeType,
    width: info.width,
    height: info.height,
    frameCount: info.frameCount,
    effectivePixels,
    decodedBytes: bytes.length,
  };
}

/**
 * Strictly validates a base64-encoded raster image:
 * 1. Checks length budget BEFORE running the base64 regex.
 * 2. Validates strict base64 & decodes bytes.
 * 3. Strictly parses format header, full JPEG markers, and animation frame counts.
 * 4. Enforces per-image pixel & animation frame limits. Never fails open.
 */
export function validateEncodedImage(
  base64,
  mimeType,
  {
    maxBase64Chars = maxPresentationPreviewAssetBytes,
    maxImagePixels = maxPresentationPreviewImagePixels,
    maxAnimationFrames = maxPresentationPreviewAnimationFrames,
  } = {},
) {
  if (typeof base64 !== "string" || base64.length === 0) {
    return { ok: false, reason: "invalid-assets" };
  }
  if (mimeType !== undefined && !isPreviewImageMime(mimeType)) {
    return { ok: false, reason: "invalid-assets" };
  }
  // Check length budget BEFORE running the base64 regex.
  if (base64.length > maxBase64Chars) {
    return { ok: false, reason: "asset-too-large" };
  }
  const bytes = decodeStrictBase64(base64);
  if (!bytes) {
    return { ok: false, reason: "invalid-assets" };
  }
  return validateImageBytes(bytes, mimeType, { maxImagePixels, maxAnimationFrames });
}

export function validateDataImageUrl(
  url,
  options = {},
) {
  if (typeof url !== "string" || url.length === 0) {
    return { ok: false, reason: "invalid-assets" };
  }
  const maxUrlChars = (options.maxBase64Chars ?? maxPresentationPreviewAssetBytes) + 64;
  if (url.length > maxUrlChars) {
    return { ok: false, reason: "asset-too-large" };
  }
  const match = dataImagePrefixPattern.exec(url);
  if (!match) {
    return { ok: false, reason: "invalid-assets" };
  }
  const mimeType = match[1].toLowerCase();
  if (!isPreviewImageMime(mimeType)) {
    return { ok: false, reason: "invalid-assets" };
  }
  const base64 = match[2];
  return validateEncodedImage(base64, mimeType, options);
}

/**
 * Extracts decoded raster dimensions from PNG/GIF/WebP/JPEG headers without
 * decoding pixels. Strictly rejects unrecognized/corrupt headers (returns `undefined`).
 */
export function parseImageHeaderDimensions(base64, mimeType) {
  const checked = validateEncodedImage(base64, mimeType, {
    maxBase64Chars: maxPresentationPreviewAssetBytes,
    maxImagePixels: Number.MAX_SAFE_INTEGER,
    maxAnimationFrames: Number.MAX_SAFE_INTEGER,
  });
  return checked.ok ? { width: checked.width, height: checked.height, frameCount: checked.frameCount } : undefined;
}

export function parsePreviewAssets(raw) {
  if (raw === undefined) return { ok: true, assets: undefined, totalBytes: 0, totalPixels: 0 };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid-assets" };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) return { ok: true, assets: undefined, totalBytes: 0, totalPixels: 0 };
  if (entries.length > maxPresentationPreviewAssetCount) {
    return { ok: false, reason: "asset-too-large" };
  }
  const assets = Object.create(null);
  let totalBytes = 0;
  let totalPixels = 0;
  for (const [name, entry] of entries) {
    if (
      !validAssetNamePattern.test(name) ||
      name === "." || name === ".." || name === "__proto__" || name === "constructor" || name === "prototype"
    ) {
      return { ok: false, reason: "invalid-assets" };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, reason: "invalid-assets" };
    }
    const { data, mimeType } = entry;
    if (!isPreviewImageMime(mimeType) || typeof data !== "string" || data.length === 0) {
      return { ok: false, reason: "invalid-assets" };
    }
    const remainingChars = maxPresentationPreviewAssetBytes - totalBytes;
    if (data.length > remainingChars) {
      return { ok: false, reason: "asset-too-large" };
    }
    const checked = validateEncodedImage(data, mimeType, { maxBase64Chars: remainingChars });
    if (!checked.ok) {
      return { ok: false, reason: checked.reason };
    }
    totalBytes += data.length;
    if (totalPixels + checked.effectivePixels > maxPresentationPreviewSlidePixels) {
      return { ok: false, reason: "asset-too-large" };
    }
    totalPixels += checked.effectivePixels;
    assets[name] = { data, mimeType };
  }
  return { ok: true, assets: { ...assets }, totalBytes, totalPixels };
}

function decodeXmlEntities(value) {
  if (!value.includes("&")) return value;
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|quot|apos|lt|gt));/g, (full, hex, dec, named) => {
    if (hex) {
      const trimmed = hex.replace(/^0+/, "") || "0";
      if (trimmed.length > 6) return full;
      const code = Number.parseInt(trimmed, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const trimmed = dec.replace(/^0+/, "") || "0";
      if (trimmed.length > 7) return full;
      const code = Number.parseInt(trimmed, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    switch (named) {
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      case "lt": return "<";
      case "gt": return ">";
      default: return full;
    }
  });
}

const FORBIDDEN_CSS_FUNCTIONS = new Set([
  "image-set",
  "-webkit-image-set",
  "cross-fade",
  "image",
  "element",
  "src",
]);

function isCssHex(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isCssWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isCssIdentChar(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 || // '-'
    code === 95 || // '_'
    code >= 0x80
  );
}

function consumeCssEscape(input, backslashIndex) {
  const next = backslashIndex + 1;
  if (next >= input.length) return { value: "\uFFFD", end: next };
  const ch = input.charCodeAt(next);
  // CSS Syntax L3: backslash followed by newline inside a string is a line continuation (deleted).
  if (ch === 0x0d && input.charCodeAt(next + 1) === 0x0a) return { value: "", end: next + 2, newline: true };
  if (ch === 0x0a || ch === 0x0d || ch === 0x0c) return { value: "", end: next + 1, newline: true };
  if (isCssHex(ch)) {
    let end = next;
    while (end < input.length && end - next < 6 && isCssHex(input.charCodeAt(end))) end++;
    const code = Number.parseInt(input.slice(next, end), 16);
    // Consume optional single trailing whitespace (CRLF counts as one).
    if (end < input.length) {
      const ws = input.charCodeAt(end);
      if (ws === 0x0d && input.charCodeAt(end + 1) === 0x0a) end += 2;
      else if (isCssWhitespace(ws)) end += 1;
    }
    const decoded =
      !Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(code);
    return { value: decoded, end };
  }
  const cp = input.codePointAt(next);
  return { value: String.fromCodePoint(cp), end: next + (cp > 0xffff ? 2 : 1) };
}

function consumeCssString(input, quoteIndex) {
  const quote = input.charCodeAt(quoteIndex);
  let i = quoteIndex + 1;
  let value = "";
  while (i < input.length) {
    const ch = input.charCodeAt(i);
    if (ch === quote) return { ok: true, value, end: i + 1 };
    if (ch === 0x0a || ch === 0x0d || ch === 0x0c) return { ok: false, value, end: i };
    if (ch === 0x5c) {
      const esc = consumeCssEscape(input, i);
      value += esc.value;
      i = esc.end;
      continue;
    }
    value += input[i++];
  }
  return { ok: true, value, end: i };
}

function consumeCssUnquotedUrl(input, startIndex) {
  let i = startIndex;
  while (i < input.length && isCssWhitespace(input.charCodeAt(i))) i++;
  if (i < input.length && (input.charCodeAt(i) === 0x22 || input.charCodeAt(i) === 0x27)) {
    const str = consumeCssString(input, i);
    if (!str.ok) return { ok: false, end: str.end };
    i = str.end;
    while (i < input.length) {
      const ch = input.charCodeAt(i);
      if (isCssWhitespace(ch)) {
        i++;
      } else if (ch === 0x2f && input.charCodeAt(i + 1) === 0x2a) {
        const close = input.indexOf("*/", i + 2);
        i = close === -1 ? input.length : close + 2;
      } else {
        break;
      }
    }
    if (i < input.length && input.charCodeAt(i) === 0x29) {
      return { ok: true, value: str.value, end: i + 1 };
    }
    return { ok: false, end: i };
  }
  let value = "";
  while (i < input.length) {
    const ch = input.charCodeAt(i);
    if (ch === 0x29) return { ok: true, value: value.trim(), end: i + 1 };
    if (ch === 0x22 || ch === 0x27 || ch === 0x28 || ch <= 0x1f || ch === 0x7f) {
      return { ok: false, end: i };
    }
    if (ch === 0x5c) {
      const esc = consumeCssEscape(input, i);
      if (esc.newline) return { ok: false, end: esc.end };
      value += esc.value;
      i = esc.end;
      continue;
    }
    value += input[i++];
  }
  return { ok: false, end: i };
}

/**
 * Single-pass CSS Syntax Level 3 tokenizer for SVG `<style>` and `style=""` attributes.
 * Handles comments outside strings, CSS hex escapes, and backslash-newline string
 * continuations. Rejects image-loading functions (`image-set`, `-webkit-image-set`,
 * `cross-fade`, `image`, `element`, `src`, `@import`), non-fragment/non-data `url(...)`,
 * and any unvalidated or over-budget `data:` URI inside `url(...)` or CSS strings.
 */
export function validateSvgCssResources(
  cssText,
  {
    initialBytes = 0,
    initialPixels = 0,
    initialUrlCount = 0,
    maxTotalBytes = maxPresentationPreviewAssetBytes,
    maxSlidePixels = maxPresentationPreviewSlidePixels,
  } = {},
) {
  if (typeof cssText !== "string") return { ok: false, reason: "invalid-assets" };
  let totalBytes = initialBytes;
  let totalPixels = initialPixels;
  let urlCount = initialUrlCount;
  const cache = new Map();

  function checkDataUri(uri) {
    urlCount += 1;
    if (urlCount > maxPresentationPreviewImageRefs) {
      return { ok: false, reason: "asset-too-large" };
    }
    let checked = cache.get(uri);
    if (!checked) {
      const remainingChars = maxTotalBytes - totalBytes;
      if (remainingChars <= 0) return { ok: false, reason: "asset-too-large" };
      checked = validateDataImageUrl(uri, { maxBase64Chars: remainingChars });
      if (!checked.ok) return { ok: false, reason: checked.reason };
      const comma = uri.indexOf(",");
      totalBytes += uri.length - comma - 1;
      cache.set(uri, checked);
    }
    if (totalPixels + checked.effectivePixels > maxSlidePixels) {
      return { ok: false, reason: "asset-too-large" };
    }
    totalPixels += checked.effectivePixels;
    return { ok: true };
  }

  let i = 0;
  let bareAccum = "";
  while (i < cssText.length) {
    const ch = cssText.charCodeAt(i);
    // CSS comment outside strings.
    if (ch === 0x2f && cssText.charCodeAt(i + 1) === 0x2a) {
      const close = cssText.indexOf("*/", i + 2);
      i = close === -1 ? cssText.length : close + 2;
      bareAccum += " ";
      continue;
    }
    // CSS string token (outside url(...)).
    if (ch === 0x22 || ch === 0x27) {
      const str = consumeCssString(cssText, i);
      if (!str.ok) return { ok: false, reason: "invalid-assets" };
      i = str.end;
      // Reject any data: URI smuggled as a plain CSS string (e.g. image-set or custom properties).
      if (/data:/i.test(str.value)) {
        return { ok: false, reason: "invalid-assets" };
      }
      bareAccum += " ";
      continue;
    }
    // CSS at-keyword (e.g. @import, @\69 mport).
    if (ch === 0x40) {
      i += 1;
      let keyword = "";
      while (i < cssText.length) {
        const c = cssText.charCodeAt(i);
        if (c === 0x5c) {
          const esc = consumeCssEscape(cssText, i);
          if (esc.newline) break;
          keyword += esc.value;
          i = esc.end;
        } else if (isCssIdentChar(c)) {
          keyword += cssText[i++];
        } else {
          break;
        }
      }
      if (keyword.toLowerCase() === "import") {
        return { ok: false, reason: "invalid-assets" };
      }
      bareAccum += " ";
      continue;
    }
    // CSS identifier or function token.
    if (isCssIdentChar(ch) || ch === 0x5c) {
      let ident = "";
      while (i < cssText.length) {
        const c = cssText.charCodeAt(i);
        if (c === 0x5c) {
          const esc = consumeCssEscape(cssText, i);
          if (esc.newline) {
            i = esc.end;
            continue;
          }
          ident += esc.value;
          i = esc.end;
        } else if (isCssIdentChar(c)) {
          ident += cssText[i++];
        } else {
          break;
        }
      }
      const lower = ident.toLowerCase();
      if (i < cssText.length && cssText.charCodeAt(i) === 0x28) {
        if (FORBIDDEN_CSS_FUNCTIONS.has(lower)) {
          return { ok: false, reason: "invalid-assets" };
        }
        if (lower === "url") {
          const parsedUrl = consumeCssUnquotedUrl(cssText, i + 1);
          if (!parsedUrl.ok) return { ok: false, reason: "invalid-assets" };
          i = parsedUrl.end;
          const target = parsedUrl.value.trim();
          if (target && !target.startsWith("#")) {
            if (!/^data:/i.test(target)) return { ok: false, reason: "invalid-assets" };
            const checked = checkDataUri(target);
            if (!checked.ok) return checked;
          }
          bareAccum += " ";
          continue;
        }
      }
      bareAccum += ident;
      continue;
    }
    bareAccum += cssText[i++];
  }

  // Reject any bare unquoted data: URI remaining outside validated url(...).
  if (/data:/i.test(bareAccum)) {
    return { ok: false, reason: "invalid-assets" };
  }
  return { ok: true, totalBytes, totalPixels, urlCount };
}

function normalizeCssEscapesForScan(value) {
  if (!value.includes("\\")) return value;
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value.charCodeAt(i) === 0x5c) {
      const esc = consumeCssEscape(value, i);
      out += esc.value;
      i = esc.end;
      continue;
    }
    out += value[i++];
  }
  return out;
}

/**
 * Single-pass, strictly monotonic linear XML scanner over an SVG document.
 * Every branch advances the scan cursor strictly forward (never re-scanning any byte).
 * - Skips XML comments (`<!--...-->`), processing instructions (`<?...?>`),
 *   declarations (`<!...>`), CDATA sections (`<![CDATA[...]]>`) outside `<style>`,
 *   and text content outside `<style>`.
 * - Inside `<style>...</style>` (including prefixed `<svg:style>`), preserves
 *   raw CDATA CSS verbatim, strips XML comments (`<!--...-->`) outside CDATA,
 *   and entity-decodes normal text chunks.
 * - Rejects unclosed comments, CDATA, PIs, declarations, tags at EOF, quoted
 *   attribute values, and unclosed `<style>` blocks.
 * - Counts real opening/self-closing elements (`tagCount`) and real `<image>` /
 *   `<feImage>` elements (`imageTagCount`).
 */
const MAX_XML_DEPTH = 256;

function isValidXmlCharCode(cp) {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/**
 * Verifies XML 1.0 entity/character reference well-formedness in text or attribute values:
 * only the 5 predefined XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and
 * valid XML 1.0 numeric character references (`&#...;` / `&#x...;`) are accepted; bare `&`
 * (e.g. `R&D`) and custom/external entities are rejected (matching browser `DOMParser`).
 */
function hasOnlyValidXmlRefs(text) {
  let idx = text.indexOf("&");
  while (idx !== -1) {
    const semi = text.indexOf(";", idx + 1);
    if (semi === -1) return false;
    const ref = text.slice(idx + 1, semi);
    if (ref === "amp" || ref === "lt" || ref === "gt" || ref === "quot" || ref === "apos") {
      idx = text.indexOf("&", semi + 1);
      continue;
    }
    if (ref.startsWith("#x")) {
      const hex = ref.slice(2);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return false;
      const trimmed = hex.replace(/^0+/, "") || "0";
      if (trimmed.length > 6) return false;
      const cp = Number.parseInt(trimmed, 16);
      if (!isValidXmlCharCode(cp)) return false;
      idx = text.indexOf("&", semi + 1);
      continue;
    }
    if (ref.startsWith("#")) {
      const dec = ref.slice(1);
      if (!/^\d+$/.test(dec)) return false;
      const trimmed = dec.replace(/^0+/, "") || "0";
      if (trimmed.length > 7) return false;
      const cp = Number.parseInt(trimmed, 10);
      if (!isValidXmlCharCode(cp)) return false;
      idx = text.indexOf("&", semi + 1);
      continue;
    }
    return false;
  }
  return true;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const UTF8_ENCODER = new TextEncoder();
const utf8ByteLength = value => UTF8_ENCODER.encode(value).byteLength;

/**
 * XML 1.0 §3.3.3 attribute-value normalization for CDATA attributes:
 * - Literal CR/LF/TAB (`\r\n`, `\r`, `\n`, `\t`) normalize to SPACE (`0x20`).
 * - Character references (`&#9;`, `&#xA;`, etc.) decode to their literal code point
 *   WITHOUT being normalized to space.
 * - Predefined XML entity references (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) decode normally.
 */
function normalizeXmlAttrValue(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\r") {
      out += " ";
      i += raw[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "\n" || ch === "\t") {
      out += " ";
      i += 1;
      continue;
    }
    if (ch === "&") {
      const semi = raw.indexOf(";", i + 1);
      if (semi !== -1) {
        const ref = raw.slice(i + 1, semi);
        if (ref === "amp") { out += "&"; i = semi + 1; continue; }
        if (ref === "lt") { out += "<"; i = semi + 1; continue; }
        if (ref === "gt") { out += ">"; i = semi + 1; continue; }
        if (ref === "quot") { out += '"'; i = semi + 1; continue; }
        if (ref === "apos") { out += "'"; i = semi + 1; continue; }
        if (ref.startsWith("#x")) {
          const cp = Number.parseInt(ref.slice(2), 16);
          if (Number.isFinite(cp)) { out += String.fromCodePoint(cp); i = semi + 1; continue; }
        } else if (ref.startsWith("#")) {
          const cp = Number.parseInt(ref.slice(1), 10);
          if (Number.isFinite(cp)) { out += String.fromCodePoint(cp); i = semi + 1; continue; }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// XML 1.0 (5th Ed.) NameStartChar minus ':' (Namespaces 1.0 NCNameStartChar)
function isXmlNCNameStartChar(cp) {
  return (
    (cp >= 0x41 && cp <= 0x5a) || // A-Z
    cp === 0x5f || // _
    (cp >= 0x61 && cp <= 0x7a) || // a-z
    (cp >= 0xc0 && cp <= 0xd6) ||
    (cp >= 0xd8 && cp <= 0xf6) ||
    (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) ||
    (cp >= 0x37f && cp <= 0x1fff) ||
    (cp >= 0x200c && cp <= 0x200d) ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0xeffff)
  );
}

// XML 1.0 (5th Ed.) NameChar minus ':' (Namespaces 1.0 NCNameChar)
function isXmlNCNameChar(cp) {
  return (
    isXmlNCNameStartChar(cp) ||
    cp === 0x2d || // -
    cp === 0x2e || // .
    (cp >= 0x30 && cp <= 0x39) || // 0-9
    cp === 0xb7 ||
    (cp >= 0x300 && cp <= 0x36f) ||
    (cp >= 0x203f && cp <= 0x2040)
  );
}

function isValidXmlNCName(name) {
  if (!name) return false;
  const first = name.codePointAt(0);
  if (!isXmlNCNameStartChar(first)) return false;
  for (let k = first > 0xffff ? 2 : 1; k < name.length; ) {
    const cp = name.codePointAt(k);
    if (!isXmlNCNameChar(cp)) return false;
    k += cp > 0xffff ? 2 : 1;
  }
  return true;
}

function parseXmlQName(raw) {
  const colon = raw.indexOf(":");
  if (colon === -1) {
    return isValidXmlNCName(raw) ? { prefix: "", local: raw } : null;
  }
  const prefix = raw.slice(0, colon);
  const local = raw.slice(colon + 1);
  if (!isValidXmlNCName(prefix) || !isValidXmlNCName(local)) return null;
  return { prefix, local };
}

const isXmlWs = ch => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

// XML 1.0 §2.8 XMLDecl: `<?xml` VersionInfo EncodingDecl? SDDecl? S? `?>` using strictly XML whitespace.
const XML_DECL_RE =
  /^[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*$/;

function applyTextEdits(source, edits, maxSvgBytes) {
  if (edits.length === 0) return { ok: true, svg: source };
  edits.sort((a, b) => a.start - b.start || a.order - b.order);
  const parts = [];
  let cursor = 0;
  let extraBytes = 0;
  let prev2 = "";
  let prev1 = "";
  const appendPart = chunk => {
    if (!chunk) return;
    parts.push(chunk);
    const n = chunk.length;
    if (n >= 2) {
      prev2 = chunk[n - 2];
      prev1 = chunk[n - 1];
    } else {
      prev2 = prev1;
      prev1 = chunk[0];
    }
  };
  const appendSafeBetween = chunk => {
    if (!chunk) return;
    // Deleting a stripped node between `]]` and `>` (or `]` and `]>`) would synthesize an
    // illegal `]]>` sequence in XML CharData; separate with an empty XML comment `<!---->`.
    if (
      (prev2 === "]" && prev1 === "]" && chunk[0] === ">") ||
      (prev1 === "]" && chunk.length >= 2 && chunk[0] === "]" && chunk[1] === ">")
    ) {
      extraBytes += 7;
      appendPart("<!---->");
    }
    appendPart(chunk);
  };
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    if (edit.start > cursor) {
      appendSafeBetween(source.slice(cursor, edit.start));
    }
    if (edit.text) {
      appendPart(edit.text);
    }
    cursor = edit.end;
  }
  if (cursor < source.length) {
    appendSafeBetween(source.slice(cursor));
  }
  const out = parts.join("");
  if (utf8ByteLength(out) > maxSvgBytes) {
    return { ok: false, reason: "asset-too-large" };
  }
  return { ok: true, svg: out };
}

export function scanSvgMarkup(svg, { maxSvgBytes = maxPresentationPreviewSvgBytes } = {}) {
  const styleBodies = [];
  const styleAttrs = [];
  const otherAttrValues = [];
  const passiveMirrorAttrValues = [];
  const referencedAssetNames = new Set();
  const strippedAssetNames = new Set();
  const openTags = [];
  const nsScopeStack = [];
  const edits = [];
  let editSeq = 0;
  let rootCount = 0;
  let tagCount = 0;
  let imageTagCount = 0;
  let nonDataImageRefCount = 0;
  let rootTagStart = -1;
  let rootTagEnd = -1;
  let rootNameEnd = -1;
  let rootPrefix = "";
  let rootHasXlinkXmlns = false;
  let usesUndeclaredXlinkAttr = false;
  let strippedDepth = 0;
  let strippedStart = -1;
  let projectedBytes = utf8ByteLength(svg);
  if (projectedBytes > maxSvgBytes) return { ok: false, reason: "asset-too-large" };

  const recordExternalAssetRef = (targetSet, rawValue) => {
    if (typeof rawValue !== "string" || !rawValue) return;
    const decoded = normalizeXmlAttrValue(rawValue);
    if (!decoded || decoded.startsWith("#") || /^data:/i.test(decoded)) return;
    if (
      validAssetNamePattern.test(decoded) &&
      decoded !== "." &&
      decoded !== ".." &&
      decoded !== "__proto__" &&
      decoded !== "constructor" &&
      decoded !== "prototype"
    ) {
      targetSet.add(decoded);
    }
  };

  const len = svg.length;
  // XML 1.0 §2.2 forbids control chars (except TAB/LF/CR), unpaired surrogates, and U+FFFE/U+FFFF anywhere.
  for (let k = 0; k < len; ) {
    const cp = svg.codePointAt(k);
    if (!isValidXmlCharCode(cp)) return { ok: false };
    k += cp > 0xffff ? 2 : 1;
  }

  const pushEdit = (start, end, text) => {
    const delta = utf8ByteLength(text) - (end > start ? utf8ByteLength(svg.slice(start, end)) : 0);
    projectedBytes += delta;
    // Allow bounded transient headroom while scanning so a valid prolog/epilog or stripped foreign
    // subtree can shrink the document back under `maxSvgBytes`; exact `maxSvgBytes` is enforced at end.
    if (projectedBytes > maxSvgBytes * 2) return false;
    edits.push({ start, end, text, order: editSeq++ });
    return true;
  };
  const hasStyleTag = /<(?:[A-Za-z_][\w.-]*:)?style(?=[\s/>])/i.test(svg);

  let i = 0;

  const resolvePrefixUri = (prefix, tagDeclaredPrefixes) => {
    if (prefix === "xml") return XML_NAMESPACE;
    if (tagDeclaredPrefixes.has(prefix)) return tagDeclaredPrefixes.get(prefix);
    for (let s = nsScopeStack.length - 1; s >= 0; s -= 1) {
      if (nsScopeStack[s].prefixes.has(prefix)) return nsScopeStack[s].prefixes.get(prefix);
    }
    return undefined;
  };

  while (i < len) {
    const lt = svg.indexOf("<", i);
    if (lt === -1) {
      const tail = svg.slice(i);
      if (openTags.length === 0 && /[^ \t\r\n]/.test(tail)) return { ok: false };
      if (openTags.length > 0 && (tail.includes("]]>") || !hasOnlyValidXmlRefs(tail))) return { ok: false };
      break;
    }
    if (lt > i) {
      const segment = svg.slice(i, lt);
      if (openTags.length === 0) {
        if (/[^ \t\r\n]/.test(segment)) return { ok: false };
      } else if (segment.includes("]]>") || !hasOnlyValidXmlRefs(segment)) {
        return { ok: false };
      }
    }
    i = lt;

    // XML comment: <!-- ... --> (XML 1.0 forbids `--` inside comments and trailing `-` before `-->`)
    if (svg.startsWith("<!--", i)) {
      const end = svg.indexOf("-->", i + 4);
      if (end === -1) return { ok: false };
      const body = svg.slice(i + 4, end);
      if (body.includes("--") || body.endsWith("-")) return { ok: false };
      i = end + 3;
      continue;
    }

    // CDATA outside <style>: <![CDATA[ ... ]]> (only legal inside an open element)
    if (svg.startsWith("<![CDATA[", i)) {
      if (openTags.length === 0) return { ok: false };
      const end = svg.indexOf("]]>", i + 9);
      if (end === -1) return { ok: false };
      i = end + 3;
      continue;
    }

    // Processing instruction: <?target ...?> (XML 1.0 §2.6 + §2.8 strict XMLDecl & XML whitespace)
    if (svg.startsWith("<?", i)) {
      const end = svg.indexOf("?>", i + 2);
      if (end === -1) return { ok: false };
      let tEnd = i + 2;
      while (tEnd < end && !isXmlWs(svg[tEnd])) tEnd += 1;
      const piTarget = svg.slice(i + 2, tEnd);
      if (!isValidXmlNCName(piTarget)) return { ok: false };
      if (piTarget.toLowerCase() === "xml") {
        if (i !== 0 || piTarget !== "xml" || !XML_DECL_RE.test(svg.slice(tEnd, end))) {
          return { ok: false };
        }
      }
      i = end + 2;
      continue;
    }

    // Disable DTD (`<!DOCTYPE`) and entity declarations (`<!ENTITY`) completely.
    if (svg.startsWith("<!", i)) {
      return { ok: false };
    }

    // Closing tag: </Name S?> (XML 1.0 §3.1: NO whitespace allowed after `</`; only XML S before `>`)
    if (svg.startsWith("</", i)) {
      const gt = svg.indexOf(">", i + 2);
      if (gt === -1) return { ok: false };
      const rawCloseSlice = svg.slice(i + 2, gt);
      if (!rawCloseSlice || isXmlWs(rawCloseSlice[0]) || openTags.length === 0) {
        return { ok: false };
      }
      let closeEndIdx = rawCloseSlice.length;
      while (closeEndIdx > 0 && isXmlWs(rawCloseSlice[closeEndIdx - 1])) closeEndIdx -= 1;
      const closeName = rawCloseSlice.slice(0, closeEndIdx);
      const popped = openTags.pop();
      if (popped.rawTagName !== closeName) {
        return { ok: false };
      }
      if (openTags.length === 0) {
        rootTagEnd = gt + 1;
      }
      nsScopeStack.pop();
      if (strippedDepth > 0) {
        strippedDepth -= 1;
        if (strippedDepth === 0) {
          if (!pushEdit(strippedStart, gt + 1, "")) return { ok: false, reason: "asset-too-large" };
          strippedStart = -1;
        }
      } else if (popped.rewrittenName) {
        if (!pushEdit(i + 2, gt, popped.rewrittenName)) return { ok: false, reason: "asset-too-large" };
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag (XML 1.0 5th Ed. QName, including valid Unicode NCNames)
    if (i + 1 < len && isXmlNCNameStartChar(svg.codePointAt(i + 1))) {
      const tagStart = i;
      const tagNameStart = i + 1;
      let j = tagNameStart;
      while (j < len && !isXmlWs(svg[j]) && !/[/>"'<=]/.test(svg[j])) j += 1;
      const tagNameEnd = j;
      const rawTagName = svg.slice(tagNameStart, tagNameEnd);
      const parsedTag = parseXmlQName(rawTagName);
      if (!parsedTag || parsedTag.prefix === "xmlns") {
        return { ok: false };
      }
      const tagElementPrefix = parsedTag.prefix;
      const exactLocalTagName = parsedTag.local;
      const localTagName = exactLocalTagName.toLowerCase();

      const isRootTag = openTags.length === 0;
      if (isRootTag) {
        rootCount += 1;
        // XML/SVG root element name is case-sensitive ("svg"); reject multiple roots or wrong case/tag.
        if (rootCount > 1 || exactLocalTagName !== "svg") return { ok: false };
        rootTagStart = tagStart;
        if (tagStart > 0) {
          // Strip validated XML prolog (XMLDecl, comments, PIs, whitespace) before `<svg>` so
          // native `svg-slide.js` always receives the real root element directly.
          if (!pushEdit(0, tagStart, "")) return { ok: false, reason: "asset-too-large" };
        }
        if (tagElementPrefix) {
          rootPrefix = tagElementPrefix;
        }
        rootNameEnd = tagNameEnd;
      }

      let closed = false;
      let selfClosing = false;
      let rootPrefixXmlnsMatched = false;
      let explicitDefaultNs;
      let explicitDefaultNsSpan;
      let hasPlainHref = false;
      let plainHrefValue;
      let plainHrefSpan;
      let hasNonEmptyPlainHref = false;
      const seenAttrs = new Set();
      const tagDeclaredPrefixes = new Map();
      const tagPrefixedAttrs = [];
      const tagAttrEntries = [];
      while (j < len) {
        const wsStart = j;
        while (j < len && isXmlWs(svg[j])) j += 1;
        if (j >= len) break;
        if (svg[j] === ">") {
          closed = true;
          j += 1;
          break;
        }
        if (svg[j] === "/" && svg[j + 1] === ">") {
          closed = true;
          selfClosing = true;
          j += 2;
          break;
        }
        if (j === wsStart) return { ok: false };
        const nameStart = j;
        if (!isXmlNCNameStartChar(svg.codePointAt(j))) return { ok: false };
        while (j < len && !isXmlWs(svg[j]) && !/[=/>"'<]/.test(svg[j])) j += 1;
        const nameEnd = j;
        const rawAttrName = svg.slice(nameStart, nameEnd);
        const parsedAttr = parseXmlQName(rawAttrName);
        if (!parsedAttr || seenAttrs.has(rawAttrName)) return { ok: false };
        seenAttrs.add(rawAttrName);
        const attrName = rawAttrName.toLowerCase();
        while (j < len && isXmlWs(svg[j])) j += 1;
        if (svg[j] !== "=") return { ok: false };
        j += 1;
        while (j < len && isXmlWs(svg[j])) j += 1;
        if (svg[j] !== '"' && svg[j] !== "'") return { ok: false };
        const q = svg[j++];
        const valStart = j;
        const valEnd = svg.indexOf(q, j);
        if (valEnd === -1) return { ok: false };
        const value = svg.slice(valStart, valEnd);
        if (value.includes("<") || !hasOnlyValidXmlRefs(value)) return { ok: false };
        j = valEnd + 1;

        if (rawAttrName === "xmlns") {
          const decodedNs = normalizeXmlAttrValue(value);
          if (decodedNs === XML_NAMESPACE || decodedNs === XMLNS_NAMESPACE) return { ok: false };
          explicitDefaultNs = decodedNs;
          explicitDefaultNsSpan = { start: nameStart, end: j };
          // Only unprefixed `<svg>` depends on default `xmlns` for its own namespace;
          // prefixed `<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns="">` is valid XML.
          if (isRootTag && !rootPrefix) {
            if (decodedNs !== SVG_NAMESPACE) return { ok: false };
          }
        } else if (parsedAttr.prefix === "xmlns") {
          const declaredPrefix = parsedAttr.local;
          if (declaredPrefix === "xmlns") {
            return { ok: false };
          }
          const decodedNs = normalizeXmlAttrValue(value);
          // XML Namespaces 1.0 forbids empty URI for prefixed namespace declarations (xmlns:p="").
          if (!decodedNs) return { ok: false };
          if (declaredPrefix === "xml" && decodedNs !== XML_NAMESPACE) return { ok: false };
          if (declaredPrefix !== "xml" && decodedNs === XML_NAMESPACE) return { ok: false };
          if (decodedNs === XMLNS_NAMESPACE) return { ok: false };
          if (isRootTag) {
            if (rootPrefix && declaredPrefix === rootPrefix) {
              if (decodedNs !== SVG_NAMESPACE) return { ok: false };
              rootPrefixXmlnsMatched = true;
            }
            if (declaredPrefix === "xlink") {
              rootHasXlinkXmlns = true;
            }
          }
          tagDeclaredPrefixes.set(declaredPrefix, decodedNs);
        } else if (parsedAttr.prefix) {
          tagPrefixedAttrs.push({
            rawAttrName,
            prefix: parsedAttr.prefix,
            local: parsedAttr.local,
            wsStart,
            nameStart,
            nameEnd,
            valStart,
            valEnd,
            attrEnd: j,
            value,
          });
        } else if (rawAttrName === "href") {
          hasPlainHref = true;
          plainHrefValue = value;
          plainHrefSpan = { valStart, valEnd };
          if (normalizeXmlAttrValue(value).trim().length > 0) {
            hasNonEmptyPlainHref = true;
          }
        }

        if (attrName === "style") {
          tagAttrEntries.push({ kind: "style", rawAttrName, value });
        } else if (value) {
          tagAttrEntries.push({ kind: "other", rawAttrName, value });
        }
      }

      if (!closed) return { ok: false };
      if (isRootTag && rootPrefix && !rootPrefixXmlnsMatched) return { ok: false };
      // Verify all element and attribute namespace prefixes are bound in XML lexical scope AND
      // that no two prefixed attributes expand to the same (namespaceURI, localName) pair
      // (XML Namespaces 1.0 §6.3, matching Chromium DOMParser("image/svg+xml")).
      let tagElementUri;
      if (tagElementPrefix) {
        tagElementUri = resolvePrefixUri(tagElementPrefix, tagDeclaredPrefixes);
        if (tagElementUri === undefined) return { ok: false };
      }
      const seenExpandedAttrs = new Set();
      const resolvedPrefixedAttrs = [];
      let hasNonEmptyXlinkHref = false;
      let effectiveXlinkHrefValue;
      let effectiveXlinkHrefSpan;
      for (const entry of tagPrefixedAttrs) {
        let uri = resolvePrefixUri(entry.prefix, tagDeclaredPrefixes);
        if (uri === undefined) {
          if (entry.prefix === "xlink") {
            usesUndeclaredXlinkAttr = true;
            uri = XLINK_NAMESPACE;
          } else {
            return { ok: false };
          }
        }
        const expanded = `${uri}\0${entry.local}`;
        if (seenExpandedAttrs.has(expanded)) return { ok: false };
        seenExpandedAttrs.add(expanded);
        if (uri === XLINK_NAMESPACE && entry.local === "href") {
          effectiveXlinkHrefValue = entry.value;
          effectiveXlinkHrefSpan = { valStart: entry.valStart, valEnd: entry.valEnd };
          if (normalizeXmlAttrValue(entry.value).trim().length > 0) {
            hasNonEmptyXlinkHref = true;
          }
        }
        resolvedPrefixedAttrs.push({ ...entry, uri });
      }

      // Compute original vs canonical output default namespace so prefixed SVG elements
      // (`<s:svg>`, `<s:rect>`) are canonicalized to unprefixed SVG tags for the native
      // `svg-slide.js` compiler, while non-SVG-namespace subtrees and inert `<image>` elements
      // with no effective SVG `href` (e.g. shadowed `xmlns:xlink="urn:metadata"`) are stripped so
      // browser cover and native compiler stay 100% aligned with zero gray placeholders.
      const parentScope = nsScopeStack.length > 0 ? nsScopeStack[nsScopeStack.length - 1] : null;
      const parentOrigDefaultNs = parentScope ? parentScope.origDefaultNs : "";
      const parentOutDefaultNs = parentScope ? parentScope.outDefaultNs : "";
      const origElementNs = tagElementPrefix
        ? tagElementUri
        : (explicitDefaultNs !== undefined ? explicitDefaultNs : (isRootTag ? SVG_NAMESPACE : parentOrigDefaultNs));
      const origNextDefaultNs =
        explicitDefaultNs !== undefined
          ? explicitDefaultNs
          : (isRootTag && !rootPrefix ? SVG_NAMESPACE : parentOrigDefaultNs);
      let outNextDefaultNs = explicitDefaultNs !== undefined ? explicitDefaultNs : parentOutDefaultNs;
      let rewrittenName;
      let isOutermostStripped = false;
      const hasEffectiveImageHref = hasPlainHref ? hasNonEmptyPlainHref : hasNonEmptyXlinkHref;

      if (strippedDepth > 0) {
        // Inside an already-stripped subtree: validate XML well-formedness & namespaces only;
        // record any external hrefs so stripped-only assets never fail or charge the slide.
        if (hasPlainHref) recordExternalAssetRef(strippedAssetNames, plainHrefValue);
        for (const attr of resolvedPrefixedAttrs) {
          if (attr.local === "href") recordExternalAssetRef(strippedAssetNames, attr.value);
        }
      } else if (
        !isRootTag &&
        (origElementNs !== SVG_NAMESPACE || (exactLocalTagName === "image" && !hasEffectiveImageHref))
      ) {
        isOutermostStripped = true;
        if (hasPlainHref) recordExternalAssetRef(strippedAssetNames, plainHrefValue);
        for (const attr of resolvedPrefixedAttrs) {
          if (attr.local === "href") recordExternalAssetRef(strippedAssetNames, attr.value);
        }
      } else {
        if (isRootTag && !rootPrefix && explicitDefaultNs === undefined) {
          if (!pushEdit(tagNameEnd, tagNameEnd, ` xmlns="${SVG_NAMESPACE}"`)) {
            return { ok: false, reason: "asset-too-large" };
          }
          outNextDefaultNs = SVG_NAMESPACE;
        } else if (tagElementPrefix && origElementNs === SVG_NAMESPACE) {
          rewrittenName = exactLocalTagName;
          if (!pushEdit(tagNameStart, tagNameEnd, exactLocalTagName)) {
            return { ok: false, reason: "asset-too-large" };
          }
          if (explicitDefaultNsSpan) {
            if (explicitDefaultNs !== SVG_NAMESPACE) {
              if (!pushEdit(explicitDefaultNsSpan.start, explicitDefaultNsSpan.end, `xmlns="${SVG_NAMESPACE}"`)) {
                return { ok: false, reason: "asset-too-large" };
              }
            }
          } else if (parentOutDefaultNs !== SVG_NAMESPACE) {
            if (!pushEdit(tagNameEnd, tagNameEnd, ` xmlns="${SVG_NAMESPACE}"`)) {
              return { ok: false, reason: "asset-too-large" };
            }
          }
          outNextDefaultNs = SVG_NAMESPACE;
        }

        // Canonicalize XLink `href` attributes by (namespaceURI, localName) on kept SVG elements so
        // browser `DOMParser` and native `svg-slide.js` resolve references identically:
        // - If plain `href` is present, remove any shadowed XLink `href` (SVG 2 precedence) and exclude it from image validation.
        // - If a non-`xlink` alias (`a:href`) is bound to XLink NS and no plain `href` exists, rewrite `a:href` -> `href`.
        // - If any prefixed `*:href` is bound to a non-XLink namespace (shadowed `xlink:href` OR foreign `a:href`), strip it and exclude it.
        const strippedAttrNames = new Set();
        for (const attr of resolvedPrefixedAttrs) {
          if (attr.local !== "href") continue;
          if (attr.uri === XLINK_NAMESPACE) {
            if (hasPlainHref) {
              strippedAttrNames.add(attr.rawAttrName);
              recordExternalAssetRef(strippedAssetNames, attr.value);
              const decodedXlinkVal = normalizeXmlAttrValue(attr.value).trim();
              const safeToMirrorXlink =
                hasStyleTag &&
                !seenAttrs.has("data-odx-orig-xlink-href") &&
                projectedBytes + ("data-odx-orig-xlink-href".length - (attr.nameEnd - attr.nameStart)) <= maxSvgBytes &&
                ((!/[\\(]|@import/i.test(decodedXlinkVal) &&
                  !/^(?:https?:|file:|javascript:|vbscript:|data:)/i.test(decodedXlinkVal)) ||
                  (/^data:/i.test(decodedXlinkVal) && validateDataImageUrl(decodedXlinkVal).ok));
              if (safeToMirrorXlink) {
                seenAttrs.add("data-odx-orig-xlink-href");
                if (!pushEdit(attr.nameStart, attr.nameEnd, "data-odx-orig-xlink-href")) {
                  return { ok: false, reason: "asset-too-large" };
                }
              } else if (!pushEdit(attr.wsStart, attr.attrEnd, "")) {
                return { ok: false, reason: "asset-too-large" };
              }
            } else if (attr.prefix !== "xlink") {
              if (!pushEdit(attr.nameStart, attr.nameEnd, "href")) {
                return { ok: false, reason: "asset-too-large" };
              }
            }
          } else {
            strippedAttrNames.add(attr.rawAttrName);
            recordExternalAssetRef(strippedAssetNames, attr.value);
            if (!pushEdit(attr.wsStart, attr.attrEnd, "")) {
              return { ok: false, reason: "asset-too-large" };
            }
          }
        }
        if (exactLocalTagName === "image" || exactLocalTagName === "feImage") {
          const effVal = hasPlainHref ? plainHrefValue : effectiveXlinkHrefValue;
          const effSpan = hasPlainHref ? plainHrefSpan : effectiveXlinkHrefSpan;
          const decodedEffVal = effVal !== undefined ? normalizeXmlAttrValue(effVal) : "";
          if (!/^data:image\//i.test(decodedEffVal.trim())) {
            nonDataImageRefCount += 1;
          }
          if (effVal !== undefined) {
            recordExternalAssetRef(referencedAssetNames, effVal);
            // XML 1.0 §3.3.3 normalizes literal CR/LF/TAB in attribute values to space; rewrite
            // them in kept image `href` values so `svg-slide.js` resolves the exact same asset key
            // as browser `DOMParser` and the manifest filter.
            if (effSpan && /[\r\n\t]/.test(effVal)) {
              if (!pushEdit(effSpan.valStart, effSpan.valEnd, effVal.replace(/\r\n|[\r\n\t]/g, " "))) {
                return { ok: false, reason: "asset-too-large" };
              }
            }
          }
        }
        for (const entry of tagAttrEntries) {
          if (strippedAttrNames.has(entry.rawAttrName)) continue;
          if (entry.kind === "style") styleAttrs.push(entry.value);
          else if (entry.rawAttrName === "data-odx-orig-xlink-href") passiveMirrorAttrValues.push(entry.value);
          else otherAttrValues.push(entry.value);
        }
      }

      if (strippedDepth === 0 && !isOutermostStripped) {
        tagCount += 1;
        if (localTagName === "image" || localTagName === "feimage") {
          imageTagCount += 1;
        }
      }
      i = j;

      if (strippedDepth === 0 && !isOutermostStripped && exactLocalTagName === "style" && !selfClosing) {
        const chunks = [];
        let closeEnd = -1;
        let closeNameStart = -1;
        let closeNameEnd = -1;
        let cursor = i;
        while (cursor < len) {
          const nextLt = svg.indexOf("<", cursor);
          if (nextLt === -1) return { ok: false };
          if (nextLt > cursor) {
            const rawText = svg.slice(cursor, nextLt);
            if (rawText.includes("]]>") || !hasOnlyValidXmlRefs(rawText)) return { ok: false };
            chunks.push(decodeXmlEntities(rawText));
          }
          if (svg.startsWith("<![CDATA[", nextLt)) {
            const cdataEnd = svg.indexOf("]]>", nextLt + 9);
            if (cdataEnd === -1) return { ok: false };
            chunks.push(svg.slice(nextLt + 9, cdataEnd));
            cursor = cdataEnd + 3;
            continue;
          }
          if (svg.startsWith("<!--", nextLt)) {
            const commentEnd = svg.indexOf("-->", nextLt + 4);
            if (commentEnd === -1) return { ok: false };
            const commentBody = svg.slice(nextLt + 4, commentEnd);
            if (commentBody.includes("--") || commentBody.endsWith("-")) return { ok: false };
            cursor = commentEnd + 3;
            continue;
          }
          if (svg.startsWith("<?", nextLt)) {
            const piEnd = svg.indexOf("?>", nextLt + 2);
            if (piEnd === -1) return { ok: false };
            let tEnd = nextLt + 2;
            while (tEnd < piEnd && !isXmlWs(svg[tEnd])) tEnd += 1;
            const piTarget = svg.slice(nextLt + 2, tEnd);
            if (!isValidXmlNCName(piTarget) || piTarget.toLowerCase() === "xml") return { ok: false };
            cursor = piEnd + 2;
            continue;
          }
          if (svg[nextLt + 1] === "/") {
            const gt = svg.indexOf(">", nextLt + 2);
            if (gt === -1) return { ok: false };
            const rawCloseSlice = svg.slice(nextLt + 2, gt);
            if (!rawCloseSlice || isXmlWs(rawCloseSlice[0])) return { ok: false };
            let closeEndIdx = rawCloseSlice.length;
            while (closeEndIdx > 0 && isXmlWs(rawCloseSlice[closeEndIdx - 1])) closeEndIdx -= 1;
            const closeName = rawCloseSlice.slice(0, closeEndIdx);
            if (closeName !== rawTagName) return { ok: false };
            closeNameStart = nextLt + 2;
            closeNameEnd = gt;
            closeEnd = gt + 1;
            break;
          }
          // Raw unescaped `<` outside CDATA/comments/PIs in XML `<style>` is malformed XML.
          return { ok: false };
        }
        if (closeEnd === -1) return { ok: false };
        if (rewrittenName) {
          if (!pushEdit(closeNameStart, closeNameEnd, rewrittenName)) return { ok: false, reason: "asset-too-large" };
        }
        styleBodies.push(chunks.join(""));
        i = closeEnd;
      } else if (selfClosing) {
        if (isRootTag) {
          rootTagEnd = i;
        }
        if (isOutermostStripped) {
          if (!pushEdit(tagStart, i, "")) return { ok: false, reason: "asset-too-large" };
        }
      } else {
        if (openTags.length >= MAX_XML_DEPTH) return { ok: false };
        if (isOutermostStripped) {
          strippedDepth = 1;
          strippedStart = tagStart;
        } else if (strippedDepth > 0) {
          strippedDepth += 1;
        }
        openTags.push({ rawTagName, rewrittenName });
        nsScopeStack.push({
          prefixes: tagDeclaredPrefixes,
          origDefaultNs: origNextDefaultNs,
          outDefaultNs: outNextDefaultNs,
        });
      }
      continue;
    }

    // Raw unescaped `<` in XML text content is malformed XML.
    return { ok: false };
  }

  if (openTags.length !== 0 || rootCount !== 1 || tagCount === 0 || rootNameEnd < 0 || rootTagStart < 0 || rootTagEnd < 0) {
    return { ok: false };
  }

  if (rootTagEnd < len) {
    // Strip validated epilog (trailing comments, PIs, whitespace) after the closing `</svg>` root.
    if (!pushEdit(rootTagEnd, len, "")) {
      return { ok: false, reason: "asset-too-large" };
    }
  }
  if (usesUndeclaredXlinkAttr && !rootHasXlinkXmlns) {
    if (!pushEdit(rootNameEnd, rootNameEnd, ` xmlns:xlink="${XLINK_NAMESPACE}"`)) {
      return { ok: false, reason: "asset-too-large" };
    }
  }
  if (projectedBytes > maxSvgBytes) {
    return { ok: false, reason: "asset-too-large" };
  }
  const applied = applyTextEdits(svg, edits, maxSvgBytes);
  if (!applied.ok) return applied;

  for (const name of referencedAssetNames) {
    strippedAssetNames.delete(name);
  }

  return {
    ok: true,
    svg: applied.svg,
    styleBodies,
    styleAttrs,
    otherAttrValues,
    passiveMirrorAttrValues,
    tagCount,
    imageTagCount,
    nonDataImageRefCount,
    referencedAssetNames,
    strippedAssetNames,
  };
}

/**
 * Validates XML well-formedness and SVG root namespace, normalizing an omitted
 * default `xmlns="http://www.w3.org/2000/svg"` (and `xmlns:xlink` when `xlink:*`
 * is used) so Kit and browser `DOMParser("image/svg+xml")` always operate on the
 * exact same SVG markup.
 */
export function normalizePreviewSvg(svg) {
  if (typeof svg !== "string" || !svg.trim()) {
    return { ok: false, reason: "invalid-assets" };
  }
  const scanned = scanSvgMarkup(svg);
  if (!scanned.ok) return { ok: false, reason: scanned.reason ?? "invalid-assets" };
  return { ok: true, svg: scanned.svg };
}

function validateScannedSvgInlineImages(
  scanned,
  { initialBytes = 0, initialPixels = 0, maxTotalBytes = maxPresentationPreviewAssetBytes, maxSlidePixels = maxPresentationPreviewSlidePixels } = {},
) {
  let totalBytes = initialBytes;
  let totalPixels = initialPixels;
  let inlineCount = scanned.nonDataImageRefCount ?? 0;
  if (inlineCount > maxPresentationPreviewImageRefs) {
    return { ok: false, reason: "asset-too-large" };
  }

  // 1. Validate every real <style>...</style> block (CDATA preserved, XML comments stripped, entities decoded).
  for (const body of scanned.styleBodies) {
    const res = validateSvgCssResources(body, {
      initialBytes: totalBytes,
      initialPixels: totalPixels,
      initialUrlCount: inlineCount,
      maxTotalBytes,
      maxSlidePixels,
    });
    if (!res.ok) return res;
    totalBytes = res.totalBytes;
    totalPixels = res.totalPixels;
    inlineCount = res.urlCount;
  }

  // 2. Validate every real style="..." / style='...' attribute on markup tags.
  for (const rawStyle of scanned.styleAttrs) {
    const res = validateSvgCssResources(decodeXmlEntities(rawStyle), {
      initialBytes: totalBytes,
      initialPixels: totalPixels,
      initialUrlCount: inlineCount,
      maxTotalBytes,
      maxSlidePixels,
    });
    if (!res.ok) return res;
    totalBytes = res.totalBytes;
    totalPixels = res.totalPixels;
    inlineCount = res.urlCount;
  }

  // 3. Validate all other real markup tag attribute values (never text prose, XML comments, or CDATA).
  const cache = new Map();
  for (const rawValue of scanned.otherAttrValues) {
    const normalized = normalizeCssEscapesForScan(decodeXmlEntities(rawValue));
    if (/(?:^|[^a-z0-9_-])(?:-webkit-)?(?:image-set|cross-fade)\s*\(/i.test(normalized)) {
      return { ok: false, reason: "invalid-assets" };
    }
    const matches = normalized.match(/data:[^"'\s)<>]+/gi);
    if (!matches || matches.length === 0) continue;
    for (const uri of matches) {
      if (!/^data:image\//i.test(uri)) continue;
      inlineCount += 1;
      if (inlineCount > maxPresentationPreviewImageRefs) {
        return { ok: false, reason: "asset-too-large" };
      }
      let checked = cache.get(uri);
      if (!checked) {
        const remainingChars = maxTotalBytes - totalBytes;
        if (remainingChars <= 0) return { ok: false, reason: "asset-too-large" };
        checked = validateDataImageUrl(uri, { maxBase64Chars: remainingChars });
        if (!checked.ok) return { ok: false, reason: checked.reason };
        const comma = uri.indexOf(",");
        totalBytes += uri.length - comma - 1;
        cache.set(uri, checked);
      }
      if (totalPixels + checked.effectivePixels > maxSlidePixels) {
        return { ok: false, reason: "asset-too-large" };
      }
      totalPixels += checked.effectivePixels;
    }
  }
  // 4. Validate passive `data-odx-orig-xlink-href` mirrors preserved from shadowed dual-attribute
  // elements without double-charging `inlineCount` or `totalPixels` on repeated passes (R72 P2-2).
  for (const rawValue of scanned.passiveMirrorAttrValues ?? []) {
    const decoded = decodeXmlEntities(rawValue);
    const normalized = normalizeCssEscapesForScan(decoded);
    if (/(?:^|[^a-z0-9_-])(?:-webkit-)?(?:image-set|cross-fade)\s*\(/i.test(normalized)) {
      return { ok: false, reason: "invalid-assets" };
    }
    const trimmed = decoded.trim();
    if (/^data:/i.test(trimmed)) {
      let checked = cache.get(trimmed);
      if (!checked) {
        checked = validateDataImageUrl(trimmed);
        if (!checked.ok) return { ok: false, reason: checked.reason };
        cache.set(trimmed, checked);
      }
      continue;
    }
    if (/[\\(]|@import/i.test(trimmed) || /^(?:https?:|file:|javascript:|vbscript:)/i.test(trimmed)) {
      return { ok: false, reason: "invalid-assets" };
    }
  }
  return {
    ok: true,
    svg: scanned.svg,
    inlineCount,
    totalBytes,
    totalPixels,
    tagCount: scanned.tagCount,
    imageTagCount: scanned.imageTagCount,
    referencedAssetNames: [...scanned.referencedAssetNames],
    strippedAssetNames: [...scanned.strippedAssetNames],
  };
}

/**
 * Validates all inline `data:image/...` URIs AND CSS `<style>`/`style=""` resources
 * present in an SVG document (including XML-entity-encoded, CSS-escaped, and
 * CSS line-continued URIs, `<feImage>`, `image-set()`, and CSS `url(...)`) against
 * the same strict image byte, pixel, format, and animation budgets used for external assets.
 */
export function validateSvgInlineImages(
  svg,
  options = {},
) {
  if (typeof svg !== "string") return { ok: false, reason: "invalid-assets" };
  const scanned = scanSvgMarkup(svg);
  if (!scanned.ok) return { ok: false, reason: scanned.reason ?? "invalid-assets" };
  return validateScannedSvgInlineImages(scanned, options);
}

/**
 * Unified validator for a preview slide's external `assets` AND inline
 * `data:image/...` URIs in `svg`, returning canonical namespace-normalized SVG.
 * Any asset referenced solely by stripped non-SVG/inert elements or stripped
 * shadowed/foreign `*:href` attributes is dropped before asset validation and
 * budget accounting so stripped markup can never charge or reject the slide.
 */
export function validateSlidePreviewImages(svg, rawAssets) {
  if (typeof svg !== "string") return { ok: false, reason: "invalid-assets" };
  const scanned = scanSvgMarkup(svg);
  if (!scanned.ok) return { ok: false, reason: scanned.reason ?? "invalid-assets" };
  let effectiveRawAssets = rawAssets;
  if (
    rawAssets !== null &&
    typeof rawAssets === "object" &&
    !Array.isArray(rawAssets) &&
    scanned.strippedAssetNames.size > 0
  ) {
    const filtered = Object.create(null);
    for (const [name, entry] of Object.entries(rawAssets)) {
      if (scanned.strippedAssetNames.has(name)) continue;
      filtered[name] = entry;
    }
    effectiveRawAssets = filtered;
  }
  const parsed = parsePreviewAssets(effectiveRawAssets);
  if (!parsed.ok) return parsed;
  const inline = validateScannedSvgInlineImages(scanned, {
    initialBytes: parsed.totalBytes,
    initialPixels: parsed.totalPixels,
  });
  if (!inline.ok) return inline;
  return {
    ok: true,
    svg: inline.svg,
    assets: parsed.assets,
    totalBytes: inline.totalBytes,
    totalPixels: inline.totalPixels,
  };
}
