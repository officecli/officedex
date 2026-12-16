// Keep the saved preference intact while the dark workspace is unavailable.
export const DARK_MODE_ENABLED = false;

export function workspaceTheme(preference: "light" | "dark"): "light" | "dark" {
  return DARK_MODE_ENABLED ? preference : "light";
}
