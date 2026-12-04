import { AgentLoop, type LoopServices } from "./agent-loop.ts";
import { compactSession, type CompactionOptions } from "./compaction.ts";
import type { SessionStore } from "./session-store.ts";
import type { SpillStore } from "./spill.ts";

export function createSessionAgent(
  store: SessionStore, sessionId: string, services: Omit<LoopServices, "prepareContext" | "storeResult">,
  options: { compaction: CompactionOptions; spill: SpillStore },
) {
  return new AgentLoop(store, sessionId, {
    ...services,
    async prepareContext(events) {
      const plan = compactSession(events, options.compaction);
      if (plan.event) store.append(sessionId, plan.event, events.length);
      if (plan.overBudget) throw new Error("Current instructions and recent conversation exceed the model input budget");
      return plan.messages;
    },
    storeResult: (_session, callId, text) => options.spill.prepare(callId, text),
  });
}
