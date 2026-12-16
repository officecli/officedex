import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { addAbortListener } from "node:events";
import { Client, ProtocolError, ReadBuffer, StreamableHTTPClientTransport, serializeMessage } from "@modelcontextprotocol/client";

const maxPages = 16;
const maxTools = 256;
const maxPending = 16;
const maxArgumentsBytes = 64 * 1024;
const maxResponseBytes = 1024 * 1024;
const timeoutMs = 15_000;

const disconnected = () => new Error("MCP server disconnected.");
const timedOut = () => new DOMException("MCP request timed out.", "TimeoutError");
const oversized = () => new Error("MCP response exceeds the size limit.");
const transportFailed = () => new Error("MCP transport failed.");
const isToolName = name => typeof name === "string" && name.length > 0 && name.length <= 128 && !/[\s\x00-\x1f\x7f]/.test(name);

export class McpAuthRequiredError extends Error {
  constructor(wwwAuthenticate = null) {
    super("MCP authentication required.");
    this.code = "MCP_AUTH_REQUIRED";
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

export function checkedConfig(config) {
  const { id, name, transport, command, args = [], url } = config ?? {};
  if (typeof id !== "string" || !id.trim() || id.length > 128 ||
      typeof name !== "string" || !name.trim() || name.length > 256) {
    throw new TypeError("Invalid MCP server identity.");
  }
  if (transport === "stdio") {
    if (typeof command !== "string" || !command.trim() || command.includes("\0") || command.length > 4096 ||
        !Array.isArray(args) || args.length > 64 ||
        Array.from(args).some(arg => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096) ||
        Buffer.byteLength(JSON.stringify(args)) > maxArgumentsBytes) {
      throw new TypeError("Invalid MCP stdio command or arguments.");
    }
    const { env = {}, envPassthrough = [], cwd } = config;
    if (!Array.isArray(envPassthrough) || [...envPassthrough, ...Object.keys(env)].some(key =>
      typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) ||
      Object.values(env).some(value => typeof value !== "string" || value.includes("\0")) ||
      (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim() || /[\x00-\x1f\x7f]/.test(cwd)))) {
      throw new TypeError("Invalid MCP environment or working directory.");
    }
    return { transport, command, args: [...args], env: { ...env }, envPassthrough: [...envPassthrough],
      cwd: cwd && resolve(cwd.replace(/^~(?=$|[\\/])/, () => homedir())) };
  }
  if (transport === "http") {
    const endpoint = typeof url === "string" && url.length <= 4096 ? URL.parse(url) : null;
    if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
        endpoint.username || endpoint.password || endpoint.hash) throw new TypeError("Invalid MCP HTTP URL.");
    return { transport, endpoint, resolveHeaders: config.resolveHeaders };
  }
  throw new TypeError("Invalid MCP transport.");
}

function jsonArguments(args) {
  const plain = value => value && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  if (typeof args !== "object" || !plain(args) || Array.isArray(args)) {
    throw new TypeError("MCP tool arguments must be a JSON object.");
  }
  let remaining = maxArgumentsBytes;
  function copy(value, depth) {
    if (depth > 32) throw new TypeError("MCP tool arguments are nested too deeply or cyclic.");
    const type = typeof value;
    if (--remaining < 0) throw new TypeError("MCP tool arguments exceed the size limit.");
    if (value === null || type === "boolean" || (type === "number" && Number.isFinite(value))) return value;
    if (type === "string") {
      remaining -= Buffer.byteLength(value);
      if (remaining < 0) throw new TypeError("MCP tool arguments exceed the size limit.");
      return value;
    }
    if (Array.isArray(value)) {
      if (value.length > remaining) throw new TypeError("MCP tool arguments exceed the size limit.");
      return Array.from(value, item => copy(item, depth + 1));
    }
    if (type !== "object" || !plain(value)) throw new TypeError("MCP tool arguments must be JSON values.");
    const result = Object.create(null);
    for (const key of Object.keys(value)) {
      remaining -= Buffer.byteLength(key);
      result[key] = copy(value[key], depth + 1);
    }
    return result;
  }
  const result = copy(args, 0);
  if (Buffer.byteLength(JSON.stringify(result)) > maxArgumentsBytes) {
    throw new TypeError("MCP tool arguments exceed the size limit.");
  }
  return result;
}

function waitFor(promise, signal) {
  return new Promise((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason));
    promise.then(resolve, reject).finally(() => listener[Symbol.dispose]());
  });
}

function stdioEnvironment({ env: explicit, envPassthrough }) {
  const env = Object.create(null);
  const keys = process.platform === "win32" ? ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"] : ["PATH", "LANG", "TMPDIR"];
  for (const key of [...keys, ...envPassthrough]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return Object.assign(env, explicit);
}

// The SDK implements MCP framing and validation. Native spawn keeps environment
// inheritance explicit and avoids command-interpreter fallback on Windows.
function stdioTransport(options, fail) {
  const { command, args, cwd } = options;
  const env = stdioEnvironment(options);
  let stderr = Buffer.alloc(0);
  const buffer = new ReadBuffer({ maxBufferSize: maxResponseBytes });
  let child, exited, closing, drainTimer;
  const transport = {
    pid: () => child?.pid ?? null,
    diagnostic() {
      let text = stderr.toString();
      for (const key of [...options.envPassthrough, ...Object.keys(options.env)]) {
        if (env[key]) text = text.replaceAll(env[key], "[redacted]");
      }
      return text.replace(/(bearer\s+|(?:token|password|secret|api[-_]?key)\s*[:=]\s*)\S+/gi, "$1[redacted]")
        .replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(-1024);
    },
    async start() {
      child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.on("data", chunk => { stderr = Buffer.concat([stderr, chunk]).subarray(-4096); });
      exited = new Promise(resolve => {
        child.once("exit", resolve);
        child.once("error", resolve);
      });
      child.stdout.once("end", () => {
        clearTimeout(drainTimer);
        setImmediate(() => fail(disconnected()));
      });
      child.once("exit", () => {
        // A helper may have inherited stdout and keep the pipe open.
        if (!child.stdout.readableEnded) drainTimer = setTimeout(() => fail(disconnected()), 100).unref();
      });
      child.stdout.on("data", chunk => {
        if (closing) return;
        try {
          buffer.append(chunk);
          let message;
          while ((message = buffer.readMessage()) !== null) transport.onmessage?.(message);
        } catch (error) {
          fail(error.message.startsWith("ReadBuffer exceeded") ? oversized() : transportFailed());
        }
      });
      child.stdin.on("error", () => fail(disconnected()));
      child.stdout.on("error", () => fail(disconnected()));
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", () => reject(transportFailed()));
      });
    },
    send(message) {
      return new Promise((resolve, reject) => {
        if (closing || !child?.stdin.writable) return reject(disconnected());
        child.stdin.write(serializeMessage(message), error => error ? reject(disconnected()) : resolve());
      });
    },
    close() {
      closing ??= Promise.resolve().then(async () => {
        clearTimeout(drainTimer);
        buffer.clear();
        child?.stdin.destroy();
        child?.stdout.destroy();
        child?.stderr.destroy();
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          const kill = setTimeout(() => child.kill("SIGKILL"), 500);
          try { await exited; } finally { clearTimeout(kill); }
        }
        transport.onclose?.();
      });
      return closing;
    },
  };
  return transport;
}

function httpTransport({ endpoint, resolveHeaders }, fail) {
  const requests = new Map();
  const { origin, protocol } = endpoint;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    reconnectionOptions: { maxRetries: 0 },
    async fetch(url, init = {}) {
      const target = URL.parse(url);
      if (!target || target.origin !== origin || target.protocol !== protocol) {
        const error = new Error("MCP HTTP request must use the configured server origin.");
        fail(error);
        throw error;
      }
      const deadline = AbortSignal.timeout(init.method === "DELETE" ? 1000 : timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
      let response;
      try {
        const headers = new Headers(init.headers);
        for (const [key, value] of new Headers(await resolveHeaders?.())) headers.set(key, value);
        response = await fetch(target, { ...init, headers, signal, redirect: "error", credentials: "omit" });
      } catch (error) {
        if (error.code === "MCP_AUTH_REQUIRED") fail(error);
        else if (init.method === "POST" && !init.signal?.aborted) fail(deadline.aborted ? timedOut() : transportFailed());
        throw error;
      }
      if (response.status === 401) {
        const error = new McpAuthRequiredError(response.headers.get("www-authenticate"));
        fail(error);
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      if (init.method === "POST" && response.status === 404 && transport.sessionId) {
        fail(disconnected());
        void response.body?.cancel().catch(() => {});
        throw disconnected();
      }
      if (!response.body) return response;
      let bytes = 0;
      const reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          bytes += value.byteLength;
          if (bytes > maxResponseBytes) {
            const error = oversized();
            fail(error);
            controller.error(error);
            void reader.cancel(error).catch(() => {});
            return;
          }
          controller.enqueue(value);
        },
        cancel: reason => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  });
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      requests.get(id)?.abort();
      requests.delete(id);
    }
    // Legacy MCP sends a cancellation notification. Also release the local
    // POST stream when the server does not cooperate.
    if (!("method" in message) || !("id" in message) || options?.requestSignal) {
      return send(message, options);
    }
    const controller = new AbortController();
    requests.set(message.id, controller);
    try {
      await send(message, { ...options, requestSignal: controller.signal });
    } catch (error) {
      requests.delete(message.id);
      throw error;
    }
  };
  transport.onmessage = message => {
    if ("id" in message && !("method" in message)) {
      requests.get(message.id)?.abort();
      requests.delete(message.id);
    }
  };
  return transport;
}

/** The Host owns server configuration, tool authorization and calls to close. */
export function createMcpClient(config) {
  const options = checkedConfig(config);
  const lifetime = new AbortController();
  let connection, closePromise;
  let pending = 0;
  const retiring = new Set();

  function retire(entry, reason, terminate = false) {
    if (entry.cleanup) return entry.cleanup;
    if (connection === entry) connection = undefined;
    entry.abort.abort(reason);
    entry.cleanup = Promise.resolve().then(async () => {
      if (terminate && options.transport === "http" && entry.transport.sessionId) {
        await entry.transport.terminateSession().catch(() => {});
      }
      await entry.transport.close();
    }).catch(() => {}).finally(() => retiring.delete(entry.cleanup));
    retiring.add(entry.cleanup);
    return entry.cleanup;
  }

  function connect() {
    if (connection) return connection;
    const entry = {
      abort: new AbortController(), client: new Client({ name: "OfficeDex", version: "2" }),
      active: 0, initialized: false,
    };
    const started = Date.now();
    const fail = error => {
      if (entry.abort.signal.aborted) return;
      const detail = entry.transport.diagnostic?.();
      if (detail && error.name === "Error") error.message += ` ${detail}`;
      void retire(entry, error);
      config.onDisconnect?.(error);
    };
    entry.transport = options.transport === "stdio" ? stdioTransport(options, fail) : httpTransport(options, fail);
    entry.client.onclose = () => fail(disconnected());
    connection = entry;
    const timeout = setTimeout(() => fail(timedOut()), timeoutMs);
    entry.ready = entry.client.connect(entry.transport, { signal: entry.abort.signal, timeout: timeoutMs })
      .then(() => { entry.initialized = true; entry.startup = Date.now() - started; })
      .catch(() => {
        fail(new Error("MCP server initialization failed."));
        throw entry.abort.signal.reason;
      }).finally(() => clearTimeout(timeout));
    return entry;
  }

  async function run(signal, operation) {
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (pending >= maxPending) throw new Error("Too many pending MCP requests.");
    pending++;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(timedOut()), timeoutMs);
    const entry = connect();
    entry.active++;
    // Use a generic cancellation reason on the wire. Preserve the caller's
    // reason locally since it may contain application data.
    const request = new AbortController();
    const stop = AbortSignal.any([lifetime.signal, entry.abort.signal, timeout.signal, ...(signal ? [signal] : [])]);
    const listener = addAbortListener(stop, () => request.abort(new Error("MCP request cancelled.")));
    try {
      await waitFor(entry.ready, stop);
      stop.throwIfAborted();
      return await waitFor(operation(entry.client, request.signal), stop);
    } catch (error) {
      if (timeout.signal.aborted) void retire(entry, timeout.signal.reason);
      stop.throwIfAborted();
      if (error instanceof ProtocolError) throw new Error(`MCP server rejected the request (${error.code}).`);
      if (error instanceof McpLimitError) throw error;
      throw transportFailed();
    } finally {
      listener[Symbol.dispose]();
      clearTimeout(timer);
      if (--entry.active === 0 && !entry.initialized) void retire(entry, disconnected());
      pending--;
    }
  }

  return {
    pid: () => connection?.transport.pid?.() ?? null,
    startupMs: () => connection?.startup ?? null,
    isConnected: () => connection?.initialized === true,
    async listTools({ signal } = {}) {
      return run(signal, async (client, requestSignal) => {
        if (!client.getServerCapabilities()?.tools) return [];
        const tools = [];
        const names = new Set();
        const cursors = new Set();
        let cursor;
        let bytes = 0;
        for (let page = 0; page < maxPages; page++) {
          requestSignal.throwIfAborted();
          const result = await client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } },
            { signal: requestSignal });
          for (const { name, description, inputSchema, annotations } of result.tools) {
            if (!isToolName(name) || names.has(name)) throw new McpLimitError("Invalid or duplicate MCP tool name.");
            const tool = { name, description, inputSchema };
            if (annotations) tool.annotations = annotations;
            const size = Buffer.byteLength(JSON.stringify(tool));
            bytes += size;
            tool.estimatedTokens = Math.max(1, Math.ceil(size / 4));
            if (tools.length >= maxTools || bytes > maxResponseBytes) throw new McpLimitError("MCP tool list exceeds the size limit.");
            tools.push(tool);
            names.add(name);
          }
          cursor = result.nextCursor;
          if (cursor === undefined) return tools;
          if (cursor.length > 4096 || cursors.has(cursor)) throw new McpLimitError("Invalid or repeated MCP pagination cursor.");
          cursors.add(cursor);
        }
        throw new McpLimitError("MCP tool list exceeds the pagination limit.");
      });
    },
    async callTool(name, args = {}, { signal } = {}) {
      signal?.throwIfAborted();
      if (!isToolName(name)) throw new TypeError("Invalid MCP tool name.");
      const argumentsCopy = jsonArguments(args);
      return run(signal, async (client, requestSignal) => {
        const result = await client.callTool({ name, arguments: argumentsCopy }, { signal: requestSignal });
        if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) throw new McpLimitError(oversized().message);
        return result;
      });
    },
    close() {
      if (closePromise) return closePromise;
      const reason = new Error("MCP client is closed.");
      lifetime.abort(reason);
      if (connection) void retire(connection, reason, true);
      closePromise = Promise.all(retiring).then(() => {});
      return closePromise;
    },
  };
}

class McpLimitError extends Error {}
