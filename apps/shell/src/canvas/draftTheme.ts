import type { AgentOutlineTheme } from "../shared/uiPort";

export type ResolvedDraftTheme = {
  isDark: boolean;
  background: string;
  background2: string;
  surface: string;
  primary: string;
  accent: string;
  text: string;
  muted: string;
  divider: string;
  onPrimary: string;
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function cleanHex(value?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[clamp(r), clamp(g), clamp(b)].map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function mixHex(base: string, target: string, ratio: number): string {
  const [r1, g1, b1] = hexToRgb(base);
  const [r2, g2, b2] = hexToRgb(target);
  return rgbToHex(r1 + (r2 - r1) * ratio, g1 + (g2 - g1) * ratio, b1 + (b2 - b1) * ratio);
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(channel => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Normalizes a deck theme palette from the design brief / style plan and
 * guarantees readable WCAG contrast on slide paper for both dark and light decks.
 */
export function resolveDraftTheme(raw?: AgentOutlineTheme): ResolvedDraftTheme | undefined {
  if (!raw) return undefined;
  const bg = cleanHex(raw.background);
  const rawPrimary = cleanHex(raw.primary);
  const rawAccent = cleanHex(raw.accent);
  if (!bg && !rawPrimary && !rawAccent) return undefined;

  const background = bg ?? "#FAFAF8";
  const isDark = relativeLuminance(background) < 0.35;
  const background2 = cleanHex(raw.background2) ?? mixHex(background, isDark ? "#FFFFFF" : "#000000", isDark ? 0.04 : 0.025);

  const fallbackText = isDark ? "#F8FAFC" : "#1C1917";
  const candidateText = cleanHex(raw.text);
  const text = candidateText && contrastRatio(candidateText, background) >= 4.5 ? candidateText : fallbackText;

  const fallbackMuted = mixHex(text, background, 0.34);
  const candidateMuted = cleanHex(raw.muted);
  const muted = candidateMuted && contrastRatio(candidateMuted, background) >= 3.0 ? candidateMuted : fallbackMuted;

  const candidateSurface = cleanHex(raw.surface);
  const fallbackSurface = isDark ? mixHex(background, "#FFFFFF", 0.08) : mixHex(background, "#FFFFFF", 0.72);
  const surface = candidateSurface && contrastRatio(text, candidateSurface) >= 4.0 ? candidateSurface : fallbackSurface;

  const fallbackPrimary = isDark ? "#60A5FA" : "#1E3A5F";
  const primary = rawPrimary ?? rawAccent ?? fallbackPrimary;
  const accent = rawAccent ?? primary;

  const candidateDivider = cleanHex(raw.divider);
  const divider = candidateDivider ?? mixHex(text, background, 0.84);
  const onPrimary = contrastRatio("#FFFFFF", primary) >= contrastRatio("#111827", primary) ? "#FFFFFF" : "#111827";

  return { isDark, background, background2, surface, primary, accent, text, muted, divider, onPrimary };
}
