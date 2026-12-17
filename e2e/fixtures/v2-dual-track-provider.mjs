#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const hostedOrigin = "https://platform.officecli.io";
const hostedPaths = ["/api/cli/session", "/api/license/check", "/api/llm/v1/chat/completions", "/api/llm/v1/responses"];
export const fingerprint = "e".repeat(64);
export const digest = value => createHash("sha256").update(value).digest("hex");

const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const chat = (delta, finish_reason = null) => `data: ${JSON.stringify({
  choices: [{ index: 0, delta, finish_reason }],
})}\n\n`;

export async function startProviders() {
  const requests = [];
  let exhausted = false;
  let rejectNextDiscovery;
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : undefined;
      const bearer = req.headers.authorization?.replace(/^Bearer /, "");
      requests.push({ path: req.url, body, bearer: bearer && digest(bearer),
        apiKey: req.headers["x-api-key"] && digest(req.headers["x-api-key"]),
        anthropicVersion: req.headers["anthropic-version"], fingerprint: req.headers["x-fingerprint-hash"] });

      if (req.method === "GET" && req.url.endsWith("/models")) {
        if (req.url === rejectNextDiscovery) {
          rejectNextDiscovery = undefined;
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: Array.from({ length: 10 }, (_, i) => ({ id: `model-${i}` })),
        }));
        return;
      }
      if (req.url === "/hosted/api/cli/session") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: { authenticated: Boolean(bearer), user_id: 42 },
        }));
        return;
      }
      if (req.url === "/hosted/api/license/check") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: {
          allowed: !exhausted, reason_code: exhausted ? "hosted_credit_exhausted" : undefined, access_mode: "hosted",
          commit_token: bearer ? { user_id: 42 } : undefined,
        } }));
        return;
      }

      let first;
      let last;
      switch (req.url) {
        case "/hosted/api/llm/v1/responses":
          first = event("response.output_text.delta", { output_index: 0, content_index: 0,
            delta: bearer ? "Hosted account" : "Hosted anonymous" });
          last = event("response.output_text.delta", { output_index: 0, content_index: 0, delta: " reply." }) +
            event("response.completed", { response: { status: "completed", usage: { input_tokens: 6, output_tokens: 3 } } }) +
            ': officedex-billing {"credits_charged":1,"credit_balance":12}\n\n';
          break;
        case "/hosted/api/llm/v1/chat/completions":
          first = chat({ content: bearer ? "Hosted account" : "Hosted anonymous" });
          last = chat({ content: " reply." }, "stop") + "data: [DONE]\n\n" +
            ': officedex-billing {"credits_charged":1,"credit_balance":12}\n\n';
          break;
        case "/openai/v1/chat/completions":
          first = chat({ content: "OpenAI Chat" });
          last = chat({ content: " reply." }, "stop") + "data: [DONE]\n\n";
          break;
        case "/openai/v1/responses":
          first = event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "OpenAI Responses" });
          last = event("response.output_text.delta", { output_index: 0, content_index: 0, delta: " reply." }) +
            event("response.completed", { response: { status: "completed", usage: { input_tokens: 6, output_tokens: 3 } } });
          break;
        case "/openai/v1/messages":
        case "/anthropic/v1/messages":
          first = event("message_start", { message: { content: [], usage: { input_tokens: 6, output_tokens: 0 } } }) +
            event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
            event("content_block_delta", { index: 0, delta: { type: "text_delta",
              text: req.url === "/openai/v1/messages" ? "Studio Messages" : "Anthropic native" } });
          last = event("content_block_delta", { index: 0, delta: { type: "text_delta", text: " reply." } }) +
            event("content_block_stop", { index: 0 }) +
            event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
            event("message_stop", {});
          break;
        case "/deepseek/v1/chat/completions":
          first = chat({ content: "DeepSeek native" });
          last = chat({ content: " reply." }, "stop") + "data: [DONE]\n\n";
          break;
        default:
          res.writeHead(404).end();
          return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write(first);
      res.end(last);
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    rejectDiscoveryOnce(path) { rejectNextDiscovery = path; },
    exhaustHosted() { exhausted = true; },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

function serveOfficeCli() {
  const sessionId = "dual-track-session";
  const taskId = "dual-track-task";
  function frame(message) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
  function receive({ id, method, params }) {
    if (method === "capabilities/get") {
      frame({ id, result: {
        pptx_svg_design: { v1: true, backend: "svg-design", contract: "svg-design/v1" },
        pptx_presentation_runtime: { ssr_bundle_v1: true, vite_free: true },
      } });
      return;
    }
    if (method === "session/open") {
      frame({ id, result: { id: sessionId } });
      return;
    }
    if (method !== "task/invoke" || params.session_id !== sessionId || params.tool !== "office.generate" ||
        params.args.document_type !== "pptx") throw new Error("Unexpected OfficeCLI fixture request");
    const env = process.env;
    if (env.OFFICE_CLI_RUNTIME_MODE === "custom" && env.OFFICE_CLI_LLM_PROVIDER && env.OFFICE_CLI_LLM_PROVIDER !== "openai") {
      frame({ id, result: { session_id: sessionId, task_id: taskId, status: "running" } });
      frame({
        method: "event",
        params: {
          session_id: sessionId, task_id: taskId, request_id: id, type: "task.failed",
          payload: { type: "validation_error", code: "invalid_request", message: `unsupported llm provider: ${env.OFFICE_CLI_LLM_PROVIDER}` },
        },
      });
      return;
    }
    appendFileSync(join(env.HOME, "officecli-invocations.jsonl"), JSON.stringify({
      mode: env.OFFICE_CLI_RUNTIME_MODE,
      provider: env.OFFICE_CLI_LLM_PROVIDER,
      url: env.OFFICE_CLI_LLM_BASE_URL,
      model: env.OFFICE_CLI_LLM_MODEL,
      credential: env.OFFICE_CLI_LLM_API_KEY && digest(env.OFFICE_CLI_LLM_API_KEY),
      hostedCredential: Boolean(env.OFFICE_CLI_SESSION_TOKEN || env.OFFICE_CLI_LICENSE_API_KEY),
    }) + "\n");
    const file = join(params.args.out, "dual-track-result.pptx");
    copyFileSync(join(env.HOME, "fixture.pptx"), file);
    frame({ id, result: { session_id: sessionId, task_id: taskId, status: "running" } });
    for (const [type, payload] of [
      ["task.output", { file_path: file, document_type: "pptx", document_name: "dual-track-result.pptx" }],
      ["task.completed", {}],
    ]) frame({ method: "event", params: { session_id: sessionId, task_id: taskId, request_id: id, type, payload } });
  }

  let input = Buffer.alloc(0);
  process.stdin.on("data", chunk => {
    input = Buffer.concat([input, chunk]);
    for (;;) {
      const header = input.indexOf("\r\n\r\n");
      if (header < 0) return;
      const length = Number(input.toString("ascii", 0, header).split(":")[1]);
      const end = header + 4 + length;
      if (input.length < end) return;
      const message = JSON.parse(input.toString("utf8", header + 4, end));
      input = input.subarray(end);
      receive(message);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "agent-bridge") {
    serveOfficeCli();
  } else {
    const fixtureOrigin = process.env.OFFICEDEX_DUAL_TRACK_FIXTURE_ORIGIN;
    if (!process.send || !/^http:\/\/127\.0\.0\.1:[1-9]\d+$/.test(fixtureOrigin ?? "")) {
      throw new Error("Isolated dual-track Host fixture requires a loopback provider");
    }
    const fetchLocal = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input);
      if (url.origin === hostedOrigin && hostedPaths.includes(url.pathname) && !url.search && !url.hash) {
        return fetchLocal(`${fixtureOrigin}/hosted${url.pathname}`, { ...init, redirect: "error" });
      }
      if (url.origin === fixtureOrigin) return fetchLocal(url, { ...init, redirect: "error" });
      throw new Error("External provider traffic is disabled in this fixture");
    };
    await import("../../apps/host/main.mjs");
  }
}
