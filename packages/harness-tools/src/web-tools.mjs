import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_CHARS = 24_000;
const MAX_REDIRECTS = 6;
const HOSTED_ACCOUNT_ERROR = /\b(?:401|402)\b|unauthorized|unauthenticated|invalid[_ -]?api[_ -]?key|insufficient[_ -]?(?:credits|quota|balance)|quota[_ -]?exceeded|payment[_ -]?required/i;
const BINARY_MIME = /^(?:(?:image|audio|video|font)\/|application\/(?:vnd\.openxmlformats-officedocument\.|(?:pdf|octet-stream|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|msword|vnd\.ms-excel|vnd\.ms-powerpoint)$))/;
const TEXT_MIME = /^(?:text\/|application\/(?:json|xml)$)|\+(?:json|xml)$/;
const PDF_MAGIC = Buffer.from("%PDF-");

class UnsafePublicUrlError extends Error {}
const errorMessage = error => error instanceof Error ? error.message : String(error?.message ?? error);
const discardBody = response => response.body?.cancel().catch(() => {});

export const webToolDefinitions = [
  {
    name: "web_search",
    description: "Search the public web for up-to-date facts, statistics, or documentation.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        maxResults: { type: "integer", minimum: 1, maximum: 10, description: "Maximum number of results to return (default 5)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "web_fetch",
    description: "Fetch and extract readable text, JSON, or plain text from a public http/https URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http or https URL to fetch." },
        maxChars: { type: "integer", minimum: 256, maximum: 64_000, description: "Maximum characters of extracted text." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(address) {
  const clean = address.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const kind = isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind === 6) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("::ffff:")) return isPrivateIpv4(clean.slice(7));
    if (clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe8") || clean.startsWith("fe9") ||
        clean.startsWith("fea") || clean.startsWith("feb") || clean.startsWith("ff")) return true;
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl, lookup = dnsLookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafePublicUrlError("Invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UnsafePublicUrlError("Only http and https URLs are permitted.");
  }
  if (parsed.username || parsed.password) {
    throw new UnsafePublicUrlError("URLs with embedded credentials are not permitted.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new UnsafePublicUrlError("Local or internal hostnames are not permitted.");
  }
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (isPrivateIp(bare)) throw new UnsafePublicUrlError("Private or reserved IP addresses are not permitted.");
    return parsed;
  }
  const records = await lookup(bare, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Unable to resolve host: ${bare}`);
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new UnsafePublicUrlError("Resolved address points to a private or reserved network.");
    }
  }
  return parsed;
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function extractHtmlText(html) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : "";
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|br)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

async function readBoundedBody(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, maxBytes - total);
      chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      total += chunk.byteLength;
    }
    if (total >= maxBytes) await reader.cancel().catch(() => {});
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

function unwrapSearchHref(rawHref) {
  const decoded = decodeHtmlEntities(rawHref).trim();
  try {
    const full = decoded.startsWith("//") ? `https:${decoded}` : decoded;
    const u = new URL(full, "https://html.duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    return uddg || u.toString();
  } catch {
    return decoded;
  }
}

function isSearchChallengeHtml(html) {
  return /(?:anomaly-modal|challenge-form|captcha|bots use duckduckgo)/i.test(html);
}

function parseSearchResults(html, maxResults) {
  const results = [];
  const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  const snippets = [];
  let sm;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(decodeHtmlEntities((sm[1] ?? sm[2] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()));
  }
  let am;
  while ((am = anchorRe.exec(html)) !== null && results.length < maxResults) {
    const url = unwrapSearchHref(am[1]);
    const title = decodeHtmlEntities(am[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    if (!title || !/^https?:\/\//i.test(url)) continue;
    results.push({ title, url, snippet: snippets[results.length] ?? "" });
  }
  return results;
}

export function createWebTools({
  fetchImpl = globalThis.fetch,
  hostedSearch,
  lookup = dnsLookup,
  searchEndpoint = "https://html.duckduckgo.com/html/",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  async function safeFetch(rawUrl, signal) {
    signal?.throwIfAborted();
    let current = (await assertSafePublicUrl(rawUrl, lookup)).toString();
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      signal?.throwIfAborted();
      const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        signal: combined,
        headers: {
          "User-Agent": "OfficeDex/1.0 (+https://officedex.ai)",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5",
          "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await discardBody(res);
        if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
        current = (await assertSafePublicUrl(new URL(location, current).toString(), lookup)).toString();
        continue;
      }
      return { res, finalUrl: current };
    }
    throw new Error("Too many redirects.");
  }

  return new Map([
    ["web_search", {
      parallelSafe: true,
      async execute({ args, callId }, { signal, sessionId, turnId, stepId }) {
        if (!args || typeof args.query !== "string" || !args.query.trim()) {
          return { failed: true, text: "Invalid arguments for web_search: expected non-empty query." };
        }
        const maxResults = Number.isInteger(args.maxResults) ? Math.min(10, Math.max(1, args.maxResults)) : 5;
        const query = args.query.trim();
        const aborted = { failed: true, text: "web_search aborted." };
        let fallback;
        try {
          if (signal?.aborted) return aborted;
          if (hostedSearch) {
            const requestId = callId && sessionId
              ? createHash("sha256").update(JSON.stringify(["web_search", sessionId, turnId, stepId, callId, query, maxResults])).digest("hex")
              : randomUUID();
            const timeout = AbortSignal.timeout(120_000);
            try {
              const result = await hostedSearch({ query, maxResults, requestId,
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
              if (signal?.aborted) return aborted;
              if (result !== undefined) return { text: JSON.stringify({ query, ...result }) };
            } catch (error) {
              if (signal?.aborted) return aborted;
              const status = error?.status;
              const message = errorMessage(error);
              const diagnostic = `${error?.code ?? ""} ${message}`;
              if (status === 401 || status === 402 || HOSTED_ACCOUNT_ERROR.test(diagnostic)) {
                return { text: JSON.stringify({
                  query, results: [], unavailable: true, ...(status ? { status } : {}),
                  reason: status === 402 || /\b402\b|credit|quota|balance|payment/i.test(diagnostic) ? "quota_exceeded" : "unauthorized",
                  error: message,
                  note: "Hosted web search is unavailable due to account authentication or credit/quota limits. Inform the user or use another available source.",
                }) };
              }
              fallback = "duckduckgo";
            }
          }
          const targetUrl = `${searchEndpoint}?q=${encodeURIComponent(query)}`;
          const { res } = await safeFetch(targetUrl, signal);
          const html = res.status === 200 ? (await readBoundedBody(res, maxBytes)).toString("utf8") : "";
          if (res.status !== 200) await discardBody(res);
          if (signal?.aborted) return aborted;
          const results = parseSearchResults(html, maxResults);
          if (!res.ok || res.status !== 200 || (results.length === 0 && isSearchChallengeHtml(html))) {
            return {
              text: JSON.stringify({
                query,
                results: [],
                unavailable: true,
                status: res.status,
                note: `Search provider rate-limited or challenged this automated request (HTTP ${res.status}). Do not keep retrying web_search; use web_fetch directly on an authoritative URL or JSON API endpoint, or ask the user for the source.`,
              }),
            };
          }
          return { text: JSON.stringify({ query, results, ...(fallback && { fallback }) }) };
        } catch (error) {
          if (signal?.aborted) return aborted;
          const message = errorMessage(error);
          if (error instanceof UnsafePublicUrlError) return { failed: true, text: `web_search failed: ${message}` };
          return { text: JSON.stringify({
            query, results: [], unavailable: true, error: message,
            note: "Public web search could not be reached. Use another source or ask the user to supply the text.",
          }) };
        }
      },
    }],
    ["web_fetch", {
      parallelSafe: true,
      async execute({ args }, { signal }) {
        if (!args || typeof args.url !== "string" || !args.url.trim()) {
          return { failed: true, text: "Invalid arguments for web_fetch: expected non-empty url." };
        }
        const maxChars = Number.isInteger(args.maxChars) ? Math.min(64_000, Math.max(256, args.maxChars)) : DEFAULT_MAX_CHARS;
        const rawUrl = args.url.trim();
        try {
          signal?.throwIfAborted();
          await assertSafePublicUrl(rawUrl, lookup);
          const { res, finalUrl } = await safeFetch(rawUrl, signal);
          if (!res.ok) {
            await discardBody(res);
            return {
              text: JSON.stringify({
                url: rawUrl,
                finalUrl,
                status: res.status,
                unavailable: true,
                note: `Fetch failed with HTTP ${res.status} for ${finalUrl}. Do not retry this URL; use another accessible source or rely on verified web_search results.`,
              }),
            };
          }
          const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
          const mime = contentType.split(";", 1)[0].trim();
          const unsupported = BINARY_MIME.test(mime);
          const buffer = unsupported ? undefined : await readBoundedBody(res, maxBytes);
          const isPdfMagic = buffer?.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
          if (unsupported || (!TEXT_MIME.test(mime) && (isPdfMagic || buffer?.subarray(0, 512).includes(0)))) {
            if (unsupported) await discardBody(res);
            return { text: JSON.stringify({
              url: rawUrl, finalUrl, status: res.status, contentType, unavailable: true,
              reason: /pdf/i.test(mime) || isPdfMagic ? "binary_pdf" : "binary_content",
              note: `Binary or PDF response (${contentType || "unknown"}) at ${finalUrl} cannot be extracted as webpage text by web_fetch. Use another HTML/JSON source or ask the user to attach the file.`,
            }) };
          }
          const raw = buffer.toString("utf8");
          let title = "";
          let text = raw;
          if (/html/i.test(contentType) || /<html[\s>]/i.test(raw.slice(0, 512))) {
            const extracted = extractHtmlText(raw);
            title = extracted.title;
            text = extracted.text;
          }
          const truncated = text.length > maxChars;
          if (truncated) text = text.slice(0, maxChars);
          return { text: JSON.stringify({ url: rawUrl, finalUrl, status: res.status, contentType, title, text, truncated }) };
        } catch (error) {
          const message = errorMessage(error);
          if (signal?.aborted) return { failed: true, text: "web_fetch aborted." };
          if (error instanceof UnsafePublicUrlError) {
            return { failed: true, text: `web_fetch failed: ${message}` };
          }
          return {
            text: JSON.stringify({
              url: rawUrl,
              unavailable: true,
              error: message,
              note: `web_fetch failed (${message}). Do not retry this URL; use another accessible source or rely on verified web_search results.`,
            }),
          };
        }
      },
    }],
  ]);
}
