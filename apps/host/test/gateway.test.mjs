import assert from "node:assert/strict";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startGateway } from "../src/gateway.mjs";

const origin = "https://workspace.officedex.local";
async function fixture(t) {
  const token = randomBytes(32).toString("hex");
  const hits = [];
  const host = await startGateway({ token, readEvents: () => [],
    routes: [async req => {
      hits.push(req);
      if (req.pathname === "/v1/sample") return { status: 200, body: { value: req.body ?? null } };
    }] });
  t.after(() => host.close());
  const send = (headers = {}, { method = "GET", path = "/v1/sample", body } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: host.port, method, path, headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.once("error", reject);
    req.end(body);
  });
  return { hits, send, authorization: `Bearer ${token}` };
}

test("protected routes require the launch token, bound authority and trusted origin", async t => {
  const { hits, send, authorization } = await fixture(t);
  for (const [headers, status] of [
    [{}, 401], [{ authorization: "Bearer invalid" }, 401],
    [{ authorization, host: "localhost" }, 403], [{ authorization, origin: "null" }, 403],
    [{ authorization, origin: "https://example.invalid" }, 403],
  ]) assert.equal((await send(headers)).status, status);
  assert.equal(hits.length, 0);
  const response = await send({ authorization, origin, "content-type": "application/json" },
    { method: "POST", body: JSON.stringify({ name: "Draft" }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.deepEqual(JSON.parse(response.text), { value: { name: "Draft" } });
  assert.equal((await send({ authorization })).status, 200);
  assert.equal((await send({ authorization }, { path: "/missing" })).status, 404);
});

test("only a trusted browser preflight may negotiate the authenticated API", async t => {
  const { hits, send } = await fixture(t);
  const headers = { origin, "access-control-request-method": "POST",
    "access-control-request-headers": "authorization, content-type" };
  assert.equal((await send(headers, { method: "OPTIONS" })).status, 204);
  assert.equal((await send({ ...headers, origin: "https://example.invalid" }, { method: "OPTIONS" })).status, 403);
  assert.equal((await send({}, { method: "OPTIONS" })).status, 401);
  assert.equal(hits.length, 0);
});

test("health is served only through the authenticated loopback gateway", async t => {
  const { hits, send, authorization } = await fixture(t);
  const path = "/v1/health";
  for (const [headers, status] of [
    [{}, 401], [{ authorization: "Bearer invalid" }, 401],
    [{ authorization, host: "localhost" }, 403], [{ authorization, origin: "null" }, 403],
    [{ authorization, origin: "https://example.invalid" }, 403],
  ]) assert.equal((await send(headers, { path })).status, status);
  const response = await send({ authorization, origin }, { path });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text), { ok: true });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.equal((await send({ authorization }, { path })).status, 200);
  assert.equal((await send({ authorization }, { method: "POST", path })).status, 405);
  assert.equal((await send({ origin, "access-control-request-method": "GET",
    "access-control-request-headers": "authorization" }, { method: "OPTIONS", path })).status, 204);
  assert.equal((await send({ authorization }, { path: "/v1/health/other" })).status, 404);
  assert.equal(hits.length, 1);
});
