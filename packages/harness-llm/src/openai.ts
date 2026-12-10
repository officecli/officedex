import type { RecordedCall } from "../../contracts/src/session-events";
import { ByokError, ByokTransport, byokEvents, byokJson } from "./byok-transport.ts";
import type { HostedDelta, HostedMessage, HostedReply, HostedRequest, HostedTool } from "./hosted.ts";

export type OpenAIRequest = Omit<HostedRequest, "onSettlement">;
export type OpenAIReply = Omit<HostedReply, "settlement">;

export interface OpenAIOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  protocol?: "chat" | "responses";
  fetch?: typeof globalThis.fetch;
}

const defaultBase = "https://api.openai.com/v1";
const errors = {
  invalid_request: "Invalid OpenAI provider request.",
  invalid_response: "The OpenAI provider returned an invalid response.",
  incomplete_response: "The OpenAI provider did not complete the response.",
  unauthorized: "The OpenAI provider rejected its credentials.",
  insufficient_credits: "The OpenAI provider has insufficient quota.",
  rate_limited: "The OpenAI provider rate limited the request.",
  upstream_error: "The OpenAI provider reported a failure.",
  aborted: "The OpenAI request was cancelled.",
} as const;

export class OpenAIError extends Error {
  readonly name = "OpenAIError";
  readonly code: keyof typeof errors;

  constructor(code: keyof typeof errors) {
    super(errors[code]);
    this.code = code;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OpenAIError("invalid_response");
  return value as Record<string, unknown>;
}

function parse(value: string): unknown {
  try { return JSON.parse(value); } catch { throw new OpenAIError("invalid_response"); }
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new OpenAIError("invalid_response");
  return value;
}

function index(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new OpenAIError("invalid_response");
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new OpenAIError("invalid_response");
  return value;
}

function checkAbort(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new OpenAIError("aborted");
}

function upstreamError(value: unknown) {
  const error = value && typeof value === "object" && !Array.isArray(value) ? record(value) : {};
  switch (error.code ?? error.type) {
    case "invalid_api_key": return new OpenAIError("unauthorized");
    case "insufficient_quota": return new OpenAIError("insufficient_credits");
    case "rate_limit_exceeded": return new OpenAIError("rate_limited");
    case "invalid_request_error":
    case "context_length_exceeded": return new OpenAIError("invalid_request");
    default: return new OpenAIError("upstream_error");
  }
}

function observe(observer: OpenAIRequest["onDelta"], delta: HostedDelta) {
  try { void Promise.resolve(observer?.(delta)).catch(() => {}); } catch {}
}

function chatMessage(message: HostedMessage) {
  if (message.role === "tool") return { role: "tool", content: message.content, tool_call_id: message.callId };
  if (message.role === "assistant" && message.calls?.length) {
    return { role: "assistant", content: message.content || null, tool_calls: message.calls.map(call => ({
      type: "function", id: call.callId, function: { name: call.name, arguments: JSON.stringify(call.args) },
    })) };
  }
  return { role: message.role, content: message.content };
}

function responsesInput(messages: readonly HostedMessage[]) {
  const input: object[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.callId, output: message.content });
      continue;
    }
    if (message.role !== "assistant" || message.content || !message.calls?.length) {
      input.push({ role: message.role, content: message.content });
    }
    if (message.role === "assistant") {
      for (const call of message.calls ?? []) input.push({
        type: "function_call", call_id: call.callId, name: call.name, arguments: JSON.stringify(call.args),
      });
    }
  }
  return input;
}

function toolDefinition({ name, description, parameters }: HostedTool) {
  return { name, ...(description !== undefined && { description }), parameters };
}

type ToolParts = { id: string; name: string; args: string };

function callResult({ id, name, args }: ToolParts, ids: Set<string>): RecordedCall {
  if (!id.trim() || ids.has(id) || !name.trim()) throw new OpenAIError("invalid_response");
  ids.add(id);
  return { callId: id, name, args: record(parse(args)) };
}

function ordered<T>(items: Map<number, T>): T[] {
  return [...items.entries()].sort(([a], [b]) => a - b).map(([, value]) => value);
}

function chatReply(request: OpenAIRequest) {
  let output = "";
  let finishReason: string | undefined;
  let usage: OpenAIReply["usage"];
  const tools = new Map<number, ToolParts>();

  function consume(value: unknown, streaming: boolean) {
    const payload = record(value);
    if (payload.error != null) throw upstreamError(payload.error);
    if (payload.usage != null) usage = record(payload.usage);
    for (const [position, choice] of list(payload.choices).entries()) {
      const row = record(choice);
      if ((row.index ?? position) !== 0) continue;
      if (row.finish_reason != null) finishReason = text(row.finish_reason);
      const message = row[streaming ? "delta" : "message"];
      if (message == null) continue;
      const delta = record(message);
      const content = text(delta.content ?? delta.refusal ?? "");
      output += content;
      if (delta.tool_calls != null) {
        for (const [position, value] of list(delta.tool_calls).entries()) {
          const call = record(value);
          const slot = streaming ? index(call.index) : position;
          const fn = call.function == null ? {} : record(call.function);
          if (call.type != null && call.type !== "function") throw new OpenAIError("invalid_response");
          const fragments = tools.get(slot) ?? { id: "", name: "", args: "" };
          fragments.id += text(call.id ?? "");
          fragments.name += text(fn.name ?? "");
          fragments.args += text(fn.arguments ?? "");
          tools.set(slot, fragments);
        }
      }
      if (content) observe(request.onDelta, { text: content });
    }
  }

  function finish() {
    if (finishReason && finishReason !== "stop" && finishReason !== "tool_calls") {
      throw new OpenAIError("incomplete_response");
    }
    if ((finishReason === "tool_calls") !== (tools.size > 0) || (!output && !tools.size && !finishReason)) {
      throw new OpenAIError("invalid_response");
    }
    const ids = new Set<string>();
    const calls = ordered(tools).map(call => callResult(call, ids));
    return { text: output, ...(calls.length && { calls }), ...(finishReason && { finishReason }), ...(usage && { usage }) };
  }

  return { consume, finish, hasFinish: () => finishReason !== undefined };
}

function responseMessage(value: unknown) {
  const part = record(value);
  if (part.type === "output_text") return text(part.text);
  if (part.type === "refusal") return text(part.refusal);
  return "";
}

type ResponseSlot = {
  itemId?: string;
  text: Map<number, string>;
  call?: ToolParts;
  argumentsDone?: boolean;
};

function responsesReply(request: OpenAIRequest) {
  const slots = new Map<number, ResponseSlot>();

  function slotFor(event: Record<string, unknown>, item?: Record<string, unknown>) {
    const position = index(event.output_index);
    const slot: ResponseSlot = slots.get(position) ?? { text: new Map() };
    const itemId = item?.id ?? event.item_id;
    if (itemId !== undefined) {
      if (slot.itemId !== undefined && slot.itemId !== itemId) throw new OpenAIError("invalid_response");
      slot.itemId = text(itemId);
    }
    slots.set(position, slot);
    return slot;
  }

  function outputItem(slot: ResponseSlot, item: Record<string, unknown>, done: boolean) {
    if (item.type === "message" && done) {
      slot.text = new Map(list(item.content).map((part, position) => [position, responseMessage(part)]));
    }
    if (item.type === "function_call") {
      if (done && item.status != null && item.status !== "completed") throw new OpenAIError("incomplete_response");
      slot.call = {
        id: text(item.call_id), name: text(item.name), args: text(item.arguments ?? slot.call?.args ?? ""),
      };
      if (done) slot.argumentsDone = true;
    }
  }

  function consume(kind: string, event: Record<string, unknown>) {
    if (event.error != null) throw upstreamError(event.error);
    switch (kind) {
      case "error":
        throw upstreamError(event.error ?? event);
      case "response.failed":
        throw upstreamError(record(event.response).error);
      case "response.incomplete":
        throw new OpenAIError("incomplete_response");
      case "response.output_item.added":
      case "response.output_item.done": {
        const item = record(event.item);
        outputItem(slotFor(event, item), item, kind === "response.output_item.done");
        break;
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const { text: parts } = slotFor(event);
        const position = index(event.content_index);
        const fragment = text(event.delta);
        parts.set(position, (parts.get(position) ?? "") + fragment);
        if (fragment) observe(request.onDelta, { text: fragment });
        break;
      }
      case "response.output_text.done":
      case "response.refusal.done": {
        const slot = slotFor(event);
        slot.text.set(index(event.content_index), text(kind === "response.output_text.done" ? event.text : event.refusal));
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        const slot = slotFor(event);
        if (!slot.call) throw new OpenAIError("invalid_response");
        if (kind === "response.function_call_arguments.done") {
          slot.call.args = text(event.arguments);
          slot.argumentsDone = true;
        } else {
          if (slot.argumentsDone) throw new OpenAIError("invalid_response");
          slot.call.args += text(event.delta);
        }
        break;
      }
      case "response.reasoning_summary_text.delta":
        observe(request.onDelta, { reasoning: text(event.delta) });
        break;
    }
  }

  function finish(response: Record<string, unknown>, streaming: boolean): OpenAIReply {
    if (response.status === "failed" || response.error != null) throw upstreamError(response.error);
    if (response.status !== "completed" && !(streaming && response.status === undefined)) {
      throw new OpenAIError("incomplete_response");
    }
    const output = response.output === undefined && streaming ? [] : list(response.output);
    if (output.length) {
      slots.clear();
      for (const [position, value] of output.entries()) {
        const slot: ResponseSlot = { text: new Map() };
        outputItem(slot, record(value), true);
        slots.set(position, slot);
      }
    }
    const ids = new Set<string>();
    const calls: RecordedCall[] = [];
    let result = "";
    for (const slot of ordered(slots)) {
      result += ordered(slot.text).join("");
      if (slot.call) {
        if (!slot.argumentsDone) throw new OpenAIError("incomplete_response");
        calls.push(callResult(slot.call, ids));
      }
    }
    if (!streaming && result) observe(request.onDelta, { text: result });
    const usage = response.usage == null ? undefined : record(response.usage);
    return { text: result, ...(calls.length && { calls }), finishReason: "completed", ...(usage && { usage }) };
  }

  return { consume, finish };
}

export class OpenAIAdapter {
  #apiKey: string;
  private readonly model: string;
  private readonly protocol: "chat" | "responses";
  private readonly transport: ByokTransport;
  private readonly requestChatUsage: boolean;
  private reasoningSummaryUnsupported = false;

  constructor({ apiKey, model, baseUrl = defaultBase, protocol = "chat", fetch }: OpenAIOptions) {
    if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey) ||
        typeof model !== "string" || !model.trim() || (protocol !== "chat" && protocol !== "responses")) {
      throw new OpenAIError("invalid_request");
    }
    try {
      this.transport = new ByokTransport(baseUrl, fetch);
    } catch {
      throw new ByokError("invalid_endpoint");
    }
    this.#apiKey = apiKey;
    this.model = model.trim();
    this.protocol = protocol;
    this.requestChatUsage = baseUrl.replace(/\/+$/, "") === defaultBase;
  }

  async complete(request: OpenAIRequest): Promise<OpenAIReply> {
    const { messages, tools, stream = true, signal } = request;
    checkAbort(signal);
    if (!messages.length) throw new OpenAIError("invalid_request");
    const responses = this.protocol === "responses";
    const buildBody = (includeReasoningSummary: boolean) => {
      const definitions = tools?.map(toolDefinition);
      const common = { model: this.model, stream };
      return responses ? {
        ...common, input: responsesInput(messages), store: false,
        ...(includeReasoningSummary && { reasoning: { summary: "auto" } }),
        ...(definitions?.length && { tools: definitions.map(fn => ({ type: "function", ...fn, strict: false })) }),
      } : {
        ...common, messages: messages.map(chatMessage),
        ...(stream && this.requestChatUsage && { stream_options: { include_usage: true } }),
        ...(definitions?.length && { tools: definitions.map(fn => ({ type: "function", function: fn })) }),
      };
    };
    const requestedReasoningSummary = responses && !this.reasoningSummaryUnsupported;
    let body: unknown;
    try {
      body = buildBody(requestedReasoningSummary);
    } catch {
      throw new OpenAIError("invalid_request");
    }
    const postHeaders = {
      Authorization: `Bearer ${this.#apiKey}`, Accept: stream ? "text/event-stream" : "application/json",
    };
    let response: Response;
    try {
      response = await this.transport.post(responses ? "responses" : "chat/completions", postHeaders, body, signal);
    } catch (error) {
      if (requestedReasoningSummary && error instanceof ByokError && error.code === "invalid_request" &&
          (error.status === 400 || error.status === 422)) {
        try {
          response = await this.transport.post("responses", postHeaders, buildBody(false), signal);
          this.reasoningSummaryUnsupported = true;
        } catch (retryError) {
          if (retryError instanceof ByokError) throw retryError;
          checkAbort(signal);
          throw new OpenAIError("invalid_request");
        }
      } else {
        if (error instanceof ByokError) throw error;
        checkAbort(signal);
        throw new OpenAIError("invalid_request");
      }
    }
    const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType === "text/event-stream") {
      if (responses) {
        const reply = responsesReply(request);
        for await (const frame of byokEvents(response, signal)) {
          checkAbort(signal);
          if (frame.data.trim() === "[DONE]") break;
          const event = record(parse(frame.data));
          const kind = typeof event.type === "string" ? event.type : frame.event;
          if (kind === "response.completed") return reply.finish(record(event.response), true);
          reply.consume(kind, event);
        }
        throw new OpenAIError("incomplete_response");
      }
      const reply = chatReply(request);
      for await (const frame of byokEvents(response, signal)) {
        checkAbort(signal);
        if (frame.data.trim() === "[DONE]") return reply.finish();
        const payload = record(parse(frame.data));
        if (frame.event === "error") throw upstreamError(payload.error ?? payload);
        reply.consume(payload, true);
      }
      if (reply.hasFinish()) return reply.finish();
      throw new OpenAIError("incomplete_response");
    }
    const payload = record(await byokJson(response, signal));
    if (payload.error != null) throw upstreamError(payload.error);
    if (responses) return responsesReply(request).finish(payload, false);
    const reply = chatReply(request);
    reply.consume(payload, false);
    return reply.finish();
  }
}
