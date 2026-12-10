import type { AgentMessage, AgentStep, AgentTask } from "../../shared/uiPort";

export function isModelRequestStep(step: AgentStep): boolean {
  return step.label === "Model request";
}

export interface Turn {
  id: string;
  user?: AgentMessage;
  attempts: AgentTask[];
  preamble: AgentMessage[];
  /** Keep all post-action text; not every backend emits a single final message. */
  reply: AgentMessage[];
  approvalReplies?: ReadonlyMap<string, AgentMessage>;
  isLatest: boolean;
}

const emptyTurn = (id: string, user?: AgentMessage): Turn => ({
  id, user, attempts: [], preamble: [], reply: [], isLatest: false,
});

export function buildTaskTurns(task: AgentTask | null, hostQueue: boolean): Turn[] {
  if (!task) return [];
  const queued = new Set(hostQueue ? task.queued?.map(message => message.id) : []);
  const runs = [...(task.history ?? []), task].filter(run => run.status !== "idle");
  return buildTurns(task.messages.filter(message => !queued.has(message.id)),
    hostQueue ? runs.map(run => run.queued?.length ? { ...run, queued: undefined } : run) : runs);
}

export function buildTurns(messages: readonly AgentMessage[], runs: readonly AgentTask[]): Turn[] {
  const approvalReplyIds = new Set(runs.flatMap(run => (run.resolvedApprovals ?? [])
    .flatMap(record => record.replyMessageId ? [record.replyMessageId] : [])));
  const approvalReplies = new Map<string, AgentMessage>();
  const turns: Turn[] = [];
  const byUser = new Map<string, Turn>();
  const preceding = new Map<AgentMessage, Turn>();
  let current: Turn | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      if (approvalReplyIds.has(message.id)) {
        approvalReplies.set(message.id, message);
        continue;
      }
      current = emptyTurn(message.id, message);
      turns.push(current);
      byUser.set(message.id, current);
    } else if (message.text.trim()) {
      if (!current) {
        current = emptyTurn(message.id);
        turns.push(current);
      }
      preceding.set(message, current);
    }
  }

  const unique = new Map(runs.map(run => [run.id, run]));
  const byRun = new Map<string, Turn>();
  const assistantRun = new Map<AgentMessage, AgentTask>();
  const byReply = new Map<string, Turn>();
  for (const [message, turn] of preceding) {
    // Host journal IDs are `${attemptId}:${seq}`. Older ports use named suffixes.
    const delimiter = message.id.lastIndexOf(":");
    const owner = delimiter < 0 ? undefined : unique.get(message.id.slice(0, delimiter));
    if (owner) {
      assistantRun.set(message, owner);
      if (!byReply.has(owner.id)) byReply.set(owner.id, turn);
    }
  }

  const groups = new Map<string, AgentTask[]>();
  const logicalBySource = new Map<string, string>();
  for (const run of unique.values()) {
    if (run.sourceMessageId && run.logicalTaskId) logicalBySource.set(run.sourceMessageId, run.logicalTaskId);
  }
  for (const run of unique.values()) {
    const logical = run.logicalTaskId ?? (run.sourceMessageId && logicalBySource.get(run.sourceMessageId));
    const key = logical ? `logical:${logical}` : run.sourceMessageId ? `user:${run.sourceMessageId}` : `run:${run.id}`;
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }

  const users = [...byUser.values()];
  const unresolved: AgentTask[][] = [];
  const attach = (group: AgentTask[], turn: Turn) => {
    turn.attempts.push(...group);
    for (const run of group) {
      byRun.set(run.id, turn);
      if (run.resolvedApprovals?.some(record => record.replyMessageId && approvalReplies.has(record.replyMessageId))) {
        turn.approvalReplies = approvalReplies;
      }
    }
  };
  for (const group of groups.values()) {
    const first = group[0];
    const explicit = group.map(run => byUser.get(run.sourceMessageId ?? "")).find(Boolean);
    const reply = group.map(run => byReply.get(run.id)).find(Boolean);
    const timestamp = first.startedAt;
    const prior = timestamp === undefined ? undefined : [...users].reverse().find(turn => turn.user!.createdAt <= timestamp);
    const turn = explicit ?? reply ?? prior;
    if (turn) attach(group, turn);
    else unresolved.push(group);
  }

  const unusedUsers = users.filter(turn => !turn.attempts.length);
  unresolved.forEach((group, index) => {
    // Only pair by index when the remaining record counts agree. Otherwise
    // keep older cards readable without assuming which prompt started them.
    const turn = unresolved.length === unusedUsers.length ? unusedUsers[index]
      : users.at(-1) ?? (turns.length === 1 && unresolved.length === 1 ? turns[0] : undefined);
    if (turn) attach(group, turn);
    else {
      const standalone = emptyTurn(group[0].id);
      turns.push(standalone);
      attach(group, standalone);
    }
  });

  for (const turn of turns) {
    turn.attempts.sort((a, b) => (a.startedAt ?? b.startedAt ?? 0) - (b.startedAt ?? a.startedAt ?? 0) ||
      (a.logicalTaskId && a.logicalTaskId === b.logicalTaskId ? (a.attempt ?? 1) - (b.attempt ?? 1) : 0));
  }

  for (const [message, fallback] of preceding) {
    const owner = assistantRun.get(message);
    const turn = (owner && byRun.get(owner.id)) ?? fallback;
    const attempt = owner ?? [...turn.attempts].reverse().find(run => run.startedAt !== undefined && run.startedAt <= message.createdAt)
      ?? turn.attempts[0];
    // Legacy text with no action boundary stays a reply. finishedAt is not
    // a boundary: a genuine final answer is normally recorded before turn.end.
    const actionAt = attempt?.steps.find(step => step.startedAt !== undefined && !isModelRequestStep(step))?.startedAt;
    const preamble = message.phase === "preamble" ||
      (!message.phase && actionAt !== undefined && message.createdAt < actionAt);
    (preamble ? turn.preamble : turn.reply).push(message);
  }

  const visible = turns.filter(turn => turn.user || turn.attempts.length || turn.preamble.length || turn.reply.length);
  const latest = visible.at(-1);
  if (latest) latest.isLatest = true;
  return visible;
}
