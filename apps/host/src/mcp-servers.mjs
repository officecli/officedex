import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const collection = "/v1/mcp/servers";
const maxServers = 32;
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

function configOf(id, value) {
  const common = ["id", "name", "enabled", "transport"];
  const transport = value?.transport;
  const keys = transport === "stdio" ? [...common, "command", "args"] :
    transport === "http" ? [...common, "url"] : [];
  if (!keys.length || !onlyKeys(value, keys) || (Object.hasOwn(value, "id") && value.id !== id) ||
      typeof value.enabled !== "boolean") {
    throw failure(400, "Invalid MCP server configuration");
  }
  const config = { id, name: text(value.name, 128, "name").trim(), enabled: value.enabled, transport };
  if (transport === "stdio") {
    config.command = executable(value.command);
    if (!Array.isArray(value.args) || value.args.length > 32) throw failure(400, "Invalid MCP argument list");
    config.args = Object.freeze(Array.from(value.args, argument));
  } else {
    config.url = endpoint(value.url);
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
    if (!onlyKeys(data, ["version", "servers"]) || data.version !== 1 ||
        !Array.isArray(data.servers) || data.servers.length > maxServers) throw new Error();
    for (const record of data.servers) {
      const id = record?.config?.id;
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
export function createMcpServers(userData, { createClient } = {}) {
  if (typeof userData !== "string" || !isAbsolute(userData)) throw new Error("Expected an absolute user data directory");
  if (typeof createClient !== "function") throw new Error("Expected an MCP client factory");
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const directory = join(realpathSync(userData), "v2");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const originalDirectory = lstatSync(directory);
  if (!originalDirectory.isDirectory()) throw failure(500, "Invalid MCP settings directory");
  const path = join(directory, "mcp-servers.json");
  let records = readCatalog(path);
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
        writeFileSync(file, `${JSON.stringify({ version: 1, servers: [...next.values()] })}\n`);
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
  return {
    configured,
    revision(id) {
      const record = records.get(id);
      if (record) return createHash("sha256").update(JSON.stringify(record)).digest("hex");
    },
    client(id) {
      const config = records.get(id)?.config;
      if (closed || !config?.enabled) return;
      if (clients.has(id)) return clients.get(id);
      const connection = createClient(config);
      if (typeof connection?.close !== "function") throw new Error("Invalid MCP client");
      clients.set(id, connection);
      return connection;
    },
    close() {
      if (closed) return closing;
      closed = true;
      for (const id of clients.keys()) dispose(id);
      closing = Promise.all(pendingDisposals).then(() => undefined);
      return closing;
    },
    route({ method, pathname, body }) {
      const list = pathname === collection;
      if (!list && !pathname.startsWith(`${collection}/`)) return;
      if (closed) throw failure(503, "MCP server settings are closed");
      if (list) {
        if (method !== "GET") throw failure(405, "Unsupported MCP server operation");
        return { status: 200, body: { servers: configured() } };
      }
      const id = pathname.slice(collection.length + 1);
      if (!idPattern.test(id)) throw failure(400, "Invalid MCP server ID");
      if (method === "PUT") {
        const config = configOf(id, body);
        if (!records.has(id) && records.size >= maxServers) throw failure(409, "The MCP server limit was reached");
        const next = new Map(records).set(id, { config, revision: randomUUID() });
        save(next, id);
        return { status: 200, body: config };
      }
      if (method === "DELETE") {
        if (!records.has(id)) throw failure(404, "Unknown MCP server");
        const next = new Map(records);
        next.delete(id);
        save(next, id);
        return { status: 204 };
      }
      throw failure(405, "Unsupported MCP server operation");
    },
  };
}
