import path from "node:path";

export function documentPath(value, cwd, includeImages = false) {
  if (typeof value !== "string" || !value || value.startsWith("-") || value.includes("\0")) return;
  if (/^officedex:/i.test(value)) {
    let url;
    try { url = new URL(value); } catch { return; }
    if (url.host !== "open" || url.username || url.password) return;
    value = url.searchParams.get("path");
    if (!value || !path.isAbsolute(value) || value.includes("\0")) return;
  }
  if (!/\.(?:docx|xlsx|pptx)$/i.test(value) && !(includeImages && /\.(?:png|jpe?g|webp|gif|avif|bmp|tiff?)$/i.test(value))) return;
  if (path.isAbsolute(value)) return path.normalize(value);
  if (cwd && path.isAbsolute(cwd)) return path.resolve(cwd, value);
}
