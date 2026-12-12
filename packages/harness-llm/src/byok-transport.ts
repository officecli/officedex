export class ByokError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) {
    super(`Model request failed (${code})`);
    this.name = "ByokError";
    this.code = code;
    this.status = status;
  }
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new ByokError("aborted");
}

export class ByokTransport {
  private readonly base: URL;
  private readonly fetcher: typeof fetch;
  constructor(baseUrl: string, fetcher: typeof fetch = globalThis.fetch) {
    const url = new URL(baseUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === "https:" || (local && url.protocol === "http:"))) throw new ByokError("invalid_endpoint");
    this.base = url;
    this.base.pathname = url.pathname.replace(/\/?$/, "/");
    this.fetcher = fetcher;
  }
  async post(path: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<Response> {
    if (!/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(path)) throw new ByokError("invalid_endpoint");
    checkAbort(signal);
    let response: Response;
    const json = JSON.stringify(body);
    try {
      const send = this.fetcher;
      response = await send(new URL(path, this.base).href, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: json, redirect: "error", credentials: "omit", signal,
      });
    } catch {
      checkAbort(signal);
      throw new ByokError("network_error");
    }
    if (response.ok) return response;
    void response.body?.cancel().catch(() => {});
    const status = response.status;
    const code = status === 401 || status === 403 ? "unauthorized" : status === 402 ? "insufficient_credits" :
      status === 429 ? "rate_limited" : status >= 500 ? "upstream_error" : "invalid_request";
    throw new ByokError(code, status);
  }
}

async function* chunks(response: Response, signal?: AbortSignal) {
  checkAbort(signal);
  if (!response.body) throw new ByokError("invalid_response");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      checkAbort(signal);
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > 16 * 1024 * 1024) throw new ByokError("response_too_large");
      yield decoder.decode(next.value, { stream: true });
    }
    yield decoder.decode();
  } catch (error) {
    checkAbort(signal);
    if (error instanceof ByokError) throw error;
    throw new ByokError("invalid_response");
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function byokJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  let text = "";
  for await (const chunk of chunks(response, signal)) text += chunk;
  try { return JSON.parse(text); } catch { throw new ByokError("invalid_response"); }
}

export async function* byokEvents(response: Response, signal?: AbortSignal) {
  let event = "", line = "", skipLF = false;
  let data: string[] = [];
  for await (const chunk of chunks(response, signal)) {
    let start: number = skipLF && chunk.startsWith("\n") ? 1 : 0;
    if (chunk.length) skipLF = false;
    for (const match of chunk.matchAll(/\r\n?|\n/g)) {
      if (match.index < start) continue;
      line += chunk.slice(start, match.index);
      start = match.index + match[0].length;
      skipLF = match[0] === "\r" && start === chunk.length;
      if (!line) {
        if (data.length) yield { event: event || "message", data: data.join("\n") };
        event = "";
        data = [];
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        if (field === "data") data.push(value);
      }
      line = "";
    }
    line += chunk.slice(start);
  }
}
