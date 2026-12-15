export function validGenerationFileName(name) {
  return typeof name === "string" && name.length > 0 && name === name.trim() &&
    [...name].length <= 80 && Buffer.byteLength(name) <= 255 &&
    !name.endsWith(".") && !/[/\\:*?"<>|\x00-\x1f\x7f]/.test(name);
}
