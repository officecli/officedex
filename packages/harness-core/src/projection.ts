import type { SessionEvent, RecordedCall, SessionAttachment } from "../../contracts/src/session-events";
import type { AgentImageRun, AgentMessage, AgentPlanStep, AgentQuestion, AgentReference, AgentStep, AgentStepCall, AgentTask } from "../../contracts/src/uiPort";
import { approvedPages, settleOutline } from "./outline.ts";
import { recoveryForTurn } from "./document-state.ts";
import { projectQueue } from "./queue.ts";
import { approvalNodeKind, approveSessionOption, type SessionApprovalGrant } from "../../contracts/src/approval.ts";

function offeredGrant({ question, kind }: Extract<SessionEvent, { type: "gate.requested" }>["payload"]) {
  const meta = question.approvalScope;
  if (!meta || question.allowFreeform || meta.highRisk || meta.editSummary?.overwrite || meta.network ||
      !question.options.some(option => option.id === approveSessionOption)) return;
  const { scope, grantKey: key, grantBinding: binding, serverId, serverName, serverRevision, toolName } = meta;
  if (!key) return;
  const node = approvalNodeKind({ ...question, kind });
  if (scope === "routine_edits" && key === scope && node === "editApproval") return { scope, key, label: scope };
  if (typeof binding !== "string" || !binding) return;
  if (scope === "local_scripts" && key === scope && node === "scriptApproval" &&
      !meta.readPaths?.length && !meta.writePaths?.length) return { scope, key, binding, label: scope };
  if (scope === "mcp" && node === "mcpApproval" && serverId && toolName && key === `mcp:${serverId}:${toolName}`) {
    return { scope, key, binding, label: toolName, serverId, serverName, serverRevision, toolName };
  }
}

/** Authorization uses the full journal, never the compacted model context. */
export function deriveSessionGrants(events: readonly SessionEvent[]): SessionApprovalGrant[] {
  const grants = new Map<string, SessionApprovalGrant>();
  const pending = new Map<string, { gateId: string; grant: Omit<SessionApprovalGrant, "grantedAt"> }>();
  for (const event of events) {
    if (event.type === "gate.requested") {
      const { turnId, gateId } = event.payload;
      pending.delete(turnId);
      const grant = offeredGrant(event.payload);
      if (!grant) continue;
      if (grants.get(grant.key)?.binding !== grant.binding) grants.delete(grant.key);
      pending.set(turnId, { gateId, grant });
    } else if (event.type === "gate.resolved") {
      const { turnId, gateId, optionId } = event.payload;
      const offer = pending.get(turnId);
      if (!offer || offer.gateId !== gateId) continue;
      pending.delete(turnId);
      if (optionId === approveSessionOption) grants.set(offer.grant.key, { ...offer.grant, grantedAt: event.at });
    } else if (event.type === "turn.end") {
      pending.delete(event.payload.turnId);
    } else if (event.type === "approval.revoked") {
      if (event.payload.grantKey === undefined) grants.clear();
      else grants.delete(event.payload.grantKey);
    }
  }
  return [...grants.values()];
}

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
    if (event.type === "queue.edited" && !sent.has(event.payload.messageId)) {
      const input = inputs.get(event.payload.messageId);
      if (input) inputs.set(input.messageId, { ...input, text: event.payload.text });
    }
    let answered = false;
    // Structured questions deliver the answer in the tool result, not as a second user prompt.
    if (event.type === "gate.requested" && !event.payload.question.items?.length) {
      gates.set(event.payload.turnId, event.payload.gateId);
    }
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
          const { text, messageId: _, intent: _intent, ...context } = input;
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
        // A typed decline is delivered once, in the corresponding tool result.
        if (answered && !event.payload.reason && (event.payload.answer || event.payload.optionId)) {
          messages.push({ role: "user", content: event.payload.answer || event.payload.optionId! });
        }
        break;
    }
  }
  return messages;
}

const PLAN_STATUSES = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
const MAX_REASONING_CHARS = 16_384;

export function normalizeBoundedReasoning(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  let out = "";
  const limit = Math.min(value.length, MAX_REASONING_CHARS);
  for (let i = 0; i < limit; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) {
        if (out.length + 2 > MAX_REASONING_CHARS) break;
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      out += "\uFFFD";
    } else {
      out += value[i];
    }
    if (out.length >= MAX_REASONING_CHARS) break;
  }
  return out.trim() ? out : undefined;
}

function sanitizeReasoning(value: unknown): string | undefined {
  return normalizeBoundedReasoning(value);
}

function compactText(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  return `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function extractMcpTarget(rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const obj = rawArgs as Record<string, unknown>;
  for (const field of ["query", "url", "path", "fileName", "title", "page_id", "id", "fileId", "goal", "name", "key", "find", "purpose"]) {
    const value = obj[field];
    if (typeof value === "string" && value.trim()) return compactText(value, 100);
  }
  for (const value of Object.values(obj)) {
    if (typeof value === "string" && value.trim()) return compactText(value, 100);
  }
  return undefined;
}

function extractCallTarget(name: string, args: Record<string, unknown>): string | undefined {
  if (name === "mcp_call_tool" || name === "mcp_describe_tool") {
    return extractMcpTarget(args.arguments);
  }
  if (name === "office_create_document") {
    if (typeof args.fileName === "string" && args.fileName.trim()) return compactText(args.fileName, 80);
    if (typeof args.documentType === "string") return args.documentType.toUpperCase();
  }
  // Source lookups truncate visually; the link destination and tooltip need the original.
  if (name === "web_fetch" && typeof args.url === "string") return args.url.trim();
  if (name === "web_search" && typeof args.query === "string") return args.query.trim();
  if (name === "plan_update" && Array.isArray(args.steps)) {
    const active = args.steps.find(s => s && typeof s === "object" && (s as { status?: unknown }).status === "in_progress") as { title?: unknown } | undefined;
    if (typeof active?.title === "string" && active.title.trim()) return compactText(active.title, 120);
    return `${args.steps.length} steps`;
  }
  for (const field of ["query", "url", "path", "goal", "name", "key", "find", "slideId", "sheet", "purpose"]) {
    const value = args[field];
    if (typeof value === "string" && value.trim()) return compactText(value, 120);
  }
  return undefined;
}

function summarizeToolResult(text: string, failed?: boolean): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!failed && trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if ((parsed.status === "created" || parsed.status === "updated") && parsed.fileId && typeof parsed.name === "string") {
        return compactText(parsed.name, 120);
      }
      if (Array.isArray(parsed.results)) return `${parsed.results.length} results`;
      if (Array.isArray(parsed.skills)) return `${parsed.skills.length} skills`;
      if (Array.isArray(parsed.steps) && typeof parsed.total === "number") {
        return `${typeof parsed.completed === "number" ? parsed.completed : 0}/${parsed.total} steps`;
      }
      if (typeof parsed.summary === "string" && parsed.summary.trim()) return compactText(parsed.summary, 160);
      if (typeof parsed.title === "string" && parsed.title.trim()) return compactText(parsed.title, 160);
      if (parsed.saved === true && typeof parsed.key === "string") return `Saved ${parsed.key}`;
      if (parsed.deleted === true && typeof parsed.key === "string") return `Deleted ${parsed.key}`;
    } catch {
      // Fall through to plain-text excerpt
    }
  }
  return compactText(trimmed, 160);
}

function sourceLookupOf(name: string, text: string, failed?: boolean): AgentStepCall["sourceLookup"] {
  if (name !== "web_search" && name !== "web_fetch") return;
  if (failed) return "unavailable";
  try {
    const result = JSON.parse(text);
    if (result?.unavailable === true) return "unavailable";
    if (name === "web_search" && Array.isArray(result?.results)) return result.results.length ? "found" : "empty";
    if (name === "web_fetch" && typeof result?.text === "string") return result.text.trim() ? "found" : "empty";
  } catch {
    // Older tool receipts may contain plain text rather than structured evidence.
  }
}

export type GateLabels = (kind: "pptx_brief" | "pptx_outline_gate") => { text: string; approve: string };
function displayQuestion(event: Extract<SessionEvent, { type: "gate.requested" }>, labels?: GateLabels): AgentQuestion {
  const { question, kind, gateId } = event.payload;
  const fixed = (kind === "pptx_brief" || kind === "pptx_outline_gate") && labels?.(kind);
  return { ...question, id: gateId, kind, text: fixed ? fixed.text : question.text,
    options: question.options.map(option => fixed && question.options.length === 1 ? { ...option, label: fixed.approve } : { ...option }) };
}

export function sessionFolderId(events: readonly SessionEvent[]): string {
  const head = events[0];
  if (head?.type !== "session.created") throw new Error("Missing session header");
  let folderId = head.payload.folderId;
  for (let index = events.length - 1; index > 0; index -= 1) {
    const event = events[index];
    if (event.type === "session.moved") {
      folderId = event.payload.folderId;
      break;
    }
  }
  return folderId;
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
  type PendingTool = {
    kind: "script" | "mcp";
    name: string;
    serverId?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
    purpose?: string;
  };
  const pendingTools = new Map<string, PendingTool>();
  const stepCalls = new Map<string, { call: AgentStepCall; startedAt: number }>();
  const pendingDescribeCalls = new Map<string, { step?: AgentStep; call: AgentStepCall; tool: PendingTool; startedAt: number }>();
  const actionStarted = new Set<string>();
  const confirmedOutlines = new Map<string, NonNullable<AgentTask["outline"]>>();
  const base: AgentTask = {
    id: head.sessionId, conversationId: head.sessionId, title: head.payload.title,
    folderId: head.payload.folderId, status: "idle", phase: "", steps: [],
    messages: [], suggestion: null, question: null,
  };
  let latest = base;
  let modelId = head.payload.modelId;
  let title = base.title;
  let folderId = base.folderId;
  for (const event of events.slice(1)) {
    if (event.sessionId !== head.sessionId) throw new Error("Mixed session history");
    if (event.type === "session.model") {
      modelId = event.payload.modelId;
      continue;
    }
    if (event.type === "session.titled") {
      title = event.payload.title;
      continue;
    }
    if (event.type === "session.moved") {
      folderId = event.payload.folderId;
      continue;
    }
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
    if (event.type === "queue.edited") {
      const { messageId: id, text } = event.payload;
      const message = messages.find(item => item.id === id);
      if (message && queued.has(id)) {
        message.text = text;
        prompts.set(id, text);
      }
      continue;
    }
    if (event.type === "turn.start") {
      const { turnId, retryOf, messageId, documentType } = event.payload;
      const previous = retryOf ? turns.get(retryOf) : undefined;
      const root = previous?.logicalTaskId ?? turnId;
      const priorAttempt = attempts.get(root);
      const kind = documentType ?? head.payload.documentType;
      latest = { ...base, id: turnId, logicalTaskId: root, sourceMessageId: messageId, status: "working", startedAt: event.at,
        ...(event.payload.wordStage && { wordStage: true }),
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
        const step: AgentStep = { id: event.payload.stepId, label: event.payload.label, state: "active", startedAt: event.at };
        task.steps.push(step);
        if (event.payload.label !== "Model request") actionStarted.add(task.id);
        if (event.payload.label === "Model request") {
          task.phase = task.plan?.find(item => item.status === "in_progress")?.title.trim() ?? "";
        } else {
          task.phase = event.payload.label;
        }
        const item = task.batch?.find(item => item.fileId === event.payload.fileId);
        if (item && item.status === "queued") { item.status = "running"; item.taskId = task.id; }
        break;
      }
      case "tool.call": {
        const { name, turnId, callId, args } = event.payload;
        if (name === "office_create_document" &&
            (args.documentType === "xlsx" || args.documentType === "docx" || args.documentType === "pptx")) {
          task.documentType = args.documentType;
        }
        const kind = name.startsWith("mcp_") ? "mcp" : name.startsWith("script_run") ? "script" : undefined;
        const purpose = args.purpose;
        const isMcpMeta = name === "mcp_call_tool" || name === "mcp_describe_tool";
        const serverId = isMcpMeta && typeof args.serverId === "string" && args.serverId.trim() ? args.serverId.trim() : undefined;
        const toolName = isMcpMeta && typeof args.toolName === "string" && args.toolName.trim() ? args.toolName.trim() : undefined;
        const mcpArgs = name === "mcp_call_tool" && args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : undefined;
        const target = extractCallTarget(name, args);
        const callEntry: AgentStepCall = {
          callId,
          name,
          ...(serverId ? { serverId } : {}),
          ...(toolName ? { toolName } : {}),
          ...(target ? { target } : {}),
          status: "running",
        };
        const currentStep = task.steps.find(step => step.state === "active" && step.label === "Model request") ?? task.steps.at(-1);
        // Hide lazy-loading internal `mcp_describe_tool` calls unless they fail.
        if (name === "mcp_describe_tool") {
          pendingDescribeCalls.set(JSON.stringify([turnId, callId]), {
            step: currentStep,
            call: callEntry,
            tool: { kind: "mcp", name, ...(serverId ? { serverId } : {}), ...(toolName ? { toolName } : {}) },
            startedAt: event.at,
          });
          break;
        }
        actionStarted.add(task.id);
        if (kind) pendingTools.set(JSON.stringify([turnId, callId]), {
          kind,
          name,
          ...(serverId ? { serverId } : {}),
          ...(toolName ? { toolName } : {}),
          ...(mcpArgs ? { arguments: mcpArgs } : {}),
          ...(name === "script_run_with_network" && typeof purpose === "string" && { purpose: purpose.slice(0, 240) }),
        });
        // Progress steps from a previous sibling may already have finished.
        if (currentStep) {
          (currentStep.calls ??= []).push(callEntry);
          stepCalls.set(JSON.stringify([turnId, callId]), { call: callEntry, startedAt: event.at });
        }
        if (name === "plan_update" && Array.isArray(args.steps)) {
          const plan: AgentPlanStep[] = args.steps
            .filter((s): s is { title: string; status: AgentPlanStep["status"] } =>
              Boolean(s && typeof s === "object" && typeof (s as { title?: unknown }).title === "string" &&
                PLAN_STATUSES.has(String((s as { status?: unknown }).status))))
            .map(s => ({ title: s.title, status: s.status }));
          if (plan.length) {
            task.plan = plan;
            const active = plan.find(s => s.status === "in_progress");
            task.phase = active ? active.title : "";
          }
        }
        break;
      }
      case "tool.result": {
        const { turnId, callId, text, failed, spill } = event.payload;
        const key = JSON.stringify([turnId, callId]);
        const described = pendingDescribeCalls.get(key);
        if (described) {
          pendingDescribeCalls.delete(key);
          if (!event.payload.superseded && failed) {
            described.call.status = "failed";
            described.call.durationMs = Math.max(0, event.at - described.startedAt);
            const summary = summarizeToolResult(text, failed);
            if (summary) described.call.summary = summary;
            if (described.step) (described.step.calls ??= []).push(described.call);
            const preview = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
            (task.toolResults ??= []).push({ ...described.tool, callId, text: preview, failed, truncated: !!spill || preview.length < text.length });
          }
          break;
        }
        const tracked = stepCalls.get(key);
        if (event.payload.superseded) {
          if (tracked) tracked.call.status = "skipped";
          stepCalls.delete(key);
          pendingTools.delete(key);
          break;
        }
        if (tracked) {
          tracked.call.status = failed ? "failed" : "done";
          tracked.call.durationMs = Math.max(0, event.at - tracked.startedAt);
          const lookup = sourceLookupOf(tracked.call.name, text, failed);
          if (lookup) {
            tracked.call.sourceLookup = lookup;
            // A failed fallback does not erase sources already collected in this turn.
            if (task.sourceLookup !== "found") task.sourceLookup = lookup;
          }
          const summary = lookup === "empty" || lookup === "unavailable" ? undefined : summarizeToolResult(text, failed);
          if (summary) tracked.call.summary = summary;
          stepCalls.delete(key);
        }
        const tool = pendingTools.get(key);
        if (!tool) break;
        pendingTools.delete(key);
        const preview = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "");
        (task.toolResults ??= []).push({ ...tool, callId, text: preview, failed, truncated: !!spill || preview.length < text.length });
        break;
      }
      case "step.end": {
        const step = task.steps.find(item => item.id === event.payload.stepId);
        if (step) {
          step.state = event.payload.failed ? "active" : "done";
          if (typeof event.payload.label === "string" && event.payload.label.trim()) {
            step.label = event.payload.label.trim();
          }
          const reasoning = sanitizeReasoning(event.payload.reasoning);
          if (reasoning) step.reasoning = reasoning;
          const startedAt = step.startedAt;
          if (startedAt !== undefined) step.durationMs = Math.max(0, event.at - startedAt);
        }
        if (event.payload.outline) task.outline = event.payload.outline.map(page => ({ ...page }));
        if (event.payload.outlineTheme) task.outlineTheme = { ...event.payload.outlineTheme };
        const receipt = event.payload.item;
        const item = receipt && task.batch?.find(item => item.fileId === receipt.fileId);
        if (receipt && item && item.status === "running") {
          item.status = receipt.status;
          item.error = receipt.error;
          item.suggestion = receipt.suggestion ? { ...receipt.suggestion } : null;
        }
        break;
      }
      case "assistant.message": {
        const reasoning = sanitizeReasoning(event.payload.reasoning);
        if (reasoning) {
          const currentStep = task.steps.at(-1);
          if (currentStep) currentStep.reasoning = reasoning;
        }
        // The model request starts before the model can speak. It is the actual
        // dispatch, not that request (or turn.end), that separates the preamble.
        // Declared calls are present even if execution is parked for approval.
        if (event.payload.text) messages.push({
          id: `${task.id}:${event.seq}`, role: "agent", text: event.payload.text, createdAt: event.at,
          phase: !actionStarted.has(task.id) && event.payload.calls?.length ? "preamble" : "reply",
        });
        break;
      }
      case "turn.intervene":
        task.updatedRequirement = event.payload.text;
        if (event.payload.fromQueue) {
          queued.delete(event.payload.messageId!);
          const index = messages.findIndex(message => message.id === event.payload.messageId);
          if (index >= 0) messages.splice(index, 1);
        }
        messages.push({ id: event.payload.messageId ?? `${task.id}:${event.seq}`, role: "user", text: event.payload.text, createdAt: event.at });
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
          const { gateId, optionId, reason, replyId } = event.payload;
          const question = task.question;
          const nodeKind = approvalNodeKind(question);
          if (optionId && question.kind && nodeKind && question.options.some(option => option.id === optionId) &&
              !task.resolvedApprovals?.some(approval => approval.gateId === gateId)) {
            const replyMessageId = reason ? replyId ?? `${task.id}:${event.seq}` : undefined;
            (task.resolvedApprovals ??= []).push({
              gateId, kind: question.kind, nodeKind, optionId, resolvedAt: new Date(event.at).toISOString(),
              text: question.text, approvalScope: question.approvalScope, details: question.details, changes: question.changes,
              ...(reason && { reason, replyMessageId }),
            });
            if (reason && replyMessageId && !seen.has(replyMessageId)) {
              messages.push({ id: replyMessageId, role: "user", text: reason, createdAt: event.at });
              seen.add(replyMessageId);
            }
          }
          if (task.question.kind === "sandbox_escalation" && event.payload.optionId === "reject" &&
              (task.question.approvalScope?.network === true ||
                task.question.details?.some(detail => detail.label === "Outbound network"))) task.networkDeclined = true;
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
          task.artifact = { path: event.payload.path, name: event.payload.name,
            ...(task.documentType === "xlsx" && { fileId: event.payload.fileId }) };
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
  const journalSeq = events.at(-1)?.seq;
  const firstPrompt = events.find(event => event.type === "user.message")?.payload.text;
  const result = { ...latest, messages, title, folderId, ...(modelId && { modelId }), sessionGrants: deriveSessionGrants(events),
    ...(!head.payload.titleMode && !head.payload.origin && firstPrompt &&
      head.payload.title === firstPrompt.trim().slice(0, 80) ? { legacyPromptTitle: true } : {}),
    ...(typeof journalSeq === "number" && Number.isFinite(journalSeq) && journalSeq > 0 ? { journalSeq } : {}),
    queued: projectQueue(events).pending.map(({ messageId: id, text }) => ({ id, text })),
    history: [...turns.values()].filter(task => task !== latest) } satisfies AgentTask;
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
