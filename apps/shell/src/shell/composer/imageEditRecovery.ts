import { CAMERA_FIELDS, IMAGE_RATIOS, IMAGE_RESOLUTIONS, IMAGE_STYLES } from "../../shared/imageGeneration";
import type { ImageDraft } from "../image/composer/imageDraft";
import { desktopPreload } from "../port/nativeWindow";

export const imageEditKey = (folderId: string, fileId: string) =>
  `officedex.imageEdit.v1.${JSON.stringify([folderId, fileId])}`;

interface Snapshot {
  text: string;
  image: ImageDraft;
  missing: string[];
}

export function readImageEdit(key: string): Snapshot | undefined {
  try {
    const desktop = desktopPreload();
    const raw = desktop ? desktop.readImageEditDraft?.(key) : localStorage.getItem(key);
    if (!raw) return;
    const { text, image, missing } = JSON.parse(raw);
    if (typeof text !== "string" || !Array.isArray(missing) || !missing.every(label => typeof label === "string") ||
        typeof image?.modelId !== "string" || ![...IMAGE_RATIOS, "custom"].includes(image.ratio) ||
        !IMAGE_RESOLUTIONS.some(({ value }) => value === image.resolution) ||
        !IMAGE_STYLES.some(({ value }) => value === image.style) || ![1, 2, 3, 4].includes(image.count) ||
        ![image.width, image.height].every(side => side === undefined || Number.isSafeInteger(side)) ||
        typeof image.camera?.enabled !== "boolean" || !CAMERA_FIELDS.every(({ key, values }) => values.includes(image.camera[key])) ||
        !Array.isArray(image.references) || image.references.length) return;
    return { text, image, missing };
  } catch { return; }
}

export function writeImageEdit(key: string, { text, image, missing }: Snapshot) {
  try {
    const raw = !text && !missing.length ? null : JSON.stringify({ text, image: { ...image, references: [] }, missing });
    const desktop = desktopPreload();
    if (desktop) return desktop.writeImageEditDraft?.(key, raw) === true;
    if (raw === null) localStorage.removeItem(key);
    else localStorage.setItem(key, raw);
    return true;
  } catch { return false; }
}
