import type { RecordedCall } from "../../contracts/src/session-events";

const platformOrigins = new Set(["https://platform.officecli.io", "https://officecli.shimodev.com"]);
const billingComment = ": officedex-billing ";
const jsonLimit = 8 * 1024 * 1024;
const eventLimit = jsonLimit;
const streamLimit = 32 * 1024 * 1024;
const errorLimit = 64 * 1024;
const footerWaitMs = 500;
const maxRetryAfterMs = 2_147_483_647;

export type HostedCredentials =
  | { mode: "anonymous"; fingerprintHash: string }
  | { mode: "logged_in" | "api_key"; fingerprintHash: string; token: string };

export type HostedMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; calls?: readonly RecordedCall[] }
  | { role: "tool"; content: string; callId: string };

export interface HostedTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export type HostedSettlement =
  | { kind: "reported"; creditsCharged: number; creditBalance: number }
  | { kind: "unavailable" };

export interface HostedDelta {
  text?: string;
  reasoning?: string;
}

export interface HostedRequest {
  /** Reuse the same ID when retrying the same billed model step. */
  requestId: string;
  messages: readonly HostedMessage[];
  tools?: readonly HostedTool[];
  reasoningEffort?: "low" | "medium" | "high";
  stream?: boolean;
  signal?: AbortSignal;
  onDelta?: (delta: HostedDelta) => void;
  /** Called once for an accepted response, even if the completion subsequently fails. */
  onSettlement?: (settlement: HostedSettlement) => void;
}

export interface HostedReply {
  text: string;
  calls?: RecordedCall[];
  finishReason?: string;
  usage?: Record<string, unknown>;
  settlement: HostedSettlement;
}

export type HostedProtocol = "auto" | "responses" | "chat";

export interface HostedOptions {
  fetch: typeof globalThis.fetch;
  credentials: (signal?: AbortSignal) => HostedCredentials | Promise<HostedCredentials>;
  baseUrl?: string;
  protocol?: HostedProtocol;
}

const errors = {
  invalid_request: "Invalid Hosted request.",
  invalid_model: "Invalid Hosted model.",
  request_too_large: "The Hosted request is too large.",
  unauthorized: "Hosted credentials were rejected.",
  insufficient_credits: "Hosted credits are exhausted.",
  rate_limited: "The Hosted AI service is busy. Try again shortly.",
  upstream_unavailable: "The Hosted AI service could not be reached.",
  upstream_timeout: "The Hosted AI service timed out.",
  upstream_error: "The Hosted AI service failed.",
  upstream_rejected: "The Hosted AI service rejected the request.",
  upstream_credential_rejected: "The AI service rejected the platform credential.",
  internal_error: "The Hosted platform encountered an error.",
  credential_unavailable: "Hosted credentials are unavailable.",
  network_error: "The Hosted request could not be sent.",
  invalid_response: "The Hosted service returned an invalid response.",
  incomplete_response: "The Hosted completion did not finish.",
  aborted: "The Hosted request was cancelled.",
} as const;

export class HostedError extends Error {
  readonly name = "HostedError";
  readonly code: keyof typeof errors;
  readonly status?: number;
  readonly retryAfter?: string;

  constructor(code: keyof typeof errors, status?: number, retryAfter?: string) {
    super(errors[code]);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const statusCodes = new Map<number, readonly HostedError["code"][]>([
  [400, ["invalid_request", "invalid_model", "upstream_rejected"]],
  [401, ["unauthorized"]],
  [402, ["insufficient_credits"]],
  [403, ["unauthorized"]],
  [413, ["request_too_large"]],
  [429, ["rate_limited"]],
  [500, ["internal_error"]],
  [502, ["upstream_error", "upstream_unavailable", "upstream_credential_rejected"]],
  [504, ["upstream_timeout"]],
]);
const remoteCodes = [...statusCodes.values()].flat();

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function checkAbort(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new HostedError("aborted");
}

function headerValue(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value);
}

function errorFrom(value: unknown, status?: number, retryAfter?: string): HostedError {
  const error = record(record(value)?.error);
  const allowed = status === undefined ? remoteCodes : statusCodes.get(status);
  const code = allowed?.find(candidate => candidate === error?.code) ??
    allowed?.find(candidate => candidate === error?.type);
  return new HostedError(code ?? (status === undefined ? undefined : allowed?.[0]) ?? "upstream_error", status, retryAfter);
}

function retryAfterHeader(headers: Headers) {
  const value = headers.get("Retry-After");
  if (!value || value.length > 64) return;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (seconds > 0 && seconds * 1000 <= maxRetryAfterMs) return String(seconds);
    return;
  }
  const date = new Date(value);
  const remaining = date.getTime() - Date.now();
  if (remaining > 0 && remaining <= maxRetryAfterMs && date.toUTCString() === value) return value;
}

function observe<T>(observer: ((value: T) => void) | undefined, value: T) {
  // Observer failures must not turn a billed step into a retry.
  try { void Promise.resolve(observer?.(value)).catch(() => {}); } catch {}
}

function wireMessage(message: HostedMessage) {
  const { role, content } = message;
  if (message.role === "tool") return { role, content, tool_call_id: message.callId };
  if (message.role === "assistant" && message.calls?.length) {
    return {
      role, content: content || null,
      tool_calls: message.calls.map(({ callId, name, args }) => ({
        id: callId, type: "function", function: { name, arguments: JSON.stringify(args) },
      })),
    };
  }
  return { role, content };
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
    if (message.role === "assistant" && message.calls?.length) {
      for (const call of message.calls) {
        input.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: JSON.stringify(call.args) });
      }
    }
  }
  return input;
}

const responsesUnsupportedByFetch = new WeakMap<typeof globalThis.fetch, Set<string>>();

function isResponsesUnsupported(send: typeof globalThis.fetch, url: string) {
  return responsesUnsupportedByFetch.get(send)?.has(url) ?? false;
}

function markResponsesUnsupported(send: typeof globalThis.fetch, url: string) {
  let set = responsesUnsupportedByFetch.get(send);
  if (!set) {
    set = new Set();
    responsesUnsupportedByFetch.set(send, set);
  }
  set.add(url);
}

type ResponseSlot = {
  itemId?: string;
  text: Map<number, string>;
  call?: ToolParts;
  argumentsDone?: boolean;
};

function responsePartText(value: unknown) {
  const part = record(value);
  if (part?.type === "output_text" && typeof part.text === "string") return part.text;
  if (part?.type === "refusal" && typeof part.refusal === "string") return part.refusal;
  return "";
}

function responseReasoningText(item: Record<string, unknown>) {
  if (!Array.isArray(item.summary)) return "";
  let out = "";
  for (const entry of item.summary) {
    const part = record(entry);
    if (typeof part?.text === "string") out += part.text;
  }
  return out;
}

function createResponsesAccumulator(onDelta?: (delta: HostedDelta) => void) {
  const slots = new Map<number, ResponseSlot>();
  let sawReasoningDelta = false;

  function requireIndex(value: unknown) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new HostedError("invalid_response");
    }
    return value;
  }

  function slotFor(event: Record<string, unknown>, item?: Record<string, unknown>) {
    const position = requireIndex(event.output_index);
    const slot: ResponseSlot = slots.get(position) ?? { text: new Map() };
    const itemId = item?.id ?? event.item_id;
    if (itemId !== undefined) {
      if (typeof itemId !== "string" || (slot.itemId !== undefined && slot.itemId !== itemId)) {
        throw new HostedError("invalid_response");
      }
      slot.itemId = itemId;
    }
    slots.set(position, slot);
    return slot;
  }

  function applyOutputItem(slot: ResponseSlot, item: Record<string, unknown>, done: boolean) {
    if (item.type === "message" && done && Array.isArray(item.content)) {
      slot.text = new Map(item.content.map((part, position) => [position, responsePartText(part)]));
    }
    if (item.type === "reasoning" && done && !sawReasoningDelta) {
      const reasoning = responseReasoningText(item);
      if (reasoning) observe(onDelta, { reasoning });
    }
    if (item.type === "function_call") {
      if (done && item.status != null && item.status !== "completed") {
        throw new HostedError("incomplete_response");
      }
      if (typeof item.call_id !== "string" || typeof item.name !== "string") {
        throw new HostedError("invalid_response");
      }
      const args = item.arguments ?? slot.call?.args ?? "";
      if (typeof args !== "string") throw new HostedError("invalid_response");
      slot.call = { id: item.call_id, name: item.name, args };
      if (done) slot.argumentsDone = true;
    }
  }

  function consume(kind: string, event: Record<string, unknown>) {
    if (event.error != null) throw errorFrom({ error: event.error });
    switch (kind) {
      case "error":
        throw errorFrom(event.error != null ? { error: event.error } : { error: event });
      case "response.failed":
        throw errorFrom({ error: record(event.response)?.error });
      case "response.incomplete":
        throw new HostedError("incomplete_response");
      case "response.output_item.added":
      case "response.output_item.done": {
        const item = record(event.item);
        if (!item) throw new HostedError("invalid_response");
        applyOutputItem(slotFor(event, item), item, kind === "response.output_item.done");
        break;
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        if (typeof event.delta !== "string") throw new HostedError("invalid_response");
        const { text: parts } = slotFor(event);
        const position = requireIndex(event.content_index);
        parts.set(position, (parts.get(position) ?? "") + event.delta);
        if (event.delta) observe(onDelta, { text: event.delta });
        break;
      }
      case "response.output_text.done":
      case "response.refusal.done": {
        const value = kind === "response.output_text.done" ? event.text : event.refusal;
        if (typeof value !== "string") throw new HostedError("invalid_response");
        slotFor(event).text.set(requireIndex(event.content_index), value);
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        const slot = slotFor(event);
        if (!slot.call) throw new HostedError("invalid_response");
        if (kind === "response.function_call_arguments.done") {
          if (typeof event.arguments !== "string") throw new HostedError("invalid_response");
          slot.call.args = event.arguments;
          slot.argumentsDone = true;
        } else {
          if (typeof event.delta !== "string" || slot.argumentsDone) throw new HostedError("invalid_response");
          slot.call.args += event.delta;
        }
        break;
      }
      case "response.reasoning_summary_text.delta": {
        if (typeof event.delta !== "string") throw new HostedError("invalid_response");
        if (event.delta) {
          sawReasoningDelta = true;
          observe(onDelta, { reasoning: event.delta });
        }
        break;
      }
    }
  }

  function finish(response: Record<string, unknown>, streaming: boolean, billing: HostedSettlement): HostedReply {
    if (response.status === "failed" || response.error != null) throw errorFrom({ error: response.error });
    if (response.status !== "completed" && !(streaming && response.status === undefined)) {
      throw new HostedError("incomplete_response");
    }
    if (Array.isArray(response.output) && response.output.length) {
      slots.clear();
      for (const [position, value] of response.output.entries()) {
        const item = record(value);
        if (!item) throw new HostedError("invalid_response");
        const slot: ResponseSlot = { text: new Map() };
        slots.set(position, slot);
        applyOutputItem(slot, item, true);
      }
    }
    const ids = new Set<string>();
    const calls: RecordedCall[] = [];
    let text = "";
    for (const [, slot] of [...slots.entries()].sort(([a], [b]) => a - b)) {
      text += [...slot.text.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join("");
      if (slot.call) {
        if (!slot.argumentsDone) throw new HostedError("incomplete_response");
        const parsed = record(parse(slot.call.args));
        if (!slot.call.id.trim() || ids.has(slot.call.id) || !slot.call.name.trim() || !parsed) {
          throw new HostedError("invalid_response");
        }
        ids.add(slot.call.id);
        calls.push({ callId: slot.call.id, name: slot.call.name, args: parsed });
      }
    }
    if (!streaming && text) observe(onDelta, { text });
    const usage = record(response.usage);
    return {
      text,
      ...(calls.length && { calls }),
      finishReason: calls.length ? "tool_calls" : "stop",
      ...(usage && { usage }),
      settlement: billing,
    };
  }

  return { consume, finish };
}

function settlement(charged: unknown, balance: unknown): HostedSettlement {
  if (typeof charged === "number" && Number.isSafeInteger(charged) && charged >= 0 &&
      typeof balance === "number" && Number.isSafeInteger(balance)) {
    return { kind: "reported", creditsCharged: charged, creditBalance: balance };
  }
  return { kind: "unavailable" };
}

function integerHeader(headers: Headers, name: string) {
  const value = headers.get(name);
  return value !== null && /^-?\d+$/.test(value) ? Number(value) : undefined;
}

type ToolParts = { id: string; name: string; args: string };

function accumulateCalls(parts: Map<number, ToolParts>, value: unknown, streaming: boolean) {
  if (value == null) return;
  if (!Array.isArray(value)) throw new HostedError("invalid_response");
  for (const [position, item] of value.entries()) {
    const call = record(item);
    const index = streaming ? call?.index : position;
    if (!call || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
        (call.type != null && call.type !== "function")) {
      throw new HostedError("invalid_response");
    }
    const fn = record(call.function);
    if (call.function != null && !fn) throw new HostedError("invalid_response");
    const entry = parts.get(index) ?? { id: "", name: "", args: "" };
    for (const [key, fragment] of [["id", call.id], ["name", fn?.name], ["args", fn?.arguments]] as const) {
      if (fragment == null) continue;
      if (typeof fragment !== "string") throw new HostedError("invalid_response");
      entry[key] += fragment;
    }
    parts.set(index, entry);
  }
}

function assembleCalls(parts: Map<number, ToolParts>) {
  const ids = new Set<string>();
  return [...parts.entries()].sort(([a], [b]) => a - b).map(([index, { id, name, args }], position) => {
    const parsed = record(parse(args));
    if (index !== position || !id.trim() || ids.has(id) || !name.trim() || !parsed) {
      throw new HostedError("invalid_response");
    }
    ids.add(id);
    return { callId: id, name, args: parsed };
  });
}

async function* responseChunks(body: ReadableStream<Uint8Array>, limit: number, signal?: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      checkAbort(signal);
      const { done, value } = await reader.read();
      checkAbort(signal);
      if (done) return;
      if (value.byteLength > limit) {
        if (limit) yield value.subarray(0, limit);
        throw new HostedError("invalid_response");
      }
      limit -= value.byteLength;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readJson(body: ReadableStream<Uint8Array> | null, limit: number, signal?: AbortSignal): Promise<unknown> {
  if (!body) throw new HostedError("invalid_response");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    for await (const bytes of responseChunks(body, limit, signal)) text += decoder.decode(bytes, { stream: true });
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    checkAbort(signal);
    if (error instanceof HostedError) throw error;
    throw new HostedError("invalid_response");
  }
}

async function* sseLines(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let skipLF = false;
  for await (const bytes of responseChunks(body, streamLimit, signal)) {
    let chunk = decoder.decode(bytes, { stream: true });
    if (skipLF && chunk.length) {
      if (chunk.startsWith("\n")) chunk = chunk.slice(1);
      skipLF = false;
    }
    let start = 0;
    for (const match of chunk.matchAll(/\r\n|\r|\n/g)) {
      if (buffer.length + match.index - start > eventLimit) throw new HostedError("invalid_response");
      yield buffer + chunk.slice(start, match.index);
      buffer = "";
      start = match.index + match[0].length;
      skipLF = match[0] === "\r" && start === chunk.length;
    }
    buffer += chunk.slice(start);
    if (buffer.length > eventLimit) throw new HostedError("invalid_response");
  }
  buffer += decoder.decode();
  if (buffer) yield buffer;
}

export class HostedAdapter {
  private readonly url: string;
  private readonly send: typeof globalThis.fetch;
  private readonly credentials: HostedOptions["credentials"];
  private readonly protocol: HostedProtocol;

  constructor({ fetch, credentials, baseUrl = "https://platform.officecli.io", protocol = "auto" }: HostedOptions) {
    const origin = baseUrl.replace(/\/$/, "");
    if (!platformOrigins.has(origin)) throw new HostedError("invalid_request");
    this.url = `${origin}/api/llm/v1`;
    this.send = fetch;
    this.credentials = credentials;
    this.protocol = protocol;
  }

  private async requestHeaders(requestId: string, stream: boolean, signal?: AbortSignal) {
    checkAbort(signal);
    if (!headerValue(requestId)) throw new HostedError("invalid_request");
    let credentials: HostedCredentials;
    try { credentials = await this.credentials(signal); } catch {
      checkAbort(signal);
      throw new HostedError("credential_unavailable");
    }
    checkAbort(signal);
    if (!credentials || !headerValue(credentials.fingerprintHash) ||
        (credentials.mode !== "anonymous" &&
          ((credentials.mode !== "logged_in" && credentials.mode !== "api_key") || !headerValue(credentials.token)))) {
      throw new HostedError("credential_unavailable");
    }
    const headers = new Headers({
      "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json",
      "X-Fingerprint-Hash": credentials.fingerprintHash, "X-Request-Id": requestId,
    });
    if (credentials.mode !== "anonymous") headers.set("Authorization", `Bearer ${credentials.token}`);
    return headers;
  }

  async search(request: { requestId: string; query: string; maxResults: number; signal?: AbortSignal }) {
    const { requestId, query, maxResults, signal } = request;
    const headers = await this.requestHeaders(requestId, false, signal);
    let response: Response;
    try {
      response = await this.send(`${this.url}/search`, {
        method: "POST", headers, credentials: "omit", redirect: "error", signal,
        body: JSON.stringify({ query, max_results: maxResults, request_id: requestId }),
      });
    } catch {
      checkAbort(signal);
      throw new HostedError("network_error");
    }
    if (!response.ok) {
      const value = await readJson(response.body, errorLimit, signal).catch(() => undefined);
      checkAbort(signal);
      throw errorFrom(value, response.status, retryAfterHeader(response.headers));
    }
    const value = record(await readJson(response.body, jsonLimit, signal));
    if (typeof value?.content !== "string" || !Array.isArray(value.sources)) throw new HostedError("invalid_response");
    const results = value.sources.slice(0, maxResults).map((item: unknown) => {
      const source = record(item);
      if (typeof source?.url !== "string" || !/^https?:\/\//i.test(source.url)) throw new HostedError("invalid_response");
      return { url: source.url, title: typeof source.title === "string" ? source.title : source.url,
        snippet: typeof source.snippet === "string" ? source.snippet : "" };
    });
    return { content: value.content, results };
  }

  async complete(request: HostedRequest): Promise<HostedReply> {
    const { requestId, messages, stream = true, signal } = request;
    if (!messages.length) throw new HostedError("invalid_request");
    const headers = await this.requestHeaders(requestId, stream, signal);
    const tryResponses = this.protocol === "responses" ||
      (this.protocol === "auto" && !isResponsesUnsupported(this.send, this.url));
    if (tryResponses) {
      const reply = await this.completeResponses(request, headers, this.protocol === "auto");
      if (reply !== undefined) return reply;
    }
    return this.completeChat(request, headers);
  }

  private async completeResponses(
    request: HostedRequest,
    headers: Headers,
    allowChatFallback: boolean,
  ): Promise<HostedReply | undefined> {
    const { messages, tools, stream = true, signal, onDelta, onSettlement } = request;
    let body: string;
    try {
      body = JSON.stringify({
        model: "hosted/text",
        input: responsesInput(messages),
        store: false,
        stream,
        reasoning: { summary: "auto", effort: request.reasoningEffort },
        ...(tools?.length && { tools: tools.map(tool => ({ type: "function", ...tool, strict: false })) }),
      });
    } catch {
      throw new HostedError("invalid_request");
    }
    let response: Response;
    try {
      const send = this.send;
      response = await send(`${this.url}/responses`, { method: "POST", headers, body, signal, redirect: "error", credentials: "omit" });
    } catch {
      checkAbort(signal);
      throw new HostedError("network_error");
    }
    if (!response.ok) {
      if (allowChatFallback && (response.status === 404 || response.status === 501)) {
        void response.body?.cancel().catch(() => {});
        markResponsesUnsupported(this.send, this.url);
        return undefined;
      }
      const allowed = statusCodes.get(response.status);
      let value: unknown;
      if (allowed?.length === 1) {
        void response.body?.cancel().catch(() => {});
      } else {
        value = await readJson(response.body, errorLimit, signal).catch(() => undefined);
      }
      checkAbort(signal);
      const errCode = record(record(value)?.error)?.code;
      if (allowChatFallback && errCode === "responses_unsupported") {
        markResponsesUnsupported(this.send, this.url);
        return undefined;
      }
      throw errorFrom(value, response.status, retryAfterHeader(response.headers));
    }

    const accumulator = createResponsesAccumulator(onDelta);
    let billing: HostedSettlement = { kind: "unavailable" };
    try {
      const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
      if (mediaType === "text/event-stream" && response.body) {
        const footer = new AbortController();
        const streamSignal = signal ? AbortSignal.any([signal, footer.signal]) : footer.signal;
        let footerTimer: ReturnType<typeof setTimeout> | undefined;
        let eventName = "";
        let data: string[] = [];
        let length = 0;
        let completedResponse: Record<string, unknown> | undefined;
        let done = false;
        function dispatch() {
          const kindHint = eventName;
          const payload = data.join("\n").trim();
          eventName = "";
          data = [];
          length = 0;
          if (!payload) return;
          if (payload === "[DONE]") {
            done = true;
            return;
          }
          const parsed = record(parse(payload));
          if (!parsed) throw new HostedError("invalid_response");
          const kind = typeof parsed.type === "string" ? parsed.type : kindHint;
          if (kind === "response.completed") {
            const resp = record(parsed.response);
            if (!resp) throw new HostedError("invalid_response");
            completedResponse = resp;
            return;
          }
          accumulator.consume(kind, parsed);
        }
        try {
          for await (const line of sseLines(response.body, streamSignal)) {
            if (!completedResponse && !done) checkAbort(signal);
            if (line.startsWith(billingComment)) {
              if (billing.kind === "unavailable") {
                const value = record(parse(line.slice(billingComment.length)));
                billing = settlement(value?.credits_charged, value?.credit_balance);
              }
              if ((completedResponse || done) && billing.kind === "reported") break;
            } else if (done) {
              continue;
            } else if (!line) {
              dispatch();
              if (completedResponse || done) {
                if (billing.kind === "reported") break;
                footerTimer ??= setTimeout(() => footer.abort(), footerWaitMs);
              }
            } else if (line === "event" || line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line === "data" || line.startsWith("data:")) {
              const field = line.slice(5).replace(/^ /, "");
              length += field.length + 1;
              if (length > eventLimit) throw new HostedError("invalid_response");
              data.push(field);
            }
          }
          if (!done && data.length) dispatch();
        } catch (error) {
          if (!completedResponse) {
            checkAbort(signal);
            if (error instanceof HostedError) throw error;
            throw new HostedError("invalid_response");
          }
        } finally {
          clearTimeout(footerTimer);
        }
        if (!completedResponse) throw new HostedError("incomplete_response");
        return accumulator.finish(completedResponse, true, billing);
      } else if (mediaType === "application/json") {
        billing = settlement(integerHeader(response.headers, "X-Officedex-Credits-Charged"),
          integerHeader(response.headers, "X-Officedex-Credit-Balance"));
        const value = record(await readJson(response.body, jsonLimit, signal));
        if (!value) throw new HostedError("invalid_response");
        return accumulator.finish(value, false, billing);
      } else {
        void response.body?.cancel().catch(() => {});
        checkAbort(signal);
        throw new HostedError("invalid_response");
      }
    } finally {
      observe(onSettlement, { ...billing });
    }
  }

  private async completeChat(request: HostedRequest, headers: Headers): Promise<HostedReply> {
    const { messages, tools, stream = true, signal, onDelta, onSettlement } = request;
    let body: string;
    try {
      body = JSON.stringify({
        model: "hosted/text", messages: messages.map(wireMessage), stream,
        ...(stream && { stream_options: { include_usage: true } }),
        ...(tools?.length && { tools: tools.map(tool => ({ type: "function", function: tool })) }),
      });
    } catch {
      throw new HostedError("invalid_request");
    }
    let response: Response;
    try {
      const send = this.send;
      response = await send(`${this.url}/chat/completions`, { method: "POST", headers, body, signal, redirect: "error", credentials: "omit" });
    } catch {
      checkAbort(signal);
      throw new HostedError("network_error");
    }
    if (!response.ok) {
      const allowed = statusCodes.get(response.status);
      let value: unknown;
      if (allowed?.length === 1) {
        void response.body?.cancel().catch(() => {});
      } else {
        value = await readJson(response.body, errorLimit, signal).catch(() => undefined);
      }
      checkAbort(signal);
      throw errorFrom(value, response.status, retryAfterHeader(response.headers));
    }

    const parts = new Map<number, ToolParts>();
    let text = "";
    let finishReason: string | undefined;
    let usage: Record<string, unknown> | undefined;
    let billing: HostedSettlement = { kind: "unavailable" };
    function consume(data: unknown, streaming: boolean) {
      const value = record(data);
      if (!value) throw new HostedError("invalid_response");
      if (value.error != null) throw errorFrom(value);
      usage = record(value.usage) ?? usage;
      if (!Array.isArray(value.choices)) throw new HostedError("invalid_response");
      for (const [position, choice] of value.choices.entries()) {
        const row = record(choice);
        if (!row) throw new HostedError("invalid_response");
        if ((row.index ?? position) !== 0) continue;
        if (typeof row.finish_reason === "string") finishReason = row.finish_reason;
        const delta = record(streaming ? row.delta : row.message);
        if (!delta) continue;
        if (delta.content != null && typeof delta.content !== "string") throw new HostedError("invalid_response");
        const content = typeof delta.content === "string" ? delta.content : undefined;
        text += content ?? "";
        accumulateCalls(parts, delta.tool_calls, streaming);
        if (content) observe(onDelta, { text: content });
      }
    }

    try {
      const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
      if (mediaType === "text/event-stream" && response.body) {
        const footer = new AbortController();
        const streamSignal = signal ? AbortSignal.any([signal, footer.signal]) : footer.signal;
        let footerTimer: ReturnType<typeof setTimeout> | undefined;
        let data: string[] = [];
        let length = 0;
        let done = false;
        function dispatch() {
          const payload = data.join("\n").trim();
          data = [];
          length = 0;
          if (payload === "[DONE]") done = true;
          else if (payload) consume(parse(payload), true);
        }
        try {
          for await (const line of sseLines(response.body, streamSignal)) {
            if (!done) checkAbort(signal);
            if (line.startsWith(billingComment)) {
              if (billing.kind === "unavailable") {
                const value = record(parse(line.slice(billingComment.length)));
                billing = settlement(value?.credits_charged, value?.credit_balance);
              }
              if (done && billing.kind === "reported") break;
            } else if (done) {
              continue;
            } else if (!line) {
              dispatch();
              if (done) {
                if (billing.kind === "reported") break;
                // Some relays append the billing comment after the terminal event.
                footerTimer = setTimeout(() => footer.abort(), footerWaitMs);
              }
            } else if (line === "data" || line.startsWith("data:")) {
              const field = line.slice(5).replace(/^ /, "");
              length += field.length + 1;
              if (length > eventLimit) throw new HostedError("invalid_response");
              data.push(field);
            }
          }
          if (!done && data.length) dispatch();
        } catch (error) {
          if (!done) {
            checkAbort(signal);
            if (error instanceof HostedError) throw error;
            throw new HostedError("invalid_response");
          }
        } finally {
          clearTimeout(footerTimer);
        }
        if (!done) throw new HostedError("incomplete_response");
      } else if (mediaType === "application/json") {
        billing = settlement(integerHeader(response.headers, "X-Officedex-Credits-Charged"),
          integerHeader(response.headers, "X-Officedex-Credit-Balance"));
        const value = await readJson(response.body, jsonLimit, signal);
        consume(value, false);
      } else {
        void response.body?.cancel().catch(() => {});
        checkAbort(signal);
        throw new HostedError("invalid_response");
      }

      if (finishReason && finishReason !== "stop" && finishReason !== "tool_calls") {
        throw new HostedError("incomplete_response");
      }
      if ((finishReason === "tool_calls") !== (parts.size > 0)) throw new HostedError("invalid_response");
      const calls = assembleCalls(parts);
      if (!text && !calls.length && finishReason !== "stop") throw new HostedError("invalid_response");
      return { text, ...(calls.length && { calls }), ...(finishReason && { finishReason }), ...(usage && { usage }), settlement: billing };
    } finally {
      observe(onSettlement, { ...billing });
    }
  }
}
