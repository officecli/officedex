import { expect, it, vi } from "vitest";
import type { AgentTask } from "../../shared/uiPort";
import { humanizeRunError } from "./humanizeRunError";

it("extracts only host, HTTP code, and attempt count from legacy web-fetch errors", () => {
  const t = vi.fn((key: string) => key);
  const task = { error: "Error: Tool web_fetch failed 3 consecutive times: Fetch failed with HTTP 403 for https://example.org/private?token=secret" } as AgentTask;
  expect(humanizeRunError(task, t)).toBe("dx.turn.error.sourceAttempts");
  expect(t).toHaveBeenCalledWith("dx.turn.error.sourceAttempts", { host: "example.org", code: "403", count: 3 });
});

it("uses a projected lookup host or a localized failure category without leaking raw diagnostics", () => {
  const t = (key: string) => key;
  expect(humanizeRunError({ errorDetail: "HTTP 502" } as AgentTask, t, "example.org")).toBe("dx.turn.error.sourceHttp");
  for (const [failureKind, key] of [
    ["model", "dx.turn.error.model"], ["input", "dx.turn.error.input"],
    ["network", "dx.run.summary.offline"], ["other", "dx.turn.error.generic"],
  ] as const) {
    expect(humanizeRunError({ failureKind, error: "Exit code 126: /private/local/path" } as AgentTask, t)).toBe(key);
  }
});

it("gives actionable guidance for known OfficeCLI provider and quota errors", () => {
  const t = (key: string) => key;
  expect(humanizeRunError({ error: "OfficeCLI generation requires Hosted or an OpenAI-compatible provider. Your Anthropic selection is available for chat and editing." } as AgentTask, t))
    .toBe("dx.turn.error.generationProvider");
  expect(humanizeRunError({ errorDetail: "Hosted credits are exhausted." } as AgentTask, t)).toBe("dx.turn.error.hostedCredits");
});
