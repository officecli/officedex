import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createMcpOAuth } from "../src/mcp-oauth.mjs";

for (const google of [true, false]) test(`PKCE callback, state and single-flight refresh (google=${google})`, async t => {
  let authorize, exchanges = 0;
  const server = createServer(async (req, res) => {
    const reply = value => res.end(JSON.stringify(value));
    if (req.url.startsWith("/.well-known/oauth-protected-resource")) return reply({ resource: base + "/mcp", authorization_servers: [base] });
    if (req.url.startsWith("/.well-known/oauth-authorization-server")) return reply({ issuer: base,
      authorization_endpoint: base + "/auth", token_endpoint: base + "/token", registration_endpoint: base + "/register" });
    if (req.url === "/register") return reply({ client_id: "desktop" });
    assert.equal(req.url, "/token");
    let body = "";
    for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    if (!exchanges++) {
      assert.equal(createHash("sha256").update(params.get("code_verifier")).digest("base64url"), authorize.get("code_challenge"));
      return reply({ access_token: "initial", refresh_token: "renew", expires_in: 1 });
    }
    assert.equal(params.get("refresh_token"), "renew");
    reply({ access_token: "fresh", expires_in: 3600 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const vault = new Map();
  const oauth = createMcpOAuth({ vault, openExternal: url => { authorize = new URL(url).searchParams; },
    env: { OFFICEDEX_GDRIVE_CLIENT_ID: "desktop", OFFICEDEX_GDRIVE_OAUTH_AUTH_URL: base + "/auth",
      OFFICEDEX_GDRIVE_OAUTH_TOKEN_URL: base + "/token" } });
  t.after(() => { oauth.close(); server.close(); });
  const config = google ? { id: "drive", transport: "builtin" } : { id: "http", url: base + "/mcp" };
  await oauth.start(config);
  assert.equal(authorize.get("client_id"), "desktop");
  assert.equal(authorize.get("code_challenge_method"), "S256");
  const callback = authorize.get("redirect_uri") + "?code=test&state=";
  assert.equal((await fetch(callback + "invalid")).status, 400);
  assert.equal(vault.size, 0);
  assert.equal((await fetch(callback + authorize.get("state"))).status, 200);
  assert.deepEqual(await Promise.all([oauth.token(config), oauth.token(config)]), ["fresh", "fresh"]);
  assert.equal(exchanges, 2);
  await oauth.logout(config.id);
  await assert.rejects(oauth.token(config), { code: "MCP_AUTH_REQUIRED" });
});
