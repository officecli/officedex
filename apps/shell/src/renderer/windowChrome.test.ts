import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasOverlayWindowChrome, hasWindowsOverlayChrome, mountWindowChrome } from "./windowChrome";

const shellDir = path.resolve(__dirname, "../shell");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-window-chrome");
});

describe("window chrome", () => {
  it.each([
    ["MacIntel", true, true, false],
    ["Win32", true, false, true],
    ["MacIntel", false, false, false],
  ])("uses overlay chrome on %s with desktop=%s", (platform, desktop, overlay, winOverlay) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    vi.stubGlobal("documents", desktop ? {} : undefined);
    if (!overlay) document.documentElement.setAttribute("data-window-chrome", "overlay");

    mountWindowChrome();
    expect(hasOverlayWindowChrome()).toBe(overlay);
    expect(hasWindowsOverlayChrome()).toBe(winOverlay);
    expect(hasOverlayWindowChrome(document.createElement("html"))).toBe(false);
    expect(hasWindowsOverlayChrome(document.createElement("html"))).toBe(false);
  });

  it("delegates title-band dragging to Electron in apps/shell/src/shell", () => {
    const css = readFileSync(path.join(shellDir, "app.css"), "utf8");
    expect(css).toMatch(/#dx-conversation > \.dx-pane-top\s*\{\s*-webkit-app-region: drag;[^}]*user-select: none;/);
    expect(css).toMatch(/#dx-global-controls button,\s*#dx-workspace-toggle,[^{]+#dx-conversation > \.dx-pane-top button,[^{]+\.dx-chat-floating[^{]+\{\s*-webkit-app-region: no-drag;/);
    expect(readFileSync(path.join(shellDir, "onboarding/setup.css"), "utf8")).toMatch(/\.setup-drag\s*\{[^}]*-webkit-app-region:\s*drag;/);
  });
});
