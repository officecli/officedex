import type { DocumentType } from "../../contracts/src/types";
import type { RecordedCall, SessionEvent, SessionInput, SessionPayloads } from "../../contracts/src/session-events";
import { SessionQueue, cancelActiveTurns, projectQueue, type QueueDispatch } from "./queue.ts";
import type { SessionStore } from "./session-store.ts";
import { normalizeBoundedReasoning, type ModelMessage } from "./projection.ts";
import { waterfall } from "./waterfall.ts";
import { isSafeSpillCallId } from "./spill.ts";
import type { Approval, Hooks, Reply, StepContext, ToolOutput } from "./waterfall.ts";
import { canDeclineWithText } from "../../contracts/src/approval.ts";

export interface LoopTool {
  parallelSafe?: boolean;
  approval?(call: RecordedCall): Approval | undefined;
  execute(call: RecordedCall, context: StepContext): Promise<ToolOutput>;
}
export interface LoopServices {
  model(messages: ModelMessage[], context: StepContext): Promise<Reply>;
  tools: ReadonlyMap<string, LoopTool>;
  hooks?: Hooks;
  prepareContext(events: SessionEvent[], context: StepContext): Promise<ModelMessage[]>;
  storeResult(sessionId: string, callId: string, text: string): Pick<ToolResult, "text" | "spill"> | Promise<Pick<ToolResult, "text" | "spill">>;
  maxSteps?: number;
}
type ToolResult = SessionPayloads["tool.result"];

function history(events: SessionEvent[], turnId: string) {
  return events.filter(e => "turnId" in e.payload && e.payload.turnId === turnId);
}
function last<K extends SessionInput["type"]>(events: SessionEvent[], type: K) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === type) return events[i] as Extract<SessionEvent, { type: K }>;
  }
}
function epoch(events: SessionEvent[]) {
  return (last(events, "turn.resumed") ?? last(events, "turn.start"))?.seq;
}
class Parked extends Error {}

function journalCalls(events: SessionEvent[], proposed?: RecordedCall[]) {
  if (!proposed?.length) return proposed;
  const used = new Set(events.flatMap(event => event.type === "assistant.message"
    ? (event.payload.calls ?? []).map(call => call.callId.toLowerCase()) : []));
  let suffix = 0;
  return proposed.map(call => {
    let id = call.callId;
    while (!isSafeSpillCallId(id) || used.has(id.toLowerCase())) {
      id = `call_${events.length + 1}_${++suffix}`;
    }
    used.add(id.toLowerCase());
    return { ...call, callId: id };
  });
}

/** The Host keeps one coordinator per open session. Opening a journal never starts work. */
export class AgentLoop {
  private readonly store: SessionStore;
  private readonly sessionId: string;
  private readonly services: LoopServices;
  private readonly queue: SessionQueue;
  private readonly running = new Map<string, AbortController>();
  private readonly requests = new Map<string, AbortController>();

  constructor(store: SessionStore, sessionId: string, services: LoopServices) {
    this.store = store;
    this.sessionId = sessionId;
    this.services = services;
    this.queue = new SessionQueue(this.read());
  }
  private read() { return this.store.read(this.sessionId); }
  private append(event: SessionInput, revision: number) {
    return this.store.append(this.sessionId, event, revision);
  }
  start(turnId: string, classify: (message: SessionPayloads["user.message"]) => DocumentType, action: QueueDispatch = "live") {
    const claim = this.queue.claimNext(this.store, this.sessionId, action, turnId, classify);
    return claim.kind === "start" ? this.drive(turnId, claim.seq) : Promise.resolve(claim.reason);
  }
  isDriving(turnId: string) { return this.running.has(turnId); }

  intervene(turnId: string, text: string, messageId?: string, fromQueue?: true) {
    if (!text.trim()) throw new Error("Expected intervention text");
    const event = this.control(turnId, { type: "turn.intervene", payload: { turnId, text, messageId, fromQueue } });
    this.requests.get(turnId)?.abort();
    return event;
  }
  pause(turnId: string, reason?: string) {
    return this.control(turnId, { type: "turn.paused", payload: { turnId, reason } });
  }
  async resume(turnId: string) {
    const events = this.active(turnId);
    if (projectQueue(events).gates.has(turnId)) return "gate";
    if (this.running.has(turnId)) return "busy";
    const claim = this.append({ type: "turn.resumed", payload: { turnId } }, events.length);
    return this.drive(turnId, claim.seq);
  }
  cancel(turnId: string) {
    for (const id of cancelActiveTurns(this.read(), turnId)) {
      try {
        this.control(id, { type: "turn.end", payload: { turnId: id, outcome: "stopped" } });
      } finally {
        this.running.get(id)?.abort();
      }
    }
  }
  private active(turnId: string) {
    const events = this.read();
    if (!projectQueue(events).active.has(turnId)) throw new Error("Turn is not active");
    return events;
  }
  private control(turnId: string, command: SessionInput) {
    for (let attempt = 0; ; attempt++) {
      const events = this.active(turnId);
      try { return this.append(command, events.length); }
      catch (error) {
        if (attempt >= 3 || !(error instanceof Error) || error.message !== "Session revision conflict") throw error;
      }
    }
  }
  private async drive(turnId: string, claim: number): Promise<string> {
    const controller = new AbortController();
    this.running.set(turnId, controller);
    const inspect = (allowPaused = false) => {
      const events = this.read();
      const turn = history(events, turnId);
      if (controller.signal.aborted || last(turn, "turn.end") || epoch(turn) !== claim) throw new Parked("stopped");
      if (!allowPaused && (last(turn, "turn.paused")?.seq ?? 0) > claim) throw new Parked("paused");
      return { events, turn };
    };
    const record = (input: SessionInput, allowPaused = false) => {
      const { events } = inspect(allowPaused);
      return this.append(input, events.length);
    };
    const hooks = this.services.hooks;
    try {
      for (;;) {
        const { turn, events } = inspect();
        if (projectQueue(events).gates.has(turnId)) return "gate";
        // A tool can journal progress steps after the assistant message. Only the
        // model step owns pending calls, intervention checks and the loop budget.
        const modelSteps = turn.filter(e => e.type === "step.start" && e.payload.label === "Model request");
        const step = last(modelSteps, "step.start");
        const reply = last(turn, "assistant.message");
        const stepEnd = turn.find(e => e.type === "step.end" && e.payload.stepId === step?.payload.stepId);
        if (step && reply && reply.seq > step.seq) {
          const calls = reply.payload.calls ?? [];
          const pending = calls.filter(call => !turn.some(e => e.type === "tool.result" && e.payload.callId === call.callId));
          if (pending.some(call => turn.some(e => e.type === "tool.call" && e.payload.callId === call.callId))) {
            throw new Error("Interrupted tool has an unknown outcome; inspect the document before retrying");
          }
          if (pending.length && (last(turn, "turn.intervene")?.seq ?? 0) > step.seq) {
            for (const call of pending) {
              record({ type: "tool.result", payload: { turnId, callId: call.callId, failed: true, superseded: true,
                text: "Skipped after user intervention. Reconsider the request." } });
            }
            continue;
          }
          if (pending.length) {
            const context = { turnId, sessionId: this.sessionId, stepId: step.payload.stepId, signal: controller.signal };
            const group: RecordedCall[] = [];
            for (const call of pending) {
              const tool = this.services.tools.get(call.name);
              if (group.length && !tool?.parallelSafe) break;
              const gateId = `${turnId}:${reply.seq}:${calls.indexOf(call)}`;
              const requested = turn.find(e => e.type === "gate.requested" && e.payload.gateId === gateId);
              const resolvedDecline = turn.find(e => e.type === "gate.resolved" && e.payload.gateId === gateId);
              if (requested?.type === "gate.requested" && resolvedDecline?.type === "gate.resolved" &&
                  resolvedDecline.payload.optionId === "reject" && resolvedDecline.payload.reason &&
                  canDeclineWithText({ ...requested.payload.question, kind: requested.payload.kind })) {
                // No tool preparation or execution after refusal. The rest of this
                // model batch must be reconsidered in light of the new direction.
                const text = `User declined this request and said: ${JSON.stringify(resolvedDecline.payload.reason)}`;
                const stored = await this.services.storeResult(this.sessionId, call.callId, text);
                record({ type: "tool.result", payload: { turnId, callId: call.callId, failed: true, ...stored } });
                for (const rest of pending) {
                  if (rest.callId !== call.callId) {
                    record({ type: "tool.result", payload: { turnId, callId: rest.callId, failed: true, superseded: true,
                      text: "Skipped after the user declined an earlier request. Reconsider the task." } });
                  }
                }
                group.length = 0;
                break;
              }
              const approval = await waterfall(hooks?.["tools/pre-execute"], { ...context, call }, async () => tool?.approval?.(call));
              const checked = inspect().turn;
              if ((last(checked, "turn.intervene")?.seq ?? 0) > step.seq) break;
              if (!approval && checked.some(e => e.type === "gate.requested" && e.payload.gateId === gateId)) {
                throw new Error("Approval policy changed while waiting for a decision");
              }
              if (approval) {
                const resolved = checked.find(e => e.type === "gate.resolved" && e.payload.gateId === gateId);
                if (!resolved && group.length) break;
                if (!resolved) {
                  record({ type: "gate.requested", payload: { turnId, gateId, kind: approval.kind,
                    question: { ...approval.question, id: gateId }, outline: approval.outline } });
                  return "gate";
                }
                const approved = resolved.type === "gate.resolved" && (
                  resolved.payload.optionId === approval.approveOption ||
                  (approval.approveOptions?.includes(resolved.payload.optionId ?? "") ?? false)
                );
                if (!approved) {
                  const feedback = resolved.type === "gate.resolved" ? resolved.payload.answer?.trim() ?? "" : "";
                  const wantsRevise = resolved.type === "gate.resolved" &&
                    (resolved.payload.optionId === "revise" || (resolved.payload.optionId !== "reject" && feedback.length > 0));
                  if (wantsRevise) {
                    const reason = feedback
                      ? `User rejected this action and requested revision: ${feedback}`
                      : "User rejected this action and requested a revised approach.";
                    record({ type: "tool.result", payload: { turnId, callId: call.callId, failed: true, text: reason } });
                    for (const rest of pending) {
                      if (rest.callId !== call.callId) {
                        record({ type: "tool.result", payload: { turnId, callId: rest.callId, failed: true, superseded: true,
                          text: "Skipped after user requested revision on an earlier call." } });
                      }
                    }
                    group.length = 0;
                    break;
                  }
                  record({ type: "turn.end", payload: { turnId, outcome: "rejected" } });
                  return "rejected";
                }
              }
              group.push(call);
              if (!tool?.parallelSafe || group.length === 4) break;
            }
            if ((last(inspect().turn, "turn.intervene")?.seq ?? 0) > step.seq) continue;
            const jobs = group.map(async call => {
              const ctx = { ...context, call };
              let result: ToolOutput;
              try {
                result = await waterfall(hooks?.["tools/execute"], ctx, async () => {
                  if ((last(inspect().turn, "turn.intervene")?.seq ?? 0) > step.seq) throw new Error("Skipped after user intervention");
                  const tool = this.services.tools.get(call.name);
                  if (!tool) throw new Error(`Unknown tool: ${call.name}`);
                  record({ type: "tool.call", payload: { turnId, ...call } });
                  return tool.execute(call, context);
                });
              } catch (error) {
                if (error instanceof Parked) throw error;
                inspect(true);
                result = { text: error instanceof Error ? error.message : String(error), failed: true };
              }
              result = await waterfall(hooks?.["tools/post-execute"], { ...ctx, result }, async () => result);
              inspect(true);
              const stored = await this.services.storeResult(this.sessionId, call.callId, result.text);
              record({ type: "tool.result", payload: { turnId, callId: call.callId, failed: result.failed, ...stored } }, true);
            });
            const failed = (await Promise.allSettled(jobs)).find(r => r.status === "rejected");
            if (failed?.status === "rejected") throw failed.reason;
            continue;
          }
          if (!stepEnd || stepEnd.seq < step.seq) {
            record({ type: "step.end", payload: { turnId, stepId: step.payload.stepId } });
          }
          if (!calls.length && (last(turn, "turn.intervene")?.seq ?? 0) < step.seq) {
            record({ type: "turn.end", payload: { turnId, outcome: "completed" } });
            return "completed";
          }
        }
        const count = modelSteps.length;
        if (step && (!reply || reply.seq < step.seq) && (!stepEnd || stepEnd.seq < step.seq)) {
          record({ type: "step.end", payload: { turnId, stepId: step.payload.stepId } });
        }
        if (count >= (this.services.maxSteps ?? 64)) throw new Error("Agent step limit reached");
        const stepId = `${turnId}:${count + 1}`;
        const request = new AbortController();
        this.requests.set(turnId, request);
        const context = { sessionId: this.sessionId, turnId, stepId, signal: AbortSignal.any([controller.signal, request.signal]) };
        record({ type: "step.start", payload: { turnId, stepId, label: "Model request" } });
        let messages;
        try {
          messages = await waterfall(hooks?.["agent/pre-step"], context, () => this.services.prepareContext(inspect().events, context));
        } catch (error) {
          inspect();
          if (request.signal.aborted) continue;
          throw error;
        }
        if (request.signal.aborted) continue;
        for (let attempt = 0; ; attempt++) {
          let response;
          try {
            inspect();
            response = await waterfall(hooks?.["agent/request"], { ...context, messages }, async () => {
              inspect();
              return this.services.model(messages, context);
            });
          } catch (error) {
            inspect();
            if (request.signal.aborted) break;
            const decision = await waterfall(hooks?.["agent/request-error"], { ...context, error }, async () => "fail" as const);
            const retry = attempt === 0 && decision === "retry";
            record({ type: "assistant.attempt", payload: { turnId, reason: String(error), outcome: retry ? "retry" : "failed" } });
            if (!retry) throw error;
            continue;
          }
          const { events: journal } = inspect(true);
          if (request.signal.aborted) break;
          const calls = journalCalls(journal, response.calls);
          const reasoning = normalizeBoundedReasoning(response.reasoning);
          this.append({
            type: "assistant.message",
            payload: { turnId, text: response.text, calls, ...(reasoning ? { reasoning } : {}) },
          }, journal.length);
          break;
        }
        this.requests.delete(turnId);
      }
    } catch (error) {
      if (error instanceof Parked) return error.message;
      const message = error instanceof Error ? error.message : String(error);
      try { record({ type: "turn.end", payload: { turnId, outcome: "failed", error: message } }, true); }
      catch (ended) { if (ended instanceof Parked) return ended.message; throw ended; }
      return "failed";
    } finally { this.requests.delete(turnId); this.running.delete(turnId); }
  }
}
