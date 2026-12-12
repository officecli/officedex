export declare const maxPresentationPreviewSlides: 200;
export declare const maxPresentationPreviewSvgBytes: number;
export declare const maxPresentationPreviewAssetBytes: number;
export declare const maxPresentationPreviewAssetCount: 16;
export declare const maxPresentationPreviewImageRefs: 32;
export declare const maxPresentationPreviewImagePixels: 16777216;
export declare const maxPresentationPreviewSlidePixels: 33554432;
export declare const maxPresentationPreviewAnimationFrames: 16;
export declare const maxPresentationPreviewWireBytes: number;
export declare const maxPresentationPreviewTaskBytes: number;
export declare const maxPresentationPreviewFrameChars: number;

export declare const previewImageMimeTypes: readonly ["image/png", "image/jpeg", "image/gif", "image/webp"];
export type PreviewImageMime = (typeof previewImageMimeTypes)[number];
export type PreviewImageAsset = { data: string; mimeType: PreviewImageMime };

export type ImageValidationSuccess = {
  ok: true;
  mimeType: PreviewImageMime;
  width: number;
  height: number;
  frameCount: number;
  effectivePixels: number;
  decodedBytes: number;
};

export type ImageValidationFailure = {
  ok: false;
  reason: "asset-too-large" | "invalid-assets";
};

export type ImageValidationResult = ImageValidationSuccess | ImageValidationFailure;

export declare function isPreviewImageMime(value: unknown): value is PreviewImageMime;
export declare function isStrictBase64(value: unknown): value is string;
export declare function decodeStrictBase64(base64: string): Uint8Array | undefined;
export declare function detectImageMimeFromBytes(bytes: Uint8Array): PreviewImageMime | undefined;
export declare function parseImageBytesInfo(
  bytes: Uint8Array,
  expectedMimeType?: PreviewImageMime,
  options?: { maxAnimationFrames?: number },
): { mimeType: PreviewImageMime; width: number; height: number; frameCount: number } | undefined;
export declare function validateImageBytes(
  bytes: Uint8Array,
  expectedMimeType?: PreviewImageMime,
  options?: { maxImagePixels?: number; maxAnimationFrames?: number },
): ImageValidationResult;
export declare function validateEncodedImage(
  base64: string,
  mimeType?: PreviewImageMime,
  options?: { maxBase64Chars?: number; maxImagePixels?: number; maxAnimationFrames?: number },
): ImageValidationResult;
export declare function validateDataImageUrl(
  url: string,
  options?: { maxBase64Chars?: number; maxImagePixels?: number; maxAnimationFrames?: number },
): ImageValidationResult;
export declare function parseImageHeaderDimensions(
  base64: string,
  mimeType: PreviewImageMime,
): { width: number; height: number; frameCount: number } | undefined;
export declare function parsePreviewAssets(
  raw: unknown,
):
  | { ok: true; assets: Record<string, PreviewImageAsset> | undefined; totalBytes: number; totalPixels: number }
  | ImageValidationFailure;
export declare function validateSvgCssResources(
  cssText: string,
  options?: { initialBytes?: number; initialPixels?: number; initialUrlCount?: number; maxTotalBytes?: number; maxSlidePixels?: number },
):
  | { ok: true; totalBytes: number; totalPixels: number; urlCount: number }
  | ImageValidationFailure;
export declare function normalizePreviewSvg(
  svg: string,
): { ok: true; svg: string } | ImageValidationFailure;
export declare function validateSvgInlineImages(
  svg: string,
  options?: { initialBytes?: number; initialPixels?: number; maxTotalBytes?: number; maxSlidePixels?: number },
):
  | {
      ok: true;
      svg: string;
      inlineCount: number;
      totalBytes: number;
      totalPixels: number;
      tagCount: number;
      imageTagCount: number;
      referencedAssetNames: string[];
      strippedAssetNames: string[];
    }
  | ImageValidationFailure;
export declare function validateSlidePreviewImages(
  svg: string,
  rawAssets: unknown,
):
  | { ok: true; svg: string; assets: Record<string, PreviewImageAsset> | undefined; totalBytes: number; totalPixels: number }
  | ImageValidationFailure;
