import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

export function themeBackground(theme) {
  return theme === "dark" ? "#191e23" : "#f5f6f8";
}

export function loadWindowState(file, primary, displays) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { /* First launch or damaged preferences. */ }
  const theme = saved?.theme === "dark" ? "dark" : "light";
  let display;
  if (saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite) &&
      saved.width > 0 && saved.height > 0) {
    // Restore on the display containing the largest visible part of the window.
    let largest = 0;
    for (const area of displays) {
      const width = Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x);
      const height = Math.min(saved.y + saved.height, area.y + area.height) - Math.max(saved.y, area.y);
      if (width > 0 && height > 0 && width * height > largest) {
        largest = width * height;
        display = area;
      }
    }
  }
  const area = display ?? primary;
  const minWidth = Math.min(area.width, 720);
  const minHeight = Math.min(area.height, 540);
  const small = area.width < 1360 || area.height < 860;
  const defaultWidth = small ? Math.min(1360, Math.floor(area.width * 0.9)) : 1360;
  const defaultHeight = small ? Math.min(860, Math.floor(area.height * 0.9)) : 860;
  const bounds = {
    width: clamp(display ? Math.round(saved.width) : defaultWidth, minWidth, area.width),
    height: clamp(display ? Math.round(saved.height) : defaultHeight, minHeight, area.height),
    minWidth, minHeight,
  };
  if (display) {
    bounds.x = clamp(Math.round(saved.x), area.x, area.x + area.width - bounds.width);
    bounds.y = clamp(Math.round(saved.y), area.y, area.y + area.height - bounds.height);
  }
  return { bounds, maximize: Boolean(display && saved.isMaximized === true), theme };
}

export function saveWindowState(file, win, options = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const theme = options.theme === "dark" ? "dark" : options.theme === "light" ? "light" : undefined;
  writeFileSync(`${file}.tmp`, JSON.stringify({
    ...win.getNormalBounds(),
    isMaximized: win.isMaximized(),
    ...(theme ? { theme } : {}),
  }));
  renameSync(`${file}.tmp`, file);
}
