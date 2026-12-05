import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasOverlayWindowChrome, mountWindowChrome } from "./windowChrome";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-window-chrome");
});

describe("window chrome", () => {
  it.each([
    ["MacIntel", true, true],
    ["Win32", true, false],
    ["MacIntel", false, false],
  ])("uses overlay chrome on %s with desktop=%s", (platform, desktop, overlay) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    vi.stubGlobal("documents", desktop ? {} : undefined);
    if (!overlay) document.documentElement.setAttribute("data-window-chrome", "overlay");

    mountWindowChrome();
    expect(hasOverlayWindowChrome()).toBe(overlay);
    expect(hasOverlayWindowChrome(document.createElement("html"))).toBe(false);
  });

  it.each(["src/shell", "apps/shell/src/shell"])("delegates title-band dragging to Electron in %s", (shell) => {
    const css = readFileSync(`${shell}/app.css`, "utf8");
    expect(css).toMatch(/#dx-conversation > \.dx-pane-top\s*\{\s*-webkit-app-region: drag;[^}]*user-select: none;/);
    expect(css).toMatch(/#dx-conversation > \.dx-pane-top button,[^{]+\.dx-chat-floating[^{]+\{\s*-webkit-app-region: no-drag;/);
    expect(readFileSync(`${shell}/onboarding/setup.css`, "utf8")).toMatch(/\.setup-drag\s*\{[^}]*-webkit-app-region:\s*drag;/);
  });
});
