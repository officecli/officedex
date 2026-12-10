import { describe, expect, it } from "vitest";
import type { AgentMessage, AgentTask } from "../../shared/uiPort";
import { buildTurns } from "./buildTurns";

const user = (id: string, createdAt: number): AgentMessage => ({ id, role: "user", text: id, createdAt });
const agent = (id: string, createdAt: number, phase?: AgentMessage["phase"]): AgentMessage =>
  ({ id, role: "agent", text: id, createdAt, phase });
const run = (id: string, patch?: Partial<AgentTask>): AgentTask =>
  ({ id, title: id, folderId: "f", status: "done", steps: [], messages: [], question: null, suggestion: null, ...patch });

describe("buildTurns", () => {
  it("groups retries by logical identity and keeps replies with the originating request", () => {
    const turns = buildTurns([user("u1", 1), user("u2", 10), agent("retry:17", 15, "reply")], [
      run("first", { logicalTaskId: "first", sourceMessageId: "u1", startedAt: 2 }),
      run("other", { sourceMessageId: "u2", startedAt: 11 }),
      run("retry", { logicalTaskId: "first", startedAt: 14, attempt: 2 }),
    ]);
    expect(turns.map(turn => [turn.id, turn.attempts.map(item => item.id), turn.isLatest])).toEqual([
      ["u1", ["first", "retry"], false], ["u2", ["other"], true],
    ]);
    expect(turns[0].reply[0].id).toBe("retry:17");
  });

  it("merges legacy retries by their source message", () => {
    const [turn] = buildTurns([user("u1", 1)], [run("a", { sourceMessageId: "u1" }), run("b", { sourceMessageId: "u1" })]);
    expect(turn.attempts.map(item => item.id)).toEqual(["a", "b"]);
  });

  it("uses projected phase even when two events have the same timestamp", () => {
    const [turn] = buildTurns([user("u1", 1), agent("a:3", 3, "preamble"), agent("a:7", 3, "reply")], [
      run("a", { steps: [{ id: "model", label: "Model request", startedAt: 2, state: "done" }], finishedAt: 4 }),
    ]);
    expect(turn.preamble.map(message => message.id)).toEqual(["a:3"]);
    expect(turn.reply.map(message => message.id)).toEqual(["a:7"]);
  });

  it("uses known named-action start times, never turn-end time, for legacy text", () => {
    const [turn] = buildTurns([user("u1", 1), agent("intro", 4), agent("answer", 8)], [
      run("a", { startedAt: 2, finishedAt: 9, steps: [
        { id: "model", label: "Model request", startedAt: 2, state: "done" },
        { id: "action", label: "Read notes", startedAt: 5, state: "done" },
      ] }),
    ]);
    expect(turn.preamble[0].id).toBe("intro");
    expect(turn.reply[0].id).toBe("answer");
  });

  it("keeps older ID-less records readable using chronological and positional pairing", () => {
    const turns = buildTurns([user("u1", 1), agent("a:reply", 3), user("u2", 5), agent("answer", 8)], [
      run("a"), run("b", { startedAt: 6 }),
    ]);
    expect(turns.map(turn => [turn.attempts[0].id, turn.reply[0].id])).toEqual([["a", "a:reply"], ["b", "answer"]]);
    expect(buildTurns([user("u1", 1), user("u2", 2)], [run("a"), run("b")])
      .map(turn => turn.attempts[0].id)).toEqual(["a", "b"]);
  });
});
