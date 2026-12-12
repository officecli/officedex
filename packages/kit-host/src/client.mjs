import { spawn } from "node:child_process";
import { decoder, jsonFrame, STREAM_LIMIT, streamHeader } from "./frames.mjs";

const reserved = new Set("id op workdir workingdirectory modocpath cachedir cachepath contentpath directory workingrevision savedrevision dirty revision".split(" "));
const readOps = new Set(["font-read", "open-media-read"]);

function streamId(value) {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
    throw new Error("invalid stream id");
  }
  return BigInt(value);
}

export class KitClient {
  #child;
  #output;
  #timeout;
  #ready = Promise.withResolvers();
  #closed;
  #handshake;
  #timer;
  #killTimer;
  #forceKillMs;
  #tail = Promise.resolve();
  #active;
  #failure;
  #sequence = 0;

  static launch(binary, workDir, options) {
    const stdio = Array(process.platform === "win32" ? 5 : 4).fill("pipe");
    return new KitClient(spawn(binary, ["serve", "--work", workDir], { stdio, windowsHide: true }), options);
  }

  constructor(child, { timeoutMs = 60000, forceKillMs = 1500 } = {}) {
    this.#child = child;
    this.#closed = new Promise(resolve => child.once("close", () => {
      clearTimeout(this.#killTimer);
      resolve();
    }));
    this.#timeout = timeoutMs;
    this.#forceKillMs = forceKillMs;
    this.#output = child.stdio[3];
    const input = child.stdio[4] ?? this.#output;
    const bind = (pipe, parse) => {
      pipe.on("data", chunk => {
        if (this.#failure) return;
        try { parse(chunk); } catch (error) { this.#fail(error); }
      });
      pipe.on("end", () => this.close());
    };
    this.#arm();
    this.ready.catch(() => {});
    for (const pipe of new Set(child.stdio.filter(Boolean))) pipe.on("error", error => this.#fail(error));
    child.once("error", error => this.#fail(error));
    child.once("exit", (code, signal) => this.#fail(new Error(`kit exited (${signal ?? code})`)));
    child.stderr.resume();
    bind(child.stdout, decoder(false, msg => this.#message(msg)));
    bind(input, decoder(true, (id, bytes) => {
      const active = this.#active;
      if (!active || !readOps.has(active.op) || active.binary) throw new Error("unexpected binary frame");
      active.binary = { id, bytes };
      this.#finish();
    }));
  }

  get ready() { return this.#ready.promise; }
  get failed() { return Boolean(this.#failure); }

  #arm() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#fail(new Error("kit timed out")), this.#timeout);
  }

  #fail(error) {
    if (this.#failure) return;
    this.#failure = error;
    clearTimeout(this.#timer);
    this.#ready.reject(error);
    this.#active?.reject(Object.assign(new Error(error.message, { cause: error }), { unknown: true }));
    this.#active = undefined;
    this.#child.kill();
    for (const pipe of this.#child.stdio) pipe?.destroy();
    // Escalate to SIGKILL if a wedged Kit child ignores SIGTERM so `#connect()` can
    // safely launch a replacement Kit on the same workDir without hanging indefinitely.
    if (
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      Number.isFinite(this.#forceKillMs) &&
      this.#forceKillMs >= 0
    ) {
      this.#killTimer = setTimeout(() => {
        if (this.#child.exitCode === null && this.#child.signalCode === null) {
          try { this.#child.kill("SIGKILL"); } catch {}
        }
      }, this.#forceKillMs);
      this.#killTimer.unref?.();
    }
  }

  close() {
    this.#fail(new Error("kit closed"));
    return this.#closed;
  }

  #message(msg) {
    if (!this.#handshake) {
      if (msg?.ready !== true || msg.protocolVersion !== "5" || "id" in msg) throw new Error("invalid kit ready");
      this.#handshake = true;
      clearTimeout(this.#timer);
      this.#ready.resolve(msg);
      return;
    }
    const active = this.#active;
    if (!active || active.id !== msg?.id || typeof msg.ok !== "boolean" || active.reply) throw new Error("unexpected kit response");
    if (!msg.ok) {
      if (active.binary) throw new Error("unmatched binary frame");
      active.reject(Object.assign(new Error(msg.error), { code: msg.code, response: msg }));
      this.#active = undefined;
      clearTimeout(this.#timer);
      return;
    }
    active.reply = msg;
    this.#finish();
  }

  #finish() {
    const active = this.#active;
    if (!active.reply) return;
    if (readOps.has(active.op)) {
      const id = streamId(active.reply.stream);
      const length = active.reply.length;
      if (!Number.isSafeInteger(length) || length < 0 || length > STREAM_LIMIT) throw new Error("invalid binary length");
      if (!active.binary) return;
      if (active.binary.id !== id || active.binary.bytes.length !== length) throw new Error("binary frame mismatch");
      active.reply.bytes = active.binary.bytes;
    }
    clearTimeout(this.#timer);
    this.#active = undefined;
    active.resolve(active.reply);
  }

  // Serialize logical transactions, including the full begin/write/finish sequence.
  #enqueue(fn) {
    const result = this.#tail.then(async () => {
      await this.ready;
      if (this.#failure) throw this.#failure;
      return fn();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  #send(op, fields) {
    if (this.#failure) throw this.#failure;
    if (Object.keys(fields).some(key => reserved.has(key.toLowerCase()))) throw new Error("reserved request field");
    const id = String(++this.#sequence);
    const frame = jsonFrame({ ...fields, id, op });
    const pending = Promise.withResolvers();
    this.#active = { ...pending, id, op };
    this.#arm();
    this.#child.stdin.write(frame);
    return pending.promise;
  }

  request(op, fields = {}) { return this.#enqueue(() => this.#send(op, fields)); }

  store({ documentId, extension, kind }, bytes) {
    return this.#enqueue(async () => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > STREAM_LIMIT) throw new Error("invalid media payload");
      const { stream } = await this.#send("begin-media-write", { documentId, extension, kind });
      const header = streamHeader(streamId(stream), bytes.byteLength);
      this.#output.write(header);
      this.#output.write(bytes);
      return this.#send("finish-media-write", { documentId, stream });
    });
  }
}
