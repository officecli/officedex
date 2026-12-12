import type { RecordedCall } from "../../contracts/src/session-events";
import { ByokError, ByokTransport, byokEvents, byokJson } from "./byok-transport.ts";
import type { HostedDelta, HostedMessage, HostedReply, HostedRequest } from "./hosted.ts";

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

type JsonObject = Record<string, unknown>;
type WireBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: JsonObject }
  | { type: "tool_result"; tool_use_id: string; content: string };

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

function requiredString(value: unknown): string {
  if (typeof value !== "string") throw new ByokError("invalid_response");
  return value;
}

function wireMessages(history: readonly HostedMessage[]) {
  const system: { type: "text"; text: string }[] = [];
  const messages: { role: "user" | "assistant"; content: WireBlock[] }[] = [];
  const pending = new Set<string>();

  function append(role: "user" | "assistant", content: WireBlock[]) {
    if (!content.length) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  }

  for (const message of history) {
    if (message.role === "system") {
      if (message.content) system.push({ type: "text", text: message.content });
      continue;
    }
    if (message.role === "tool") {
      if (!pending.delete(message.callId)) throw new ByokError("invalid_request");
      append("user", [{ type: "tool_result", tool_use_id: message.callId, content: message.content }]);
      continue;
    }
    if (pending.size) throw new ByokError("invalid_request");
    const content: WireBlock[] = [];
    if (message.content) content.push({ type: "text", text: message.content });
    if (message.role === "assistant") {
      for (const { callId, name, args } of message.calls ?? []) {
        if (!callId || !name || pending.has(callId)) throw new ByokError("invalid_request");
        pending.add(callId);
        content.push({ type: "tool_use", id: callId, name, input: args });
      }
    }
    append(message.role, content);
  }
  if (pending.size || !messages.length) throw new ByokError("invalid_request");
  return { messages, ...(system.length && { system }) };
}

function notify(observer: HostedRequest["onDelta"], value: HostedDelta) {
  try { void Promise.resolve(observer?.(value)).catch(() => {}); }
  catch { /* Observers do not control the model request. */ }
}

function streamError(value: unknown): ByokError {
  const type = object(value).type;
  const code = type === "overloaded_error" ? "upstream_error" : type === "rate_limit_error" ? "rate_limited" :
    type === "authentication_error" || type === "permission_error" ? "unauthorized" : "upstream_error";
  return new ByokError(code);
}

interface Block {
  value: JsonObject;
  fragments: string[];
  stopped: boolean;
}

function finish(blocks: readonly JsonObject[], stopReason: unknown, usage?: JsonObject): Omit<HostedReply, "settlement"> {
  if (stopReason !== "end_turn" && stopReason !== "stop_sequence" && stopReason !== "tool_use") {
    throw new ByokError("incomplete_response");
  }
  const ids = new Set<string>();
  const calls: RecordedCall[] = [];
  let text = "";
  for (const block of blocks) {
    if (block.type === "text") text += requiredString(block.text);
    if (block.type === "tool_use") {
      const id = requiredString(block.id);
      const name = requiredString(block.name);
      if (!id.trim() || !name.trim() || ids.has(id)) throw new ByokError("invalid_response");
      ids.add(id);
      calls.push({ callId: id, name, args: object(block.input) });
    }
  }
  if ((stopReason === "tool_use") !== (calls.length > 0)) throw new ByokError("invalid_response");
  return { text, ...(calls.length && { calls }), finishReason: stopReason, ...(usage && { usage }) };
}

async function streamReply(response: Response, { onDelta, signal }: HostedRequest) {
  const blocks = new Map<number, Block>();
  let started = false;
  let stopReason: unknown;
  let usage: JsonObject | undefined;

  for await (const event of byokEvents(response, signal)) {
    const payload = parse(event.data);
    const type = event.event === "message" ? payload.type : event.event;
    if (type === "error" || payload.type === "error") throw streamError(payload.error);
    if (type === "ping") continue;
    if (type === "message_start") {
      if (started) throw new ByokError("invalid_response");
      started = true;
      const message = object(payload.message);
      if (message.usage != null) usage = object(message.usage);
      continue;
    }
    if (!started) throw new ByokError("invalid_response");
    if (type === "message_stop") {
      const ordered = [...blocks.entries()].sort(([a], [b]) => a - b);
      if (ordered.some(([index, block], position) => index !== position || !block.stopped)) {
        throw new ByokError("incomplete_response");
      }
      return finish(ordered.map(([, block]) => block.value), stopReason, usage);
    }
    if (type === "message_delta") {
      const delta = object(payload.delta);
      if (delta.stop_reason != null) stopReason = delta.stop_reason;
      if (payload.usage != null) usage = { ...usage, ...object(payload.usage) };
      continue;
    }
    if (type !== "content_block_start" && type !== "content_block_delta" && type !== "content_block_stop") continue;

    const index = payload.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw new ByokError("invalid_response");
    const block = blocks.get(index);
    if (type === "content_block_start") {
      if (block) throw new ByokError("invalid_response");
      const value = object(payload.content_block);
      blocks.set(index, { value, fragments: [], stopped: false });
      if (value.type === "text" && value.text) notify(onDelta, { text: requiredString(value.text) });
      if (value.type === "thinking" && value.thinking) notify(onDelta, { reasoning: requiredString(value.thinking) });
      continue;
    }
    if (!block || block.stopped) throw new ByokError("invalid_response");
    if (type === "content_block_stop") {
      if (block.value.type === "tool_use" && block.fragments.length) block.value.input = parse(block.fragments.join(""));
      block.stopped = true;
      continue;
    }

    const delta = object(payload.delta);
    if (delta.type === "text_delta" && block.value.type === "text") {
      const text = requiredString(delta.text);
      block.value.text = requiredString(block.value.text) + text;
      if (text) notify(onDelta, { text });
    } else if (delta.type === "thinking_delta" && block.value.type === "thinking") {
      const reasoning = requiredString(delta.thinking);
      if (reasoning) notify(onDelta, { reasoning });
    } else if (delta.type === "input_json_delta" && block.value.type === "tool_use") {
      block.fragments.push(requiredString(delta.partial_json));
    } else if (["text_delta", "thinking_delta", "input_json_delta"].includes(String(delta.type))) {
      throw new ByokError("invalid_response");
    }
  }
  throw new ByokError("incomplete_response");
}

export class AnthropicAdapter {
  #apiKey: string;
  private readonly transport: ByokTransport;
  private readonly model: string;

  constructor({ apiKey, model, baseUrl = "https://api.anthropic.com", fetch }: AnthropicOptions) {
    if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey) ||
        typeof model !== "string" || !model.trim()) throw new ByokError("invalid_request");
    try {
      const apiBase = new URL(baseUrl);
      if (apiBase.pathname === "/") apiBase.pathname = "/v1";
      this.transport = new ByokTransport(apiBase.href, fetch);
    } catch {
      throw new ByokError("invalid_endpoint");
    }
    this.#apiKey = apiKey;
    this.model = model.trim();
  }

  async complete(request: HostedRequest): Promise<Omit<HostedReply, "settlement">> {
    const { messages, tools, stream = true, signal, onDelta } = request;
    const response = await this.transport.post("messages", {
      "x-api-key": this.#apiKey,
      "anthropic-version": "2023-06-01",
      Accept: stream ? "text/event-stream" : "application/json",
    }, {
      ...wireMessages(messages), model: this.model, max_tokens: 4096, stream,
      ...(tools?.length && { tools: tools.map(({ name, description, parameters }) =>
        ({ name, description, input_schema: parameters })) }),
    }, signal);
    if (response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream") {
      return streamReply(response, request);
    }
    const result = object(await byokJson(response, signal));
    if (result.type === "error") throw streamError(result.error);
    if (!Array.isArray(result.content)) throw new ByokError("invalid_response");
    const blocks = result.content.map(object);
    const reply = finish(blocks, result.stop_reason, result.usage == null ? undefined : object(result.usage));
    for (const block of blocks) {
      if (block.type === "thinking" && block.thinking) notify(onDelta, { reasoning: requiredString(block.thinking) });
      if (block.type === "text" && block.text) notify(onDelta, { text: requiredString(block.text) });
    }
    return reply;
  }
}
