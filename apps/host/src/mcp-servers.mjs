import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createObsidianMcp, discoverObsidianVaults } from "../../../packages/harness-tools/src/mcp-obsidian.mjs";
import { createMcpOAuth, tokenKey } from "./mcp-oauth.mjs";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const collection = "/v1/mcp/servers";
const obsidianVaultsRoute = "/v1/mcp/obsidian/vaults";
const maxServers = 33;
const obsidianId = "builtin-obsidian";
const legacyDriveId = "builtin-google-drive";
const obsidian = { id: obsidianId, name: "Obsidian", transport: "builtin", enabled: true, builtIn: true, builtinKind: "obsidian", vaults: Object.freeze([]) };
const maxConfigBytes = 8192;
const maxStoreBytes = maxServers * (maxConfigBytes + 128) + 1024;
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const revisionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const failure = (status, message) => Object.assign(new Error(message), { status });
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function onlyKeys(value, keys) {
  return object(value) && Object.keys(value).every(key => keys.includes(key));
}

function text(value, maxBytes, label, allowEmpty = false) {
  if (typeof value !== "string" || value.length > maxBytes || Buffer.byteLength(value) > maxBytes ||
      !value.isWellFormed() || controls.test(value) || (!allowEmpty && !value.trim())) {
    throw failure(400, `Invalid MCP ${label}`);
  }
  return value;
}

function endpoint(value) {
  const input = text(value, 2048, "endpoint");
  const authority = /^https?:\/\/([^/?#]+)/i.exec(input)?.[1];
  if (!authority || authority.includes("@") || /[\\\s?#]/u.test(input)) {
    throw failure(400, "Expected a credential-free MCP endpoint");
  }
  let url;
  try { url = new URL(input); }
  catch { throw failure(400, "Invalid MCP endpoint"); }
  if (url.protocol === "http:" && !["localhost", "[::1]"].includes(url.hostname) &&
      !/^127(?:\.\d{1,3}){3}$/.test(url.hostname)) {
    throw failure(400, "Plain HTTP MCP endpoints must use loopback");
  }
  return text(url.href, 2048, "endpoint");
}

function executable(value) {
  const command = text(value, 1024, "command");
  const bareName = /^[a-z0-9_][a-z0-9_.-]*$/i.test(command);
  if ((!bareName && !isAbsolute(command)) || command !== command.trim() || /["'`|&;<>]/.test(command)) {
    throw failure(400, "Expected one MCP executable and a separate argument list");
  }
  return command;
}

function argument(value) {
  const arg = text(value, 1024, "argument", true);
  const field = /^(?:--?([\w-]+)(?==|$)|([\w-]+)=)/.exec(arg);
  const key = (field?.[1] ?? field?.[2] ?? "").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  if (/^-H/.test(arg) ||
      /(?:^|[-_])(?:api[-_]?key|auth|authorization|bearer|cookie|credentials?|headers?|password|passwd|secret|token)$/.test(key) ||
      /^\s*(?:authorization|proxy-authorization|cookie)\s*:/i.test(arg)) {
    throw failure(400, "MCP arguments cannot include credentials or header options");
  }
  const url = /https?:\/\/(\S+)/i.exec(arg)?.[1];
  if (url && (url.split(/[/?#]/, 1)[0].includes("@") || /[?#\\]/.test(url))) {
    throw failure(400, "MCP arguments cannot include credential-bearing URLs");
  }
  return arg;
}

export function mcpVault(client) {
  const key = name => `mcp_${createHash("sha256").update(name).digest("hex")}`;
  async function change(name, value) {
    const id = key(name);
    const current = await client.get(id);
    if (value == null) {
      if (current.value != null) await client.delete(id, current.revision);
    } else await client.set(id, JSON.stringify(value), current.revision);
  }
  return { get: async name => JSON.parse((await client.get(key(name))).value || "null"), set: change, delete: name => change(name) };
}

const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const headerName = /^(?!(?:host|connection|transfer-encoding|content-length|cookie|mcp-session-id)$)[a-z0-9_-]{1,128}$/i;
function names(items = [], pattern = envName) {
  if (!Array.isArray(items) || items.length > 64 || items.some(key => typeof key !== "string" || !pattern.test(key)) ||
    new Set(items.map(key => pattern === headerName ? key.toLowerCase() : key)).size !== items.length) {
    throw failure(400, "Invalid MCP key list");
  }
  return Object.freeze([...items]);
}

function vaultList(items = []) {
  if (!Array.isArray(items) || items.length > 16) throw failure(400, "Invalid MCP vault list");
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!onlyKeys(item, ["name", "path"])) throw failure(400, "Invalid MCP vault entry");
    const vaultPath = text(item.path, 2048, "vault path").trim();
    if (!isAbsolute(vaultPath)) throw failure(400, "Vault path must be absolute");
    if (seen.has(vaultPath)) continue;
    seen.add(vaultPath);
    const name = item.name === undefined ? (basename(vaultPath) || vaultPath) : text(item.name, 128, "vault name").trim();
    result.push(Object.freeze({ name, path: vaultPath }));
  }
  return Object.freeze(result);
}

function configOf(id, value) {
  const common = ["id", "name", "enabled", "transport", "approvalPolicy"];
  const transport = value?.transport;
  const keys = id === obsidianId ? [...common, "builtIn", "builtinKind", "vaults"] :
    transport === "stdio" ? [...common, "command", "args", "cwd", "envKeys", "envPassthrough"] :
    transport === "http" ? [...common, "url", "headerKeys", "authMode"] : [];
  if (!keys.length || !onlyKeys(value, keys) || (Object.hasOwn(value, "id") && value.id !== id) ||
      typeof value.enabled !== "boolean") {
    throw failure(400, "Invalid MCP server configuration");
  }
  const config = { id, name: text(value.name, 128, "name").trim(), enabled: value.enabled, transport };
  config.approvalPolicy = value.approvalPolicy ?? "follow";
  if (!["follow", "auto", "ask"].includes(config.approvalPolicy)) throw failure(400, "Invalid MCP policy");
  if (id === obsidianId && transport !== "builtin") throw failure(400, "Reserved server");
  if (transport === "stdio") {
    config.command = executable(value.command);
    if (!Array.isArray(value.args) || value.args.length > 32) throw failure(400, "Invalid MCP argument list");
    config.args = Object.freeze(Array.from(value.args, argument));
    config.envKeys = names(value.envKeys);
    config.envPassthrough = names(value.envPassthrough);
    if (value.cwd !== undefined) config.cwd = text(value.cwd, 2048, "cwd");
  } else if (transport === "http") {
    config.url = endpoint(value.url);
    config.authMode = value.authMode ?? "none";
    if (!["none", "headers", "oauth"].includes(config.authMode)) throw failure(400, "Invalid MCP auth");
    config.headerKeys = names(value.headerKeys, headerName);
  } else {
    Object.assign(config, obsidian, { enabled: value.enabled, vaults: vaultList(value.vaults) });
  }
  if (Buffer.byteLength(JSON.stringify(config)) > maxConfigBytes) throw failure(400, "MCP configuration is too large");
  return Object.freeze(config);
}

function inspect(path) {
  try { return lstatSync(path); }
  catch (cause) { if (cause.code !== "ENOENT") throw cause; }
}

function readCatalog(path) {
  const records = new Map();
  try {
    const before = inspect(path);
    if (!before) return records;
    if (!before.isFile() || before.nlink !== 1 || before.size > maxStoreBytes) throw new Error();
    const file = openSync(path, readFlags);
    let data;
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
          stat.size > maxStoreBytes) throw new Error();
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(file, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length !== stat.size) throw new Error();
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
    } finally {
      closeSync(file);
    }
    if (!onlyKeys(data, ["version", "servers"]) || ![1, 2].includes(data.version) ||
        !Array.isArray(data.servers) || data.servers.length > maxServers) throw new Error();
    for (const record of data.servers) {
      const id = record?.config?.id;
      if (id === legacyDriveId) continue;
      if (!onlyKeys(record, ["config", "revision"]) || typeof id !== "string" || !idPattern.test(id) ||
          records.has(id) || typeof record.revision !== "string" || !revisionPattern.test(record.revision)) throw new Error();
      records.set(id, { config: configOf(id, record.config), revision: record.revision });
    }
    return records;
  } catch {
    throw failure(500, "Unable to read MCP server settings");
  }
}

/** createClient is a synchronous factory for a lazy client with close(). */
export function createMcpServers(userData, { createClient, vault, workspaceBridge, openExternal } = {}) {
  if (typeof userData !== "string" || !isAbsolute(userData)) throw new Error("Expected an absolute user data directory");
  if (typeof createClient !== "function") throw new Error("Expected an MCP client factory");
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const directory = join(realpathSync(userData), "v2");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const originalDirectory = lstatSync(directory);
  if (!originalDirectory.isDirectory()) throw failure(500, "Invalid MCP settings directory");
  const path = join(directory, "mcp-servers.json");
  const catalog = readCatalog(path);
  let records = new Map([[obsidianId, { config: configOf(obsidianId, obsidian), revision: randomUUID() }], ...catalog]);
  const clients = new Map();
  const pendingDisposals = new Set();
  let closed = false;
  let closing;

  function dispose(id) {
    const connection = clients.get(id);
    clients.delete(id);
    if (!connection) return;
    let task;
    try { task = Promise.resolve(connection.close()); }
    catch { return; }
    const settled = task.catch(() => {});
    pendingDisposals.add(settled);
    void settled.then(() => pendingDisposals.delete(settled));
  }

  function save(next, id) {
    const staging = join(directory, `.mcp-servers-${randomUUID()}.tmp`);
    let staged = false;
    try {
      const currentDirectory = lstatSync(directory);
      if (!currentDirectory.isDirectory() || currentDirectory.dev !== originalDirectory.dev ||
          currentDirectory.ino !== originalDirectory.ino) throw new Error();
      const file = openSync(staging, "wx", 0o600);
      staged = true;
      try {
        writeFileSync(file, `${JSON.stringify({ version: 2, servers: [...next.values()] })}\n`);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(staging, path);
      staged = false;
    } catch {
      throw failure(500, "Unable to save MCP server settings");
    } finally {
      if (staged) {
        try { unlinkSync(staging); } catch {}
      }
    }
    records = next;
    dispose(id);
  }

  const configured = () => [...records.values()].map(({ config }) => config);
  const runtime = new Map();
  const schemas = join(directory, "mcp-schemas");
  function cache(id, tools) {
    if (!tools && !inspect(schemas)) return;
    mkdirSync(schemas, { recursive: true, mode: 0o700 });
    if (!lstatSync(schemas).isDirectory()) throw failure(500, "Invalid MCP schema directory");
    const target = join(schemas, `${id}.json`);
    if (!tools) {
      if (inspect(target)) unlinkSync(target);
      return;
    }
    const staging = join(schemas, `${randomUUID()}.tmp`);
    try {
      writeFileSync(staging, JSON.stringify({ revision: records.get(id).revision, tools }), { flag: "wx", mode: 0o600 });
      renameSync(staging, target);
    } finally { if (inspect(staging)) unlinkSync(staging); }
  }
  const usesOAuth = config => config?.transport === "http" && config?.authMode === "oauth";
  const oauth = createMcpOAuth({ vault, openExternal, onSuccess: id => { void connect(id); },
    onFailure: id => { if (runtime.has(id)) runtime.get(id).lastError = "OAuth authorization failed"; } });
  function initial(config) {
    return { config, tools: [], startupMs: null, lastError: null, updatedAt: Date.now(),
      status: !config.enabled
        ? "disabled"
        : config.transport === "builtin" && !config.vaults?.length
          ? "needs_setup"
          : usesOAuth(config)
            ? "auth_required"
            : "starting" };
  }
  for (const config of configured()) runtime.set(config.id, initial(config));

  async function snapshot(state, memory = false) {
    const { config, status, startupMs, lastError, updatedAt, tools } = state;
    return { config, status, startupMs, lastError, updatedAt, toolCount: tools.length,
      fullSchemaTokens: tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0),
      authenticated: !!state.authenticated, hasCustomOAuthSecret: false,
      needsAuth: status === "auth_required", needsSetup: status === "needs_setup",
      memoryBytes: memory ? await sampleMemoryBytes(clients.get(config.id)?.pid?.()) : null };
  }

  const ready = () => [...runtime.values()].filter(state => state.status === "ready" && state.tools.length);
  function promptContext() {
    const lines = ready().map(({ config, tools }) =>
      `- ${config.id} (${JSON.stringify(config.name)}): ${tools.map(t => JSON.stringify(t.name)).join(", ")}`);
    return lines.length ? ["Available MCP servers (use mcp_describe_tool before mcp_call_tool):", ...lines].join("\n") : "";
  }
  function selectedContext(ids = []) {
    if (!Array.isArray(ids) || !ids.length) return "";
    const maxBytes = 48_000;
    let usedBytes = 0;
    const sections = [];
    const missing = [];
    for (const id of ids) {
      const state = runtime.get(id);
      if (!state || state.status !== "ready" || !state.tools.length) {
        missing.push(state?.config.name ?? id);
        continue;
      }
      const header = `Server ${JSON.stringify(state.config.name)} (serverId: ${JSON.stringify(id)}):`;
      const toolLines = [header];
      let truncated = false;
      for (const tool of state.tools) {
        const line = `- ${JSON.stringify(tool.name)}: ${JSON.stringify(tool.description ?? "")} | inputSchema: ${JSON.stringify(tool.inputSchema ?? {})}`;
        const size = Buffer.byteLength(line);
        if (usedBytes + size > maxBytes) {
          truncated = true;
          break;
        }
        usedBytes += size;
        toolLines.push(line);
      }
      if (truncated) toolLines.push("(Additional tools omitted from preload; call mcp_describe_tool for their schemas.)");
      sections.push(toolLines.join("\n"));
    }
    const parts = [];
    if (sections.length) {
      parts.push("The user explicitly requested using these MCP server(s) for this turn. Prioritize their tools and call mcp_call_tool directly using the preloaded schemas below (other workspace tools remain available):");
      parts.push(...sections);
    }
    if (missing.length) {
      parts.push(`Explicitly requested MCP server(s) are currently unavailable (names are data): ${JSON.stringify(missing)}. Explain this limitation if needed.`);
    }
    return parts.join("\n");
  }
  async function values(keys, prefix) {
    return Object.fromEntries(await Promise.all(keys.map(async key => {
      const value = await vault.get(`${prefix}:${key}`);
      if (value == null) throw new Error("Missing MCP credential");
      return [key, value];
    })));
  }

  async function connect(id) {
    const config = records.get(id)?.config;
    if (closed || !config) return;
    const state = initial(config);
    runtime.set(id, state);
    dispose(id);
    const started = Date.now();
    const active = () => !closed && runtime.get(id) === state;
    function fail(error) {
      if (!active()) return;
      const auth = error.code === "MCP_AUTH_REQUIRED";
      const setup = error.code === "MCP_SETUP_REQUIRED";
      Object.assign(state, { status: setup ? "needs_setup" : auth ? "auth_required" : "failed", authenticated: false, tools: [],
        challenge: error.wwwAuthenticate, updatedAt: Date.now(),
        lastError: (auth || setup) ? null : /^MCP /.test(error.message) ? error.message.slice(0, 1100) : "MCP connection failed" });
      dispose(id);
    }
    try {
      cache(id);
      if (!config.enabled) return state;
      if (id === obsidianId && !config.vaults?.length) return state;
      const getAccessToken = () => oauth.token(config);
      if (usesOAuth(config)) {
        await getAccessToken();
        state.authenticated = true;
      }
      const env = config.envKeys?.length ? await values(config.envKeys, `mcp:env:${id}`) : {};
      if (!active()) return state;
      const resolveHeaders = async () => {
        if (!active()) throw new Error("MCP connection replaced");
        if (config.authMode === "oauth") return { Authorization: `Bearer ${await getAccessToken()}` };
        if (config.authMode === "headers") return values(config.headerKeys, `mcp:hdr:${id}`);
        return {};
      };
      const client = id === obsidianId ? createObsidianMcp({ vaults: config.vaults }) :
        createClient({ ...config, env, resolveHeaders, onDisconnect: fail });
      clients.set(id, client);
      const list = await client.listTools();
      if (active() && clients.get(id) === client) {
        state.tools = list.map(tool => ({ ...tool, readOnly: tool.annotations?.readOnlyHint === true,
          estimatedTokens: tool.estimatedTokens ?? Math.ceil(Buffer.byteLength(JSON.stringify(tool)) / 4) }));
        cache(id, state.tools);
        Object.assign(state, { status: "ready", startupMs: Date.now() - started, updatedAt: Date.now() });
      }
    } catch (error) { fail(error); }
    return state;
  }

  async function mutate(id, body) {
    const previous = records.get(id)?.config;
    if (!previous && records.size >= maxServers) throw failure(409, "The MCP server limit was reached");
    const changes = new Map();
    const next = new Map(records);
    let config;
    if (body !== undefined) {
      if (!object(body)) throw failure(400, "Invalid MCP configuration");
      const { envUpdates, headerUpdates, ...input } = body;
      for (const [field, prefix, updates, allowed, pattern] of [
        ["envKeys", "env", envUpdates, input.transport === "stdio", envName],
        ["headerKeys", "hdr", headerUpdates, input.transport === "http" && input.authMode === "headers", headerName],
      ]) {
        if (updates !== undefined && (!allowed || !object(updates))) throw failure(400, "Invalid MCP secrets");
        if (!allowed) continue;
        const keys = new Set(previous?.[field] ?? []);
        for (const key of names(Object.keys(updates ?? {}), pattern)) {
          const value = updates[key];
          if (value === null) keys.delete(key);
          else {
            text(value, 8192, "secret", true);
            keys.add(key);
            changes.set(`mcp:${prefix}:${id}:${key}`, value);
          }
        }
        input[field] = [...keys];
      }
      if (input.transport === "http" && input.authMode !== "headers") input.headerKeys = [];
      config = configOf(id, input);
      next.set(id, { config, revision: randomUUID() });
    } else next.delete(id);
    for (const [field, prefix] of [["envKeys", "env"], ["headerKeys", "hdr"]]) {
      for (const key of previous?.[field] ?? []) {
        if (!config?.[field]?.includes(key)) changes.set(`mcp:${prefix}:${id}:${key}`, null);
      }
    }
    if (usesOAuth(previous) && (!usesOAuth(config) || previous.url !== config.url)) changes.set(tokenKey(id), null);
    oauth.cancel(id);
    const rollback = [];
    const write = (key, value) => value == null ? vault.delete(key) : vault.set(key, value);
    try {
      for (const [key, value] of changes) {
        const old = await vault.get(key);
        await write(key, value);
        rollback.push([key, old]);
      }
      save(next, id);
    } catch (error) {
      for (const [key, value] of rollback.reverse()) await write(key, value);
      throw error;
    }
    if (!config) { runtime.delete(id); cache(id); }
    else void connect(id);
  }

  async function importServers(body) {
    let servers;
    try { servers = (body?.json ? JSON.parse(body.json) : body)?.mcpServers; } catch {}
    if (!object(servers)) throw failure(400, "Invalid mcpServers");
    const imported = [], skipped = [];
    for (const [name, spec] of Object.entries(servers)) {
      const id = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      if (records.has(id)) { skipped.push({ name, reason: "duplicate" }); continue; }
      try {
        if (!idPattern.test(id) || !object(spec)) throw failure(400, "Invalid MCP server");
        const url = spec.url ?? spec.serverUrl;
        await mutate(id, { name, enabled: spec.disabled !== true && spec.enabled !== false, ...(url ?
          { transport: "http", url, authMode: spec.headers ? "headers" : "none", headerUpdates: spec.headers } :
          { transport: "stdio", command: spec.command, args: spec.args ?? [], cwd: spec.cwd,
            envUpdates: spec.env, envPassthrough: spec.envPassthrough }) });
        imported.push(id);
      } catch (error) { skipped.push({ name, reason: error.status === 400 ? "invalid" : "unavailable" }); }
    }
    return { imported, skipped };
  }

  async function handle({ method, pathname, body, searchParams }) {
    if (closed) throw failure(503, "MCP server settings are closed");
    const ok = body => ({ status: 200, body });
    if (pathname === "/v1/mcp/import" && method === "POST") return ok(await importServers(body));
    if (pathname === obsidianVaultsRoute) {
      if (method !== "GET") throw failure(405, "Unsupported MCP server operation");
      return ok({ candidates: discoverObsidianVaults() });
    }
    if (pathname === collection) {
      if (method !== "GET") throw failure(405, "Unsupported MCP server operation");
      const servers = await Promise.all([...runtime.values()].map(state => snapshot(state, searchParams?.get("includeMemory") === "1")));
      const lazyIndexTokens = Math.ceil(Buffer.byteLength(promptContext()) / 4);
      const fullSchemaTokens = servers.reduce((sum, item) => sum + item.fullSchemaTokens, 0);
      return ok({ servers, summary: { lazyIndexTokens, fullSchemaTokens, savedTokens: Math.max(0, fullSchemaTokens - lazyIndexTokens) } });
    }
    const [id, ...rest] = pathname.slice(collection.length + 1).split("/");
    const action = rest.join("/");
    if (!idPattern.test(id) || (rest.length && !["tools", "reconnect", "auth/start", "auth/logout"].includes(action))) {
      throw failure(400, "Invalid MCP server ID");
    }
    if (!action && method === "PUT") {
      if (!object(body)) throw failure(400, "Invalid configuration");
      await mutate(id, body);
      return ok(await snapshot(runtime.get(id)));
    }
    const state = runtime.get(id);
    if (!state) throw failure(404, "Unknown MCP server");
    if (!action && method === "DELETE") {
      if (id === obsidianId) throw failure(403, "Built-in MCP server");
      await mutate(id);
      return { status: 204 };
    }
    if (method === "GET" && action === "tools") return ok({ tools: state.tools });
    if (method === "POST") {
      if (action === "reconnect") return ok(await snapshot(await connect(id), true));
      if (!usesOAuth(state.config)) throw failure(400, "Select OAuth first");
      if (action === "auth/start") {
        try { return ok(await oauth.start(state.config, state.challenge)); }
        catch (error) {
          state.lastError = error.message;
          return { status: 400, body: { error: error.message } };
        }
      }
      if (action === "auth/logout") {
        await oauth.logout(id);
        return ok(await snapshot(await connect(id)));
      }
    }
    throw failure(405, "Unsupported MCP server operation");
  }

  let writes = Promise.resolve();
  return {
    configured, ready, promptContext, selectedContext, directory,
    startBackground: () => Promise.all(configured().map(config => connect(config.id))),
    revision(id) {
      const record = records.get(id);
      if (record) return createHash("sha256").update(JSON.stringify(record)).digest("hex");
    },
    client: id => clients.get(id),
    async call(id, name, args, context) {
      const client = clients.get(id);
      try { return await client.callTool(name, args, context); }
      catch (error) {
        if (error.code === "MCP_AUTH_REQUIRED" && client === clients.get(id)) {
          dispose(id);
          runtime.set(id, initial(records.get(id).config));
        }
        throw error;
      }
    },
    close() {
      if (closed) return closing;
      closed = true;
      oauth.close();
      for (const id of clients.keys()) dispose(id);
      closing = Promise.all(pendingDisposals).then(() => undefined);
      return closing;
    },
    route(request) {
      const { pathname, method } = request;
      if (pathname !== "/v1/mcp/import" && pathname !== obsidianVaultsRoute && pathname !== collection && !pathname.startsWith(`${collection}/`)) return;
      if (method === "GET") return handle(request);
      const task = writes.then(() => handle(request));
      writes = task.catch(() => {});
      return task;
    },
  };
}

function sampleMemoryBytes(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === "win32") return null;
  return new Promise(resolve => execFile("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 1000 },
    (error, stdout) => resolve(error ? null : Number(stdout.trim()) * 1024 || null)));
}
