import type { AgentTask } from "../../shared/uiPort";
import { agentResilienceErrorKey } from "../../renderer/agentError";
import type { Translate } from "./timelineTurns";

/** Surface only structured facts or recognized legacy patterns, never raw diagnostics. */
export function humanizeRunError(task: AgentTask, t: Translate, sourceHost?: string): string {
  const error = `${task.error ?? ""}\n${task.errorDetail ?? ""}`;
  const webFetch = /\bTool web_fetch failed(?: (\d+) consecutive times)?\b/i.exec(error);
  const http = /\bHTTP\s+([45]\d\d)\b/i.exec(error)?.[1];
  const url = /\bHTTP\s+[45]\d\d\s+for\s+(https?:\/\/[^\s]+)/i.exec(error)?.[1];
  let host = sourceHost;
  if (!host && webFetch && url) {
    try { host = new URL(url).hostname; } catch { /* No verified host to show. */ }
  }
  if (host && http) {
    const failures = webFetch?.[1] ? Number(webFetch[1]) : 0;
    return t(failures > 1 ? "dx.turn.error.sourceAttempts" : "dx.turn.error.sourceHttp", {
      host, code: http, count: failures,
    });
  }
  if (host) return t("dx.turn.error.source", { host });
  const key = agentResilienceErrorKey(error);
  if (key) return t(key);
  if (webFetch) return t("dx.run.summary.sourceUnavailable");
  if (/^(?:Error: )?OfficeCLI generation requires Hosted or an OpenAI-compatible provider\./m.test(error)) {
    return t("dx.turn.error.generationProvider");
  }
  if (/^(?:Error: )?Hosted credits are exhausted\.\s*$/m.test(error)) return t("dx.turn.error.hostedCredits");
  if (task.failureKind === "model" || /^(?:Error: )?OfficeCLI needs a configured generation provider\./m.test(error)) {
    return t("dx.turn.error.model");
  }
  if (task.failureKind === "input") return t("dx.turn.error.input");
  if (task.failureKind === "network" || task.outcome === "interrupted") return t("dx.run.summary.offline");
  if (task.outcome === "partial" || task.recovery) return t("dx.run.summary.partial");
  return t("dx.turn.error.generic");
}
