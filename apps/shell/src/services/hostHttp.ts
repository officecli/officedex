export interface HostConnection {
  origin: string;
  token: string;
}

export type HostRequest = ReturnType<typeof createHostHttp>;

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
  return async function request<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, value?: unknown): Promise<T | undefined> {
    const { origin, token } = await connection();
    const base = checkedHostOrigin({ origin, token });
    const url = new URL(path, base);
    if (!path.startsWith("/v1/") || url.origin !== origin || !url.pathname.startsWith("/v1/") || url.hash) {
      throw new Error("Invalid local Host route");
    }
    const response = await send(url, {
      method, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { Authorization: `Bearer ${token}`, ...(value === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    if (!response.ok) throw new Error(`Local Host request failed (HTTP ${response.status})`);
    if (response.status === 204) return undefined;
    return await response.json();
  };
}
