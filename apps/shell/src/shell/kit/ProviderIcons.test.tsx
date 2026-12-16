import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ModelIcon, providerBrand } from "./ProviderIcons";

afterEach(cleanup);

it.each([
  ["official", "officedex"], ["OfficeDex", "officedex"], ["gpt-4", "openai"],
  ["o1-mini", "openai"], ["o3", "openai"], ["o4-mini", "openai"], ["OpenAI", "openai"],
  ["anthropic", "claude"], ["vendor/claude-3", "claude"], ["Gemini", "gemini"],
  ["Google", "gemini"], ["https://api.deepseek.com", "deepseek"], ["qwen3", "qwen"],
  ["tongyi", "qwen"], ["kimi-k2", "kimi"], ["moonshot", "kimi"], ["glm-4", "glm"],
  ["Zhipu", "glm"], ["MiniMax-M1", "minimax"],
])("infers %s before falling back to the protocol", (hint, brand) => {
  expect(providerBrand(["unknown", hint], "responses")).toBe(brand);
});

it("uses protocol and generic fallbacks for opaque ids", () => {
  expect(providerBrand([], "chat")).toBe("openai");
  expect(providerBrand([], "responses")).toBe("openai");
  expect(providerBrand([], "anthropic")).toBe("claude");
  expect(providerBrand([])).toBe("generic");
});

it("keeps each model gradient local, decorative, and independently sized", () => {
  const model = { id: "custom:gemini-pro", name: "Pro", provider: "OpenAI" };
  const { container } = render(<><ModelIcon model={model} /><ModelIcon model={model} size={14} /></>);
  const icons = container.querySelectorAll('svg[data-brand="gemini"][aria-hidden="true"]');
  expect([...icons].map(icon => icon.getAttribute("width"))).toEqual(["16", "14"]);
  expect(new Set([...icons].map(icon => icon.querySelector("linearGradient")?.id)).size).toBe(2);
});
