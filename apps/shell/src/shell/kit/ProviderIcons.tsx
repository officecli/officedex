import { Blocks } from "lucide-react";
import { useId } from "react";
import type { Model } from "../../shared/uiPort";

const brands = [
  ["officedex", /^(official|office[\s-]?dex)$/i],
  ["openai", /\b(openai|gpt|o[134])/i],
  ["claude", /\b(claude|anthropic)/i],
  ["gemini", /\b(gemini|google)/i],
  ["deepseek", /\bdeepseek/i],
  ["qwen", /\b(qwen|tongyi)/i],
  ["kimi", /\b(kimi|moonshot)/i],
  ["glm", /\b(glm|zhipu|bigmodel)/i],
  ["minimax", /\bminimax/i],
] as const;

type Brand = typeof brands[number][0] | "generic";

export function providerBrand(hints: readonly string[], protocol?: string): Brand {
  for (const hint of hints) {
    const match = brands.find(([, pattern]) => pattern.test(hint.replaceAll("_", "-")));
    if (match) return match[0];
  }
  if (protocol === "anthropic") return "claude";
  return protocol === "chat" || protocol === "responses" ? "openai" : "generic";
}

export function ModelIcon({ model, size }: { model: Model; size?: number }) {
  const hints = [model.id, model.name, model.provider, model.providerId ?? ""];
  return <ProviderIcon brand={providerBrand(hints, model.protocol)} size={size} />;
}

export function protocolIcon(protocol: string) {
  return <ProviderIcon brand={providerBrand([], protocol)} />;
}

export function ProviderIcon({ brand, size = 16 }: { brand: Brand; size?: number }) {
  const gradient = useId();
  const props = { width: size, height: size, "aria-hidden": true, "data-brand": brand } as const;
  if (brand === "generic") return <Blocks {...props} size={size} strokeWidth={1.5} color="var(--dx-muted)" />;
  return <svg {...props} viewBox="0 0 24 24" fill="currentColor">
    {brand === "officedex" && <>
      <rect width="24" height="24" rx="6" fill="var(--dx-face-tile)" />
      <path fill="var(--dx-white)" d="M8 4h6q0 5 6 5v8q0 4-4 4H8q-4 0-4-4V8q0-4 4-4Z" />
      <rect x="17" y="4" width="3" height="3" rx="1" fill="var(--dx-white)" />
      <path stroke="var(--dx-face-tile)" strokeWidth="1.7" strokeLinecap="round" d="M9 12v2m6-2v2" />
    </>}
    {brand === "openai" && <g fill="none" stroke="var(--dx-text)" strokeWidth="1.8" strokeLinejoin="round">
      {[0, 60, 120, 180, 240, 300].map(angle =>
        <path key={angle} transform={`rotate(${angle} 12 12)`} d="M8.5 14.02V6.8a5.6 5.6 0 0 1 10.43-2.84L20 5.81" />)}
    </g>}
    {brand === "claude" && <g fill="#D97757">
      {Array.from({ length: 14 }, (_, i) =>
        <path key={i} transform={`rotate(${i * 360 / 14} 12 12)`} d={i % 2 ? "M10.6 12 11 2l1.8-.5.6 11Z" : "M11 12 10.6 1l2-.4.8 12Z"} />)}
    </g>}
    {brand === "gemini" && <>
      <defs><linearGradient id={gradient} x1="0" y1="1" x2="1" y2="0">
        <stop stopColor="#34A853" /><stop offset=".34" stopColor="#4285F4" />
        <stop offset=".62" stopColor="#9B72CB" /><stop offset="1" stopColor="#D96570" />
      </linearGradient></defs>
      <path fill={`url(#${gradient})`} d="M12 0Q13 11 24 12 13 13 12 24 11 13 0 12 11 11 12 0" />
    </>}
    {brand === "deepseek" && <path fill="#4D6BFE" fillRule="evenodd"
      d="M1 10Q5 4 11 9l6 5q2-1 2-4-3-1-3-5 3 0 4 2 1-3 4-3 0 4-3 6 0 9-9 10Q4 20 1 10Zm4 1a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm3 1q3 7 8 4-3 0-8-4Z" />}
    {brand === "qwen" && <g fill="#615CED">
      {[0, 120, 240].map(angle => <path key={angle} transform={`rotate(${angle} 12 12)`} d="m1 8 7-1 4-7 4 7-3 1-1-2-3 5-3 .5 2 3-2 3Z" />)}
    </g>}
    {brand === "kimi" && <>
      <path d="M3 3h4v8l8-8h5l-9 9 9 9h-6l-7-8v8H3Z" />
      <circle cx="20" cy="12" r="2.2" fill="#1783FF" />
    </>}
    {brand === "glm" && <path fill="#3859FF" d="M2 3h20l-3 4H2zm14 6h5l-12 9h13v4H2v-4z" />}
    {brand === "minimax" && <path stroke="#FF4F58" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
      fill="none" d="m2 15 4-8 4 10 4-10 4 10 4-8M2 10l4 7 4-10 4 10 4-10 4 7" />}
  </svg>;
}
