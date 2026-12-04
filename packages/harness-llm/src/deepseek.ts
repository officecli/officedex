import type { RecordedCall } from "../../contracts/src/session-events";
import { ByokError, ByokTransport, byokEvents, byokJson } from "./byok-transport.ts";
import type { HostedDelta, HostedMessage, HostedReply, HostedRequest } from "./hosted.ts";

export interface DeepSeekOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

export type DeepSeekMessage = Exclude<HostedMessage, { role: "assistant" }> |
  (Extract<HostedMessage, { role: "assistant" }> & { reasoningContent?: string });
export type DeepSeekRequest = Omit<HostedRequest, "messages"> & { messages: readonly DeepSeekMessage[] };
export type DeepSeekReply = Omit<HostedReply, "settlement"> & { reasoningContent?: string };

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ByokError("invalid_response");
  return value as JsonObject;
}

function parse(data: string): JsonObject {
  let value: unknown;
  try { value = JSON.parse(data); }
  catch { throw new ByokError("invalid_response"); }
  return object(value);
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ByokError("invalid_response");
  return value;
}

function fragment(value: unknown): string {
  if (value == null) return "";
  if (typeof value !== "string") throw new ByokError("invalid_response");
  return value;
}

function wireMessages(messages: readonly DeepSeekMessage[]) {
  let lastUser = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === "user") lastUser = index;
  }
  return messages.map((message, index) => {
    const { role, content } = message;
    if (role === "tool") return { role, content, tool_call_id: message.callId };
    if (role !== "assistant" || !message.calls?.length) return { role, content };
    return {
      role, content: content || null,
      tool_calls: message.calls.map(({ callId, name, args }) => ({
        type: "function", id: callId, function: { name, arguments: JSON.stringify(args) },
      })),
      // DeepSeek requires the original reasoning on tool exchanges within the current user turn.
      ...(index > lastUser && typeof message.reasoningContent === "string" && { reasoning_content: message.reasoningContent }),
    };
  });
}

function observe(observer: HostedRequest["onDelta"], delta: HostedDelta) {
  try { void Promise.resolve(observer?.(delta)).catch(() => {}); }
  catch { /* Observers do not control the model request. */ }
}

function errorFrom(value: unknown) {
  const error = object(value);
  switch (error.code ?? error.type) {
    case "authentication_error": return new ByokError("unauthorized");
    case "insufficient_quota": return new ByokError("insufficient_credits");
    case "rate_limit_error": return new ByokError("rate_limited");
    case "invalid_request_error": return new ByokError("invalid_request");
    default: return new ByokError("upstream_error");
  }
}

function chatReply(onDelta: HostedRequest["onDelta"]) {
  let text = "";
  let reasoningContent: string | undefined;
  let finishReason: string | undefined;
  let usage: JsonObject | undefined;
  const tools = new Map<number, { id: string; name: string; args: string }>();

  function consume(payload: JsonObject, streaming: boolean) {
    if (payload.error != null) throw errorFrom(payload.error);
    if (payload.usage != null) usage = object(payload.usage);
    for (const [position, choice] of list(payload.choices).entries()) {
      const row = object(choice);
      if ((row.index ?? position) !== 0) continue;
      if (row.finish_reason != null) finishReason = fragment(row.finish_reason);
      const message = row[streaming ? "delta" : "message"];
      if (message == null) continue;
      const delta = object(message);
      const content = fragment(delta.content);
      text += content;
      const reasoning = delta.reasoning_content == null ? undefined : fragment(delta.reasoning_content);
      if (reasoning !== undefined) reasoningContent = (reasoningContent ?? "") + reasoning;

      if (delta.tool_calls != null) {
        for (const [position, value] of list(delta.tool_calls).entries()) {
          const call = object(value);
          const index = streaming ? call.index : position;
          if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
              (call.type != null && call.type !== "function")) throw new ByokError("invalid_response");
          const fn = call.function == null ? {} : object(call.function);
          const parts = tools.get(index) ?? { id: "", name: "", args: "" };
          parts.id += fragment(call.id);
          parts.name += fragment(fn.name);
          parts.args += fragment(fn.arguments);
          tools.set(index, parts);
        }
      }
      if (content || reasoning) observe(onDelta, { ...(content && { text: content }), ...(reasoning && { reasoning }) });
    }
  }

  function finish(): DeepSeekReply {
    if (finishReason !== "stop" && finishReason !== "tool_calls") throw new ByokError("incomplete_response");
    if ((finishReason === "tool_calls") !== (tools.size > 0)) throw new ByokError("invalid_response");
    const calls: RecordedCall[] = [];
    const ids = new Set<string>();
    for (const [index, { id, name, args }] of [...tools.entries()].sort(([a], [b]) => a - b)) {
      if (index !== calls.length || !id.trim() || ids.has(id) || !name.trim()) throw new ByokError("invalid_response");
      ids.add(id);
      calls.push({ callId: id, name, args: parse(args) });
    }
    return {
      text, finishReason, ...(calls.length && { calls }), ...(usage && { usage }),
      ...(reasoningContent !== undefined && { reasoningContent }),
    };
  }

  return { consume, finish };
}

export class DeepSeekAdapter {
  #apiKey: string;
  private readonly transport: ByokTransport;
  private readonly model: string;

  constructor({ apiKey, model, baseUrl = "https://api.deepseek.com", fetch }: DeepSeekOptions) {
    if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey) ||
        typeof model !== "string" || !model.trim()) throw new ByokError("invalid_request");
    try {
      this.transport = new ByokTransport(baseUrl, fetch);
    } catch {
      throw new ByokError("invalid_endpoint");
    }
    this.#apiKey = apiKey;
    this.model = model.trim();
  }

  async complete(request: DeepSeekRequest): Promise<DeepSeekReply> {
    const { messages, tools, stream = true, signal, onDelta } = request;
    if (!messages.length) throw new ByokError("invalid_request");
    let history;
    try { history = wireMessages(messages); }
    catch { throw new ByokError("invalid_request"); }
    const response = await this.transport.post("chat/completions", {
      Authorization: `Bearer ${this.#apiKey}`, Accept: stream ? "text/event-stream" : "application/json",
    }, {
      model: this.model, messages: history, stream,
      ...(stream && { stream_options: { include_usage: true } }),
      ...(tools?.length && { tools: tools.map(({ name, description, parameters }) =>
        ({ type: "function", function: { name, description, parameters } })) }),
    }, signal);
    const reply = chatReply(onDelta);
    if (response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream") {
      for await (const { event, data } of byokEvents(response, signal)) {
        if (data.trim() === "[DONE]") break;
        const payload = parse(data);
        if (event === "error") throw errorFrom(payload.error ?? payload);
        reply.consume(payload, true);
      }
    } else {
      reply.consume(object(await byokJson(response, signal)), false);
    }
    return reply.finish();
  }
}
