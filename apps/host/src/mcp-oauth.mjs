import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { McpAuthRequiredError } from "../../../packages/harness-tools/src/mcp-client.mjs";

const random = () => randomBytes(32).toString("base64url");
export const tokenKey = id => `mcp:oauth:${id}`;
export const secretKey = id => `mcp:oauth-client-secret:${id}`;
const invalid = message => Object.assign(new Error(message), { status: 400 });

function secure(value) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hash || !(url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw invalid("Invalid OAuth endpoint");
  }
  return url;
}

export function createMcpOAuth({ vault, openExternal, env = process.env, fetchImpl = fetch, onSuccess, onFailure }) {
  const pending = new Map();
  const refreshing = new Map();
  const versions = new Map();
  let closed = false;

  async function request(url, body, optional = false) {
    const response = await fetchImpl(secure(url), {
      redirect: "error", signal: AbortSignal.timeout(15000),
      ...(body && { method: "POST", body: body instanceof URLSearchParams ? body : JSON.stringify(body),
        headers: { "Content-Type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" } }),
    });
    if (optional && response.status === 404) return;
    if (!response.ok) throw new McpAuthRequiredError();
    return response.json();
  }

  async function discover(config, redirect, challenge) {
    if (config.transport === "builtin") {
      const clientId = config.customOAuthClientId || env.OFFICEDEX_GDRIVE_CLIENT_ID;
      if (!clientId) throw invalid("Set a Google OAuth Client ID and Client Secret in Google Drive settings.");
      return { clientId, auth: env.OFFICEDEX_GDRIVE_OAUTH_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
        token: env.OFFICEDEX_GDRIVE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token",
        scope: "https://www.googleapis.com/auth/drive", access_type: "offline", prompt: "consent" };
    }
    const resource = secure(config.url);
    const metadata = `${resource.origin}/.well-known/oauth-protected-resource`;
    const hinted = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
    const protectedInfo = await request(hinted || metadata + resource.pathname, null, true) ??
      await request(metadata, null, true);
    if (protectedInfo?.resource && secure(protectedInfo.resource).href !== resource.href) throw invalid("OAuth resource mismatch");
    const issuer = secure(protectedInfo?.authorization_servers?.[0] ?? resource.origin);
    const info = await request(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`);
    if (secure(info.issuer).href !== issuer.href) throw invalid("OAuth issuer mismatch");
    if (!info.registration_endpoint) throw invalid("OAuth server does not offer dynamic client registration");
    const registration = await request(info.registration_endpoint, {
      client_name: "OfficeDex", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    });
    if (!registration.client_id) throw invalid("OAuth registration failed");
    return { clientId: registration.client_id, auth: info.authorization_endpoint, token: info.token_endpoint,
      resource: resource.href, issuer: issuer.href, scope: protectedInfo?.scopes_supported?.join(" ") };
  }

  async function exchange(config, client, grant, version) {
    const params = new URLSearchParams({ client_id: client.clientId, ...grant });
    if (client.resource) params.set("resource", client.resource);
    if (config.transport === "builtin") {
      const secret = config.customOAuthClientId ? await vault.get(secretKey(config.id)) : env.OFFICEDEX_GDRIVE_CLIENT_SECRET;
      if (secret) params.set("client_secret", secret);
    }
    const data = await request(client.token, params);
    if (closed || versions.get(config.id) !== version || !data.access_token) throw new McpAuthRequiredError();
    const record = { client, access: data.access_token, refresh: data.refresh_token || grant.refresh_token,
      expires: Date.now() + Number(data.expires_in ?? 3600) * 1000 };
    await vault.set(tokenKey(config.id), JSON.stringify(record));
    return record.access;
  }

  function cancel(id) {
    versions.set(id, random());
    pending.get(id)?.();
    refreshing.delete(id);
  }

  async function start(config, challenge) {
    const { id } = config;
    cancel(id);
    const version = versions.get(id);
    const state = random(), verifier = random();
    let client, redirect, used = false;
    const server = createServer(async (req, res) => {
      const url = URL.parse(req.url, redirect);
      const params = url?.searchParams;
      if (used || !client || req.method !== "GET" || url?.pathname !== "/callback" || params.get("state") !== state ||
          (params.has("iss") && client.issuer && URL.parse(params.get("iss"))?.href !== client.issuer)) {
        return res.writeHead(400).end();
      }
      used = true;
      try {
        if (!params.get("code")) throw new McpAuthRequiredError();
        await exchange(config, client, { grant_type: "authorization_code", code: params.get("code"),
          redirect_uri: redirect, code_verifier: verifier }, version);
        if (versions.get(id) === version) await onSuccess?.(id);
        res.end("Connected. You can return to OfficeDex.");
      } catch {
        if (versions.get(id) === version) onFailure?.(id);
        res.writeHead(400).end("Authorization failed.");
      } finally { finish(); }
    });
    const timer = setTimeout(() => { cancel(id); onFailure?.(id); }, 180000).unref();
    function finish() {
      clearTimeout(timer);
      server.close();
      if (pending.get(id) === finish) pending.delete(id);
    }
    pending.set(id, finish);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      redirect = `http://127.0.0.1:${server.address().port}/callback`;
      client = await discover(config, redirect, challenge);
      if (versions.get(id) !== version) throw new McpAuthRequiredError();
      const url = secure(client.auth);
      const args = { response_type: "code", client_id: client.clientId, redirect_uri: redirect, state,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        scope: client.scope, resource: client.resource, access_type: client.access_type, prompt: client.prompt };
      for (const [key, value] of Object.entries(args)) if (value) url.searchParams.set(key, value);
      await openExternal(url.href);
      return { status: "started", authorizeUrl: url.href };
    } catch (error) {
      finish();
      throw error.status ? error : invalid("Unable to start OAuth authorization");
    }
  }

  async function token(config) {
    const { id } = config;
    const version = versions.get(id);
    const data = JSON.parse(await vault.get(tokenKey(id)) || "null");
    if (!data || closed || versions.get(id) !== version || data.client.resource !== config.url) throw new McpAuthRequiredError();
    if (data.expires > Date.now() + 60000) return data.access;
    if (!data.refresh) throw new McpAuthRequiredError();
    if (!refreshing.has(id)) {
      const task = exchange(config, data.client, { grant_type: "refresh_token", refresh_token: data.refresh }, version)
        .finally(() => { if (refreshing.get(id) === task) refreshing.delete(id); });
      refreshing.set(id, task);
    }
    return refreshing.get(id);
  }
  return { start, token, cancel,
    logout(id) { cancel(id); return vault.delete(tokenKey(id)); },
    close() { closed = true; for (const id of pending.keys()) cancel(id); },
  };
}
