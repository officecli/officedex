import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { attachStream } from "./stream.mjs";

const workspaceOrigin = "https://workspace.officedex.local";
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const allowedHeaders = new Set(["authorization", "content-type"]);
const failure = status => Object.assign(new Error("Request rejected"), { status });

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw failure(413);
    chunks.push(chunk);
  }
  if (!size) return undefined;
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw failure(415);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw failure(400); }
}

export async function startGateway({ token, routes, readEvents, onToolResult }) {
  if (typeof token !== "string" || !/^[\da-f]{64}$/.test(token)) throw new Error("Invalid host bootstrap token");
  const secret = Buffer.from(token);
  const validToken = value => typeof value === "string" && /^[\da-f]{64}$/.test(value) &&
    timingSafeEqual(secret, Buffer.from(value));
  let authority;
  const authorizeRequest = req => {
    const headers = req.headersDistinct;
    if (headers.host?.length !== 1 || headers.host[0] !== authority) return 403;
    if (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== workspaceOrigin)) return 403;
    return 0;
  };
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const send = (status, data) => {
      res.statusCode = status;
      if (data === undefined || status === 204) return res.end();
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    };
    try {
      if (authorizeRequest(req)) throw failure(403);
      if (req.headers.origin) {
        res.setHeader("Access-Control-Allow-Origin", workspaceOrigin);
        res.setHeader("Vary", "Origin");
      }
      if (req.method === "OPTIONS" && req.headers.origin && req.headers["access-control-request-method"]) {
        if (!methods.includes(req.headers["access-control-request-method"])) throw failure(403);
        const requested = (req.headers["access-control-request-headers"] ?? "").split(",").filter(Boolean);
        if (requested.some(header => !allowedHeaders.has(header.trim().toLowerCase()))) throw failure(403);
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        res.setHeader("Access-Control-Allow-Methods", methods.join(", "));
        return send(204);
      }
      const auth = req.headersDistinct.authorization;
      if (auth?.length !== 1 || !auth[0].startsWith("Bearer ") || !validToken(auth[0].slice(7))) throw failure(401);
      if (!methods.includes(req.method)) throw failure(405);
      if (!req.url.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) throw failure(400);
      const url = new URL(req.url, `http://${authority}`);
      const body = await readJson(req);
      if (url.pathname === "/v1/health") {
        res.setHeader("Allow", "GET, OPTIONS");
        return req.method === "GET" ? send(200, { ok: true }) : send(405);
      }
      for (const route of routes) {
        const result = await route({ method: req.method, pathname: url.pathname, searchParams: url.searchParams, body });
        if (result) return send(result.status, result.body);
      }
      send(404);
    } catch (error) {
      send(Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500);
    }
  });
  const stream = attachStream(server, { authorizeRequest, validToken, readEvents, onToolResult });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      authority = `127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  return {
    port: server.address().port, publish: stream.publish,
    async close() {
      const closing = new Promise(resolve => server.close(resolve));
      await stream.close();
      server.closeAllConnections();
      await closing;
    },
  };
}
