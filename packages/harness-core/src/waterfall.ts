import type { RecordedCall, SessionPayloads } from "../../contracts/src/session-events";
import type { ModelMessage } from "./projection.ts";

export interface StepContext {
  sessionId: string;
  turnId: string;
  stepId: string;
  signal: AbortSignal;
}
export type Reply = Pick<SessionPayloads["assistant.message"], "text" | "calls" | "reasoning">;
export type ToolOutput = Pick<SessionPayloads["tool.result"], "text" | "failed">;
type ToolContext = StepContext & { call: Readonly<RecordedCall> };
export type Approval = Pick<SessionPayloads["gate.requested"], "kind" | "question" | "outline"> & {
  approveOption: string;
  approveOptions?: readonly string[];
};
export type Stage<C, R> = (context: C, next: () => Promise<R>) => Promise<R>;
export interface Waterfall {
  "agent/pre-step": Stage<StepContext, ModelMessage[]>;
  "agent/request": Stage<StepContext & { messages: ModelMessage[] }, Reply>;
  "agent/request-error": Stage<StepContext & { error: unknown }, "retry" | "fail">;
  "tools/pre-execute": Stage<ToolContext, Approval | undefined>;
  "tools/execute": Stage<ToolContext, ToolOutput>;
  "tools/post-execute": Stage<ToolContext & { result: ToolOutput }, ToolOutput>;
}
export type Hooks = { [K in keyof Waterfall]?: readonly Waterfall[K][] };

export function waterfall<C, R>(
  stages: readonly Stage<C, R>[] | undefined, context: C, terminal: () => Promise<R>,
): Promise<R> {
  let entered = -1;
  async function invoke(index: number): Promise<R> {
    if (index <= entered) throw new Error("Waterfall continuation already used");
    entered = index;
    const stage = stages?.[index];
    return stage ? stage(context, () => invoke(index + 1)) : terminal();
  }
  return invoke(0);
}
