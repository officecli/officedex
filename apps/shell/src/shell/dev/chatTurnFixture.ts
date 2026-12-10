import type { AgentTask } from "../../shared/uiPort";
import { prototypeRun } from "../port/fake/prototypeSeed";

export function chatTurnFixture(scenario: string | null, now: number): AgentTask | null {
  if (scenario !== "running" && scenario !== "success" && scenario !== "failed-latest" && scenario !== "failed-earlier") return null;
  const running = scenario === "running";
  const failed = scenario === "failed-latest";
  const base = prototypeRun(running ? "working" : "complete", now)!;
  const user = { id: "turn-user", role: "user", text: "Write a two-page launch brief.",
    reference: { fileId: "readme", label: "Launch notes", text: "" }, createdAt: now - 80_000 } as const;
  const old: AgentTask = {
    ...base, id: "turn-old", sourceMessageId: "turn-old-user", status: "done", outcome: "failed",
    startedAt: now - 154_000, finishedAt: now - 108_000, messages: [],
    error: "Error: Tool web_fetch failed 3 consecutive times: Fetch failed with HTTP 403 for https://example.org/updates",
  };
  return {
    ...base, id: "turn-current", sourceMessageId: user.id, status: running ? "working" : "done",
    startedAt: now - (running ? 12_000 : failed ? 46_000 : 72_000), finishedAt: running ? undefined : now,
    outcome: running ? undefined : failed ? "failed" : "completed",
    error: failed ? old.error : undefined,
    artifact: !running && !failed ? { path: "/fixture/Launch brief.docx", name: "Launch brief.docx" } : undefined,
    steps: ["Read the launch notes", "Check dates", "Group the milestones", "Confirm owners", "Find supporting sources"]
      .map((label, index) => ({ id: `action-${index}`, label, state: running && index === 4 ? "active" : "done", durationMs: 2300 })),
    messages: [
      ...(scenario === "failed-earlier" ? [
        { id: "turn-old-user", role: "user", text: "Check the public launch schedule.", createdAt: now - 155_000 } as const,
        { id: "turn-old:7", role: "agent", phase: "preamble", text: "I’ll check the published schedule first.", createdAt: now - 150_000 } as const,
      ] : []),
      user,
      { id: "turn-current:12", role: "agent", phase: "preamble",
        text: "I’ll confirm the key dates and owners.", createdAt: now - 11_000 },
      ...(!failed && !running ? [{ id: "turn-current:20", role: "agent", phase: "reply",
        text: "The brief is ready, with the dates, owners, and open decisions.",
        createdAt: now - 1_000 } as const] : []),
    ],
    history: scenario === "failed-earlier" ? [old] : undefined,
  };
}
