/**
 * OfficeDex File Icon System — pure outline, 24×24 grid, Crisp palette.
 *
 * Every format and container icon uses the same stroke grammar as the shell's
 * 24×24 Lucide function glyphs (1.6px regular stroke, 1.85px compact stroke at
 * `size <= 16`, round caps and joins, zero background slab fill).
 *
 * By default (`theme = "auto"`), each icon references its `--dx-file-*` CSS
 * custom property from `tokens.css` with the light Crisp hex as fallback, so
 * `#shell[data-theme="dark"]` automatically switches every file icon —
 * including ProseMirror inline mention tokens — without React context wiring.
 */

type PaletteKey =
  | "word"
  | "sheet"
  | "slides"
  | "image"
  | "pdf"
  | "text"
  | "markdown"
  | "richtext"
  | "html"
  | "audio"
  | "video"
  | "archive"
  | "neutral"
  | "unsupported";

interface Palette {
  token: string;
  light: string;
  dark: string;
}

const palettes: Record<PaletteKey, Palette> = {
  word: { token: "--dx-file-word", light: "#3469CC", dark: "#7DA9F7" },
  sheet: { token: "--dx-file-sheet", light: "#288052", dark: "#69C994" },
  slides: { token: "--dx-file-slides", light: "#C7543A", dark: "#F0917B" },
  image: { token: "--dx-file-image", light: "#1F828F", dark: "#6ACCD8" },
  pdf: { token: "--dx-file-pdf", light: "#C9424B", dark: "#F28890" },
  text: { token: "--dx-file-text", light: "#64707D", dark: "#A6B1BD" },
  markdown: { token: "--dx-file-markdown", light: "#4B629E", dark: "#93ACEB" },
  richtext: { token: "--dx-file-richtext", light: "#7A54B5", dark: "#BC9BF0" },
  html: { token: "--dx-file-html", light: "#B86F24", dark: "#EDB36E" },
  audio: { token: "--dx-file-audio", light: "#2E7D8B", dark: "#72C4D2" },
  video: { token: "--dx-file-video", light: "#5E5CB8", dark: "#A4A2F0" },
  archive: { token: "--dx-file-archive", light: "#7D6A52", dark: "#C4B097" },
  neutral: { token: "--dx-file-neutral", light: "#64707D", dark: "#A6B1BD" },
  unsupported: { token: "--dx-file-unsupported", light: "#8C6262", dark: "#D69C9C" },
};

const MONO_INK = "#353B43";

export interface FormatEntry {
  ext: string;
  family?: PaletteKey;
  name: string;
}

const formats: FormatEntry[] = [
  { ext: "docx", family: "word", name: "Word document" },
  { ext: "xlsx", family: "sheet", name: "Excel workbook" },
  { ext: "pptx", family: "slides", name: "PowerPoint presentation" },
  { ext: "doc", family: "word", name: "Word document (compatibility)" },
  { ext: "xls", family: "sheet", name: "Excel workbook (compatibility)" },
  { ext: "ppt", family: "slides", name: "PowerPoint presentation (compatibility)" },
  { ext: "txt", family: "text", name: "Plain text" },
  { ext: "md", family: "markdown", name: "Markdown" },
  { ext: "rtf", family: "richtext", name: "Rich text" },
  { ext: "html", family: "html", name: "HTML" },
  { ext: "pdf", family: "pdf", name: "PDF" },
];

const contextTypes: FormatEntry[] = [
  { ext: "folder", family: "neutral", name: "Folder" },
  { ext: "folder-open", family: "neutral", name: "Open folder" },
  { ext: "image", family: "image", name: "Image" },
  { ext: "audio", family: "audio", name: "Audio" },
  { ext: "video", family: "video", name: "Video" },
  { ext: "archive", family: "archive", name: "Archive" },
  { ext: "file", family: "neutral", name: "File" },
  { ext: "unsupported", family: "unsupported", name: "Unsupported file" },
];

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);

const escapeText = (value: string) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c] as string,
  );

export function resolveFileFormat(input: string): FormatEntry {
  const raw = String(input || "")
    .split(/[?#]/)[0]
    .split(".")
    .pop()!
    .toLowerCase();
  const ext = IMAGE_EXTS.has(raw) ? "image" : raw;
  return (
    formats.find((f) => f.ext === ext) ||
    contextTypes.find((f) => f.ext === ext) ||
    contextTypes.find((f) => f.ext === "file")!
  );
}

const PAGE_OUTLINE =
  '<path d="M6.25 2.75h8L19.25 7.75V19.75a1.5 1.5 0 0 1-1.5 1.5H6.25a1.5 1.5 0 0 1-1.5-1.5V4.25a1.5 1.5 0 0 1 1.5-1.5Z"/>' +
  '<path d="M14 2.75V7.5a.5.5 0 0 0 .5.5h4.75"/>';

function symbol(kind: string, c: string, compact = false): string {
  const sw = compact ? "1.85" : "1.6";
  const g = (body: string) =>
    `<g fill="none" stroke="${c}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

  if (kind === "word") {
    return g(
      PAGE_OUTLINE +
        (compact
          ? '<path d="M8.25 12.25h7.5M8.25 16.25h5"/>'
          : '<path d="M8.25 11.5h7.5M8.25 14.75h7.5M8.25 18h4.75"/>'),
    );
  }
  if (kind === "sheet") {
    return g(
      '<rect x="3.25" y="3.75" width="17.5" height="16.5" rx="2.5"/>' +
        `<path d="M3.25 9.25h17.5M9.5 9.25v11${compact ? "" : "M3.25 14.75h17.5"}"/>`,
    );
  }
  if (kind === "slides") {
    const barStroke = compact ? "1.9" : "1.75";
    return (
      g('<rect x="3.25" y="3.5" width="17.5" height="13.5" rx="2.5"/><path d="M12 17v3.5M8.5 20.5h7"/>') +
      `<path d="M8.5 13.25v-2.25M12 13.25v-5M15.5 13.25v-3.5" fill="none" stroke="${c}" stroke-width="${barStroke}" stroke-linecap="round"/>`
    );
  }
  if (kind === "image") {
    return (
      g(
        '<rect x="3.25" y="3.75" width="17.5" height="16.5" rx="2.5"/>' +
          '<path d="M4.25 17.75l4-4a1.25 1.25 0 0 1 1.78 0l2.1 2.1 2.4-2.75a1.25 1.25 0 0 1 1.88 0l3.34 3.65"/>',
      ) + `<circle cx="8.5" cy="9" r="${compact ? "1.35" : "1.25"}" fill="${c}"/>`
    );
  }
  if (kind === "pdf") {
    return g(
      PAGE_OUTLINE +
        '<rect x="7.75" y="11.75" width="8.5" height="5.25" rx="1.2"/>' +
        '<path d="M10.25 14.35h3.5"/>',
    );
  }
  if (kind === "text") {
    return g('<path d="M5.25 5.5h13.5M12 5.5v13M8.5 18.5h7"/>');
  }
  if (kind === "markdown") {
    return g('<path d="M3 17.5V7l4.25 5.25L11.5 7v10.5M17.5 7v10.5m-3-3 3 3 3-3"/>');
  }
  if (kind === "richtext") {
    return g('<path d="M4.25 15.5 7.75 6.5l3.5 9M5.5 12.75h4.5M14.5 8.25h5.25M14.5 12.25h5.25M4.25 19h15.5"/>');
  }
  if (kind === "html") {
    return g('<path d="M7.5 7.5 3.25 12l4.25 4.5M16.5 7.5 20.75 12l-4.25 4.5M13.5 5.5l-3 13"/>');
  }
  if (kind === "folder") {
    return g(
      '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    );
  }
  if (kind === "folder-open") {
    return g(
      '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
    );
  }
  if (kind === "audio") {
    return g('<path d="M4 10.5v3M8 7v10M12 4.5v15M16 7.5v9M20 10.5v3"/>');
  }
  if (kind === "video") {
    return g('<rect x="3.25" y="4.5" width="17.5" height="15" rx="2.5"/><path d="M10.25 9.25 15.25 12l-5 2.75Z"/>');
  }
  if (kind === "archive") {
    return g(
      '<rect x="4.25" y="3.25" width="15.5" height="17.5" rx="2.25"/>' +
        '<path d="M11 6.25h2M11 9.25h2M11 12.25h2"/>' +
        '<rect x="9.75" y="14.75" width="4.5" height="3.25" rx="0.8"/>',
    );
  }
  if (kind === "unsupported") {
    return g(PAGE_OUTLINE + '<path d="M9.5 12.25l5 5M14.5 12.25l-5 5"/>');
  }
  return g(PAGE_OUTLINE);
}

export interface FileIconOptions {
  size?: number;
  theme?: "auto" | "light" | "dark" | "mono";
  decorative?: boolean;
}

/**
 * The icon for a file name or extension, as SVG markup.
 *
 * `size <= 16` selects the compact stroke and simplified inner geometry for
 * tabs and inline mention chips.
 */
export function fileIconSvg(
  input: string,
  { size = 24, theme = "auto", decorative = false }: FileIconOptions = {},
): string {
  const f = resolveFileFormat(input);
  const p = (f.family && palettes[f.family]) || palettes.neutral;
  const c =
    theme === "mono"
      ? MONO_INK
      : theme === "dark"
        ? p.dark
        : theme === "light"
          ? p.light
          : `var(${p.token}, ${p.light})`;
  const glyphKind = f.ext === "folder" || f.ext === "folder-open" || f.ext === "file" ? f.ext : f.family || f.ext;
  const body = symbol(glyphKind, c, size <= 16);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" ${
    decorative ? 'aria-hidden="true"' : `role="img" aria-label="${escapeText(f.name)}"`
  }><title>${escapeText(f.name)}</title>${body}</svg>`;
}
