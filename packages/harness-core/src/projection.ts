import type { SessionEvent, RecordedCall, SessionAttachment } from "../../contracts/src/session-events";
import type { AgentImageRun, AgentMessage, AgentQuestion, AgentReference, AgentTask } from "../../contracts/src/uiPort";
import { approvedPages, settleOutline } from "./outline.ts";
import { recoveryForTurn } from "./document-state.ts";

export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; attachments?: SessionAttachment[]; mentions?: string[]; reference?: AgentReference }
  | { role: "assistant"; content: string; calls?: RecordedCall[] }
  | { role: "tool"; content: string; callId: string };

/** Replayed user input enters the model context when its turn starts. */
export function deriveModelMessages(events: readonly SessionEvent[]): ModelMessage[] {
  const messages: ModelMessage[] = [];
  const inputs = new Map<string, Extract<SessionEvent, { type: "user.message" }>["payload"]>();
  const sent = new Set<string>();
  let compact: Extract<SessionEvent, { type: "compaction.applied" }> | undefined;
  for (const event of events) {
    if (event.sessionId !== events[0].sessionId) throw new Error("Mixed session history");
    if (event.type === "compaction.applied" && (!compact || event.payload.throughSeq >= compact.payload.throughSeq)) compact = event;
  }
  const through = compact?.payload.throughSeq ?? 0;
  const results = new Map<string, Map<string, string>>();
  const gates = new Map<string, string>();
  const removed = new Set<string>();
  for (const event of events) {
    if (event.type === "tool.result") {
      const { turnId, callId, text } = event.payload;
      const turn = results.get(turnId) ?? new Map<string, string>();
      turn.set(callId, text);
      results.set(turnId, turn);
    }
  }
  if (compact) {
    for (const e of events) if (e.seq <= through && e.type === "system.message") {
      messages.push({ role: "system", content: e.payload.text });
    }
    messages.push({ role: "assistant", content: compact.payload.summary });
  }
  for (const event of events) {
    if (event.type === "user.message" && !inputs.has(event.payload.messageId)) {
      inputs.set(event.payload.messageId, event.payload);
    }
    let answered = false;
    if (event.type === "gate.requested") gates.set(event.payload.turnId, event.payload.gateId);
    if (event.type === "queue.removed" && !sent.has(event.payload.messageId)) removed.add(event.payload.messageId);
    if (event.type === "turn.end") gates.delete(event.payload.turnId);
    if (event.type === "gate.resolved" && gates.get(event.payload.turnId) === event.payload.gateId) {
      answered = true;
      gates.delete(event.payload.turnId);
    }
    if (event.seq <= through) {
      if (event.type === "turn.start") sent.add(event.payload.messageId);
      continue;
    }
    switch (event.type) {
      case "system.message": messages.push({ role: "system", content: event.payload.text }); break;
      case "turn.start": {
        const { messageId } = event.payload;
        const input = inputs.get(messageId);
        if (input && !sent.has(messageId) && !removed.has(messageId)) {
          const { text, messageId: _, ...context } = input;
          messages.push({ role: "user", content: text, ...context });
          sent.add(messageId);
        }
        break;
      }
      case "assistant.message": {
        const { calls, text, turnId } = event.payload;
        const resolved = results.get(turnId);
        // Providers reject an assistant tool request followed by only some
        // results. Keep the complete exchange together on interrupted turns.
        if (calls?.length && !calls.every(call => resolved?.has(call.callId))) break;
        messages.push({ role: "assistant", content: text, ...(calls?.length ? { calls } : {}) });
        for (const call of calls ?? []) {
          messages.push({ role: "tool", callId: call.callId, content: resolved!.get(call.callId)! });
        }
        break;
      }
      case "turn.intervene": messages.push({ role: "user", content: event.payload.text }); break;
      case "gate.resolved":
        if (answered && (event.payload.answer || event.payload.optionId)) {
          messages.push({ role: "user", content: event.payload.answer || event.payload.optionId! });
        }
        break;
    }
  }
  return messages;
}

export type GateLabels = (kind: "pptx_brief" | "pptx_outline_gate") => { text: string; approve: string };
function displayQuestion(event: Extract<SessionEvent, { type: "gate.requested" }>, labels?: GateLabels): AgentQuestion {
  const { question, kind, gateId } = event.payload;
  const fixed = (kind === "pptx_brief" || kind === "pptx_outline_gate") && labels?.(kind);
  return { ...question, id: gateId, kind, text: fixed ? fixed.text : question.text,
    options: question.options.map(option => fixed && question.options.length === 1 ? { ...option, label: fixed.approve } : { ...option }) };
}

export function projectUiTask(events: readonly SessionEvent[], labels?: GateLabels): AgentTask {
  const head = events[0];
  if (head?.type !== "session.created") throw new Error("Missing session header");
  const messages: AgentMessage[] = [];
  const turns = new Map<string, AgentTask>();
  const attempts = new Map<string, AgentTask>();
  const queued = new Map<string, { id: string; text: string }>();
  const seen = new Set<string>();
  const prompts = new Map<string, string>();
  const imageRuns = new Map<string, AgentImageRun>();
  const turnPrompts = new Map<string, string>();
  const pendingTools = new Map<string, { kind: "script" | "mcp"; name: string; purpose?: string }>();
  const confirmedOutlines = new Map<string, NonNullable<AgentTask["outline"]>>();
  const base: AgentTask = {
    id: head.sessionId, conversationId: head.sessionId, title: head.payload.title,
    folderId: head.payload.folderId, status: "idle", phase: "", steps: [],
    messages: [], suggestion: null, question: null,
  };
  let latest = base;
  for (const event of events.slice(1)) {
    if (event.sessionId !== head.sessionId) throw new Error("Mixed session history");
    if (event.type === "user.message") {
      const { messageId: id, text, reference } = event.payload;
      if (!seen.has(id)) {
        messages.push({ id, text, role: "user", createdAt: event.at, ...(reference ? { reference } : {}) });
        seen.add(id);
        prompts.set(id, text);
        queued.set(id, { id, text });
      }
      continue;
    }
    if (event.type === "turn.start") {
      const { turnId, retryOf, messageId, documentType } = event.payload;
      const previous = retryOf ? turns.get(retryOf) : undefined;
      const root = previous?.logicalTaskId ?? turnId;
      const priorAttempt = attempts.get(root);
      const kind = documentType ?? head.payload.documentType;
      latest = { ...base, id: turnId, logicalTaskId: root, status: "working", startedAt: event.at,
        attempt: (priorAttempt?.attempt ?? 0) + 1, steps: [], messages: [],
        ...(kind === "docx" || kind === "xlsx" || kind === "pptx" || kind === "img" ? { documentType: kind } : {}),
      };
      if (event.payload.batch) {
        latest.batch = event.payload.batch.map(file => ({ ...file, status: "queued", suggestion: null }));
      } else if (priorAttempt?.batch) {
        latest.batch = priorAttempt.batch.map(item => item.status === "completed" ? { ...item } :
          { fileId: item.fileId, name: item.name, status: "queued", suggestion: null });
      }
      const resumedDraft = event.payload.resumeDraftOf && turns.get(event.payload.resumeDraftOf)?.wordDraft;
      if (resumedDraft) latest.wordDraft = structuredClone(resumedDraft);
      if (priorAttempt?.outline) latest.outline = priorAttempt.outline.map(page => ({
        ...page, state: event.payload.resume_checkpoint && page.state === "ready" ? "ready" : "queued",
      }));
      queued.delete(messageId);
      turns.set(turnId, latest);
      attempts.set(root, latest);
      const prompt = prompts.get(messageId);
      if (prompt !== undefined) turnPrompts.set(turnId, prompt);
      if (kind === "img") imageRuns.set(turnId, { taskId: turnId, status: "running", prompt: prompts.get(messageId) ?? "",
        ...(event.payload.baseTaskId ? { baseTaskId: event.payload.baseTaskId } : {}) });
      continue;
    }
    if (event.type === "queue.removed") {
      if (queued.delete(event.payload.messageId)) {
        const index = messages.findIndex(message => message.role === "user" && message.id === event.payload.messageId);
        if (index >= 0) messages.splice(index, 1);
      }
      continue;
    }
    if (!("turnId" in event.payload)) continue;
    const task = turns.get(event.payload.turnId);
    if (!task) continue;
    if (event.type === "draft.paragraph") {
      const { title, paragraph, id } = event.payload;
      const draft = task.wordDraft ??= { title, paragraphs: [] };
      draft.title = title;
      const index = draft.paragraphs.findIndex(item => item.id === id);
      if (paragraph && index < 0) draft.paragraphs.push(paragraph);
      else if (index >= 0) draft.paragraphs.splice(index, 1, ...(paragraph ? [paragraph] : []));
      continue;
    }
    if (event.type === "edit.reviewed") {
      if (task.finishedAt !== undefined && task.suggestion?.id === event.payload.suggestionId) {
        const { action } = event.payload;
        task.suggestion = action === "reject" ? null : { ...task.suggestion, applied: action === "apply" };
      }
      continue;
    }
    if (task.finishedAt !== undefined) continue;
    switch (event.type) {
      case "step.start": {
        task.steps.push({ id: event.payload.stepId, label: event.payload.label, state: "active" });
        task.phase = event.payload.label;
        const item = task.batch?.find(item => item.fileId === event.payload.fileId);
        if (item && item.status === "queued") { item.status = "running"; item.taskId = task.id; }
        break;
      }
      case "tool.call": {
        const { name, turnId, callId } = event.payload;
        const kind = name.startsWith("mcp_") ? "mcp" : name.startsWith("script_run") ? "script" : undefined;
        const purpose = event.payload.args.purpose;
        if (kind) pendingTools.set(JSON.stringify([turnId, callId]), { kind, name,
          ...(name === "script_run_with_network" && typeof purpose === "string" && { purpose: purpose.slice(0, 240) }) });
        break;
      }
      case "tool.result": {
        const { turnId, callId, text, failed, spill } = event.payload;
        const key = JSON.stringify([turnId, callId]);
        const tool = pendingTools.get(key);
        if (!tool) break;
        pendingTools.delete(key);
        const preview = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
        (task.toolResults ??= []).push({ ...tool, callId, text: preview, failed, truncated: !!spill || preview.length < text.length });
        break;
      }
      case "step.end": {
        const step = task.steps.find(item => item.id === event.payload.stepId);
        if (step) step.state = "done";
        if (event.payload.outline) task.outline = event.payload.outline.map(page => ({ ...page }));
        const receipt = event.payload.item;
        const item = receipt && task.batch?.find(item => item.fileId === receipt.fileId);
        if (receipt && item && item.status === "running") {
          item.status = receipt.status;
          item.error = receipt.error;
          item.suggestion = receipt.suggestion ? { ...receipt.suggestion } : null;
        }
        break;
      }
      case "assistant.message":
        if (event.payload.text) messages.push({ id: `${task.id}:${event.seq}`, role: "agent", text: event.payload.text, createdAt: event.at });
        break;
      case "turn.intervene":
        task.updatedRequirement = event.payload.text;
        messages.push({ id: `${task.id}:${event.seq}`, role: "user", text: event.payload.text, createdAt: event.at });
        break;
      case "gate.requested": {
        task.question = displayQuestion(event, labels);
        const prompt = turnPrompts.get(task.id);
        const confirmed = event.payload.kind === "pptx_outline_gate" && prompt !== undefined ? confirmedOutlines.get(prompt) : undefined;
        const outline = confirmed ?? event.payload.outline;
        if (outline) task.outline = outline.map(page => ({ ...page }));
        task.status = "awaiting-review";
        break;
      }
      case "gate.resolved":
        if (task.question?.id === event.payload.gateId) {
          if (task.question.kind === "sandbox_escalation" && event.payload.optionId === "reject" &&
              task.question.details?.some(detail => detail.label === "Outbound network")) task.networkDeclined = true;
          if (task.question.kind === "pptx_outline_gate") {
            const edited = approvedPages(event.payload.answer);
            if (edited) {
              task.outline = edited;
              const prompt = turnPrompts.get(task.id);
              if (prompt !== undefined) confirmedOutlines.set(prompt, edited);
            }
          }
          task.question = null;
          task.status = "working";
        }
        break;
      case "turn.paused": task.status = "paused"; break;
      case "turn.resumed": task.status = task.question ? "awaiting-review" : "working"; break;
      case "artifact.changed":
        if (!/(?:^|[\\/])\.officedex-proposal-[^\\/]+[\\/]/.test(event.payload.path)) {
          task.artifact = { path: event.payload.path, name: event.payload.name };
        }
        break;
      case "turn.end": {
        task.finishedAt = event.at;
        task.outcome = event.payload.outcome;
        if (task.outline) task.outline = settleOutline(task.outline, event.payload.outcome);
        task.error = event.payload.error;
        const { edit } = event.payload;
        const recovery = task.documentType === "pptx" && task.outcome === "failed" ? recoveryForTurn(events, task.id) : undefined;
        if (recovery) {
          const { checkpoint } = recovery;
          task.recovery = {
            readyPages: checkpoint.readyPages ?? task.outline?.filter(page => page.state === "ready").length,
            totalPages: checkpoint.totalPages ?? task.outline?.length,
          };
          if ((task.recovery.readyPages ?? 0) > 0) task.outcome = "partial";
        }
        if (edit?.status === "no-changes") task.noChanges = true;
        if (edit?.status === "saved") task.suggestion = { ...edit.suggestion };
        if (edit?.status === "unsaved") {
          task.outcome = "failed";
          task.failureKind = "other";
          task.error = edit.reason;
        }
        if (task.batch) {
          for (const item of task.batch) if (item.status === "queued" || item.status === "running") item.status = "stopped";
          if (task.outcome === "completed" && task.batch.some(item => item.status !== "completed")) {
            task.outcome = task.batch.some(item => item.status === "completed") ? "partial" : "failed";
          }
        }
        task.status = "done";
        task.question = null;
        const run = imageRuns.get(task.id);
        if (run) {
          run.status = task.outcome === "completed" ? "done" : task.outcome === "failed" ? "failed" : "cancelled";
          if (task.error) run.error = task.error;
        }
        break;
      }
    }
  }
  const result = { ...latest, messages, queued: [...queued.values()], history: [...attempts.values()].filter(task => task !== latest) };
  if (latest.documentType === "img" && imageRuns.size) {
    const runs = [...imageRuns.values()];
    result.image = { runs };
    result.history = result.history.filter(task => task.documentType !== "img");
    if (runs.some(run => run.status === "running")) {
      result.status = "writing";
      delete result.finishedAt;
      delete result.outcome;
    }
  }
  return result;
}
