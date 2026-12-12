export interface HostConnection {
  origin: string;
  token: string;
}

export type HostRequest = ReturnType<typeof createHostHttp>;

export class HostGenerationMismatchError extends Error {
  constructor() {
    super("Host connection changed before request dispatch");
    this.name = "HostGenerationMismatchError";
  }
}

const hostKeyListeners = new Set<(key: string) => void>();
const requestMeta = new WeakMap<Promise<unknown>, { hostGen?: number }>();
let currentHostKey: string | undefined;
let currentHostGen = 0;
let nextLookupSeq = 0;
let latestObservedLookupSeq = 0;

/**
 * Allocates a monotonic sequence number before an asynchronous `connection()` lookup.
 * Passing this sequence to `observeHostConnection` prevents an older, slow credential lookup
 * from rolling back `currentHostKey` or retiring a newer Host already observed by a later lookup.
 */
export function beginHostConnectionLookup(): number {
  return ++nextLookupSeq;
}

/**
 * Records the Host credentials actually used by an HTTP or WebSocket operation.
 * Returns the monotonic Host generation for those credentials; if the Host identity
 * changed since the last observed connection, bumps the generation and notifies listeners.
 * If `lookupSeq` started strictly before a newer lookup already observed a different Host,
 * throws `HostGenerationMismatchError` without mutating the current Host state.
 */
export function observeHostConnection({ origin, token }: HostConnection, lookupSeq?: number): number {
  const key = `${origin}\0${token}`;
  const effectiveSeq = lookupSeq ?? ++nextLookupSeq;
  if (currentHostKey === undefined) {
    currentHostKey = key;
    currentHostGen = 1;
    if (effectiveSeq > latestObservedLookupSeq) latestObservedLookupSeq = effectiveSeq;
    return currentHostGen;
  }
  if (currentHostKey === key) {
    if (effectiveSeq > latestObservedLookupSeq) latestObservedLookupSeq = effectiveSeq;
    return currentHostGen;
  }
  if (effectiveSeq < latestObservedLookupSeq) {
    throw new HostGenerationMismatchError();
  }
  currentHostKey = key;
  currentHostGen += 1;
  if (effectiveSeq > latestObservedLookupSeq) latestObservedLookupSeq = effectiveSeq;
  for (const listener of hostKeyListeners) listener(key);
  return currentHostGen;
}

export function currentHostGeneration(): number {
  return currentHostGen;
}

export function onHostConnectionChange(listener: (key: string) => void): () => void {
  hostKeyListeners.add(listener);
  return () => { hostKeyListeners.delete(listener); };
}

export function hostRequestGeneration(promise: Promise<unknown>): number | undefined {
  return requestMeta.get(promise)?.hostGen;
}

export function checkedHostOrigin({ origin, token }: HostConnection) {
  const base = new URL(origin);
  if (base.origin !== origin || base.protocol !== "http:" || base.hostname !== "127.0.0.1" ||
      !base.port || !/^[a-f0-9]{64}$/i.test(token)) throw new Error("Invalid local Host connection");
  return base;
}

export async function hostResult<T>(response: Promise<T | undefined>): Promise<T> {
  const value = await response;
  if (value === undefined) throw new Error("Local Host omitted the requested result");
  return value;
}

export function createHostHttp(connection: () => Promise<HostConnection>, send: typeof fetch = fetch) {
  return function request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    value?: unknown,
    options?: { expectedHostGen?: number; signal?: AbortSignal },
  ): Promise<T | undefined> {
    const meta: { hostGen?: number } = {};
    const promise = (async () => {
      if (options?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      const lookupSeq = beginHostConnectionLookup();
      const { origin, token } = await connection();
      if (options?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      const base = checkedHostOrigin({ origin, token });
      let hostGen: number;
      try {
        hostGen = observeHostConnection({ origin, token }, lookupSeq);
      } catch (error) {
        if (error instanceof HostGenerationMismatchError) meta.hostGen = 0;
        throw error;
      }
      meta.hostGen = hostGen;
      if (options?.expectedHostGen !== undefined && hostGen !== options.expectedHostGen) {
        throw new HostGenerationMismatchError();
      }
      const url = new URL(path, base);
      if (!path.startsWith("/v1/") || url.origin !== origin || !url.pathname.startsWith("/v1/") || url.hash) {
        throw new Error("Invalid local Host route");
      }
      const response = await send(url, {
        method, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { Authorization: `Bearer ${token}`, ...(value === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok) throw new Error(`Local Host request failed (HTTP ${response.status})`);
      if (response.status === 204) return undefined;
      return await response.json();
    })();
    requestMeta.set(promise, meta);
    return promise;
  };
}
