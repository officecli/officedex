import { desktopPreload } from "../shell/port/nativeWindow";

const chromeAttribute = "data-window-chrome";

export function hasOverlayWindowChrome(root?: HTMLElement): boolean {
  const element = root ?? globalThis.document?.documentElement;
  return element?.getAttribute(chromeAttribute) === "overlay";
}

export function hasWindowsOverlayChrome(root?: HTMLElement): boolean {
  const element = root ?? globalThis.document?.documentElement;
  return element?.getAttribute(chromeAttribute) === "win-overlay";
}

export function mountWindowChrome(): void {
  const root = globalThis.document?.documentElement;
  if (!root) return;
  if (desktopPreload() && /mac/i.test(navigator.platform)) root.setAttribute(chromeAttribute, "overlay");
  else if (desktopPreload() && /win/i.test(navigator.platform)) root.setAttribute(chromeAttribute, "win-overlay");
  else root.removeAttribute(chromeAttribute);
}
