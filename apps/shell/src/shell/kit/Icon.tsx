import { useMemo, type CSSProperties } from "react";

import type { FileType } from "../../shared/uiPort";
import { ICON_BODIES, type IconName } from "./iconBodies";
import { fileIconSvg } from "./fileIcons";

export type { IconName };

/**
 * A workspace function icon: hollow, 24-unit view box, 1.5px stroke.
 *
 * When `size` is omitted the box comes from the stylesheet (`.dx-icon` defaults
 * to 16px, and a toolbar or tab may override that via a contextual selector).
 * When `size` is passed explicitly it sets `--dx-icon-size` so the request is
 * honoured without overpowering higher-specificity container rules.
 */
export function Icon({ name, size, className }: { name: IconName; size?: number; className?: string }) {
  const px = size ?? 16;
  return (
    <svg
      className={className ? `dx-icon ${className}` : "dx-icon"}
      width={px}
      height={px}
      style={size !== undefined ? ({ "--dx-icon-size": `${size}px` } as CSSProperties) : undefined}
      viewBox="0 0 24 24"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICON_BODIES[name] }}
    />
  );
}

/** The extension the file icon system draws for each of the shell's file types. */
const EXT_BY_TYPE: Record<FileType, string> = {
  doc: "docx",
  sheet: "xlsx",
  slides: "pptx",
  image: "image",
};

export function extensionOf(file: { name: string; type: FileType }): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(file.name);
  return match ? match[1].toLowerCase() : EXT_BY_TYPE[file.type];
}

/**
 * A file-type icon from the 24×24 pure-outline Crisp file icon set.
 *
 * `ext` is an extension, filename, or context type (`folder`, `image`, …).
 * Colour resolves via `--dx-file-*` CSS tokens in `tokens.css` so light and
 * dark themes stay in sync automatically.
 */
export function FileIcon({ ext, size = 20, className }: { ext: string; size?: number; className?: string }) {
  const markup = useMemo(
    () =>
      fileIconSvg(ext, {
        size,
        decorative: true,
      }),
    [ext, size],
  );
  return (
    <span
      className={className ? `dx-file-icon ${className}` : "dx-file-icon"}
      style={{ width: size, height: size } as CSSProperties}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

export function FileTypeGlyph({ type, size = 20 }: { type: FileType; size?: number }) {
  return <FileIcon ext={EXT_BY_TYPE[type]} size={size} />;
}
