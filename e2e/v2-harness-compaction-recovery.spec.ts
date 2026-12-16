import { expect, test } from "@playwright/test";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEvent } from "../packages/contracts/src/session-events";
import type { AgentTask } from "../packages/contracts/src/uiPort";

const hostEntry = fileURLToPath(new URL(process.platform === "win32"
  ? "./fixtures/windows-project-host.mjs" : "../apps/host/main.mjs", import.meta.url));
const fixtureToken = "local-model-fixture";
const poll = { timeout: 10_000, intervals: [20, 50, 100, 200] };
const oldFact = "The migration codename is Juniper Ledger.";
// Three turns together exceed the fixture provider's 64k-token budget, while
// two turns alone fit. This makes the pending-write turn trigger compaction.
const oldPrompt = `Remember the initial background. ${"o".repeat(90_000)} OLD_CONTEXT_END`;
const recentPrompt = `Keep this recent reference verbatim. ${"r".repeat(90_000)} RECENT_CONTEXT_END`;
const writePrompt = `Write recovered.txt in this project. ${"w".repeat(90_000)} WRITE_CONTEXT_END`;
const followUp = "Confirm the recovered project conversation.";
const writeContent = "Juniper Ledger recovery confirmed.\n";
const fileContent = `SPILL_START\n${"0123456789\n".repeat(4_000)}SPILL_END\n`;

type ModelRequest = {
  messages: { role: string; content?: string; tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string } }[] }[];
  tools?: { function: { name: string } }[];
};

function localModel() {
  const requests: ModelRequest[] = [];
  let failure: Error | undefined;
  const server = createServer(async (request, response) => {
    try {
      expect(request.url).toBe("/v1/chat/completions");
      expect(request.headers.authorization === `Bearer ${fixtureToken}`).toBe(true);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body: ModelRequest = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      const prompt = body.messages.findLast(message => message.role === "user" &&
        !message.content?.startsWith("approve-"))?.content;
      const proposal = prompt?.startsWith(oldFact) ? {
        id: "fixture_read", name: "fs_read", args: { path: "source.txt" },
      } : prompt === writePrompt ? {
        id: "fixture_write", name: "fs_write", args: { path: "recovered.txt", content: writeContent },
      } : undefined;
      const returned = proposal && body.messages.some(message => message.tool_call_id === proposal.id);
      const toolCall = proposal && !returned;
      if (toolCall) expect(body.tools?.map(item => item.function.name)).toContain(proposal.name);
      const delta = toolCall ? { tool_calls: [{
        index: 0, id: proposal.id, type: "function",
        function: { name: proposal.name, arguments: JSON.stringify(proposal.args) },
      }] } : { content: prompt === followUp ? "Recovered context received." : "Fixture round complete." };
      response.writeHead(200, { "content-type": "text/event-stream" }).end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: toolCall ? "tool_calls" : "stop" }] })}\n\n` +
        "data: [DONE]\n\n",
      );
    } catch (error) {
      failure = error as Error;
      response.writeHead(500).end();
    }
  });
  return {
    server, requests,
    assertHealthy() { if (failure) throw failure; },
  };
}

function childHost(profile: string, cliHome: string, endpoint: string) {
  const token = randomBytes(32).toString("hex");
  const providerId = createHash("sha256").update(`openai\n${endpoint}`).digest("hex");
  const child = fork(hostEntry, [], {
    execArgv: ["--experimental-strip-types"],
    env: {
      PATH: process.env.PATH, OFFICEDEX_DEV_OFFICECLI_HOME: cliHome,
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  let port: number | undefined;
  let startError: Error | undefined;
  child.stderr?.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-8_000); });
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve([code, signal])));
  child.on("error", error => { startError = error; });
  child.on("message", (message: { type: string; id: string; method?: string; providerId?: string; port?: number }) => {
    if (message.type === "host:ready") port = message.port;
    if (message.type === "host:credential" && child.connected) {
      const ok = message.method === "get" && message.providerId === providerId;
      child.send({ type: "desktop:credential", id: message.id, ok, revision: 1, value: ok ? fixtureToken : null }, () => {});
    }
  });
  child.send({ type: "host:bootstrap", HOST_AUTH_TOKEN: token, userData: profile }, error => {
    if (error) startError = error;
  });
  const sockets = new Set<WebSocket>();
  return {
    async ready() {
      await expect.poll(() => {
        if (startError) throw startError;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Host failed to start\n${stderr}`);
        return port;
      }, poll).toBeGreaterThan(0);
    },
    async request<T = unknown>(method: string, route: string, status: number, body?: object): Promise<T> {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
      });
      const text = await response.text();
      expect(response.status, `${method} ${route}`).toBe(status);
      return JSON.parse(text);
    },
    subscribe(sessionId: string, afterSeq = 0) {
      const events: SessionEvent[] = [];
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, ["officedex", token]);
      const closed = new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
      let streamError: Error | undefined;
      sockets.add(socket);
      socket.addEventListener("error", () => { streamError = new Error("Host session stream failed"); });
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "session.subscribe", sessionId, afterSeq })),
        { once: true });
      socket.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.type === "session.event" && frame.sessionId === sessionId) events.push(frame.event);
      });
      socket.addEventListener("close", () => sockets.delete(socket), { once: true });
      return {
        get events() {
          if (streamError) throw streamError;
          return events;
        },
        closed,
      };
    },
    async crash() {
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await exited).toEqual([null, "SIGKILL"]);
    },
    async close() {
      for (const socket of sockets) socket.close();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}

test("P2-12 recovers a compacted session and its spilled result after a Host crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-compaction-"));
  const profile = join(root, "profile");
  const cliHome = join(root, "officecli");
  const { server, requests, assertHealthy } = localModel();
  const hosts: ReturnType<typeof childHost>[] = [];
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const start = async () => {
      const host = childHost(profile, cliHome, endpoint);
      hosts.push(host);
      await host.ready();
      return host;
    };
    const original = await start();
    await original.request("PUT", "/v1/models", 200, { type: "openai", model: "fixture", baseUrl: endpoint });
    const folders = await original.request<{ id: string; path: string; isDefault?: boolean }[]>("GET", "/v1/folders", 200);
    const folder = folders.find(item => item.isDefault)!;
    expect(folder.path).toBe(join(await realpath(profile), "workspace"));
    await writeFile(join(folder.path, "source.txt"), fileContent);
    const { id } = await original.request<{ id: string }>("POST", "/v1/sessions", 201,
      { title: "Compaction and recovery", folderId: folder.id });
    const route = `/v1/sessions/${id}`;
    const journal = join(profile, "v2", "sessions", id, "session.v1.jsonl");
    const projection = (host: typeof original) => host.request<AgentTask>("GET", route + "/projection", 200);
    const send = async (host: typeof original, messageId: string, text: string) => {
      const reply = await host.request("POST", route + "/turns", 202, { messageId, text });
      expect(reply).toMatchObject({ kind: "accepted" });
    };
    const completed = async (host: typeof original, messageId: string) => {
      await expect.poll(async () => {
        assertHealthy();
        const task = await projection(host);
        return task.messages.some(message => message.id === messageId) && !task.queued?.some(message => message.id === messageId)
          ? { outcome: task.outcome, status: task.status, error: task.error } : null;
      }, poll).toMatchObject({ status: "done", outcome: "completed" });
    };
    const stream = original.subscribe(id);
    await expect.poll(() => stream.events[0]?.type, poll).toBe("session.created");
    await send(original, "spill-input", `${oldFact} Read source.txt.`);
    await completed(original, "spill-input");
    const readResult = () => stream.events.find(event => event.type === "tool.result" && event.payload.callId === "fixture_read");
    await expect.poll(() => readResult()?.type, poll).toBe("tool.result");
    const spilled = readResult()!;
    expect(spilled.type).toBe("tool.result");
    const { text: summary, spill, callId } = spilled.payload;
    expect(spilled.payload.failed).not.toBe(true);
    const expectedSpill = JSON.stringify({ content: fileContent, bytes: Buffer.byteLength(fileContent) });
    expect(Buffer.byteLength(expectedSpill)).toBeGreaterThan(32 * 1024);
    expect(spill).toBe(`spill/${callId}.txt`);
    expect(summary).toContain("SPILL_START");
    expect(summary).not.toContain("SPILL_END");
    expect(summary).toContain("Tool result spilled");
    const spillFile = join(profile, "v2", "sessions", id, spill!);
    expect(await readFile(spillFile, "utf8")).toBe(expectedSpill);
    const observedRead = requests.find(request => request.messages.some(message => message.tool_call_id === callId))!;
    expect(observedRead.messages.find(message => message.tool_call_id === callId)?.content).toBe(summary);
    const replyIndex = observedRead.messages.findIndex(message => message.tool_call_id === callId);
    expect(observedRead.messages[replyIndex - 1].tool_calls).toMatchObject([{ id: callId, function: { name: "fs_read" } }]);

    for (const [messageId, text] of [["old", oldPrompt], ["recent", recentPrompt]]) {
      await send(original, messageId, text);
      await completed(original, messageId);
    }
    await send(original, "write", writePrompt);
    const waiting = () => projection(original);
    await expect.poll(async () => (await waiting()).status, poll).toBe("awaiting-review");
    const before = await waiting();
    const gate = before.question!;
    expect(gate).toMatchObject({ kind: "edit_review", text: "Write recovered.txt in this project?" });
    const optionId = gate.options.find(option => option.label === "Apply")!.id;
    expect(optionId).toMatch(/^approve-/);
    const gateEvent = () => stream.events.find(event => event.type === "gate.requested" && event.payload.gateId === gate.id);
    await expect.poll(() => gateEvent()?.seq, poll).toBeGreaterThan(0);
    const committedGate = gateEvent()!;
    const gateSeq = committedGate.seq;
    const compaction = stream.events.findLast(event => event.type === "compaction.applied")!;
    expect(compaction.type).toBe("compaction.applied");
    expect(compaction.payload.throughSeq).toBeGreaterThan(spilled.seq);
    expect(compaction.seq).toBeLessThan(gateSeq);
    expect(compaction.payload.summary).toContain(oldFact);
    const assertCompactedContext = ({ messages }: ModelRequest) => {
      expect(messages.find(message => message.role === "system")?.content).toContain("OfficeDex document assistant");
      expect(messages.some(message => message.role === "assistant" && message.content === compaction.payload.summary)).toBe(true);
      expect(messages.some(message => message.role === "user" && message.content === recentPrompt)).toBe(true);
      expect(messages.some(message => message.content?.includes("OLD_CONTEXT_END"))).toBe(false);
    };
    assertCompactedContext(requests.at(-1)!);
    const destination = join(folder.path, "recovered.txt");
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });

    await original.crash();
    await stream.closed;
    const committedJournal = await readFile(journal, "utf8");
    expect(committedJournal).not.toContain("SPILL_END");
    // Reproduce the incomplete last write a crash can leave behind.
    await appendFile(journal, '{"type":"assistant.message","payload":');
    const callsBeforeRestart = requests.length;
    const restarted = await start();
    const restored = await projection(restarted);
    expect(restored).toEqual(before);
    expect(restored.messages.some(message => message.text === oldPrompt)).toBe(true);
    expect(requests).toHaveLength(callsBeforeRestart);
    expect(await readFile(journal, "utf8")).toBe(committedJournal);
    expect(await readFile(spillFile, "utf8")).toBe(expectedSpill);
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });

    const replay = restarted.subscribe(id, gateSeq - 1);
    await expect.poll(() => replay.events[0], poll).toEqual(committedGate);
    await restarted.request("POST", `${route}/gates/${encodeURIComponent(gate.id)}/resolve`, 202,
      { messageId: "approve-recovered", optionId });
    await completed(restarted, "write");
    expect((await projection(restarted)).id).toBe(before.id);
    expect(await readFile(destination, "utf8")).toBe(writeContent);
    await expect.poll(() => replay.events.at(-1)?.type, poll).toBe("turn.end");
    expect(replay.events.map(event => event.seq)).toEqual(replay.events.map((_, index) => gateSeq + index));
    expect(replay.events.filter(event => event.type === "turn.resumed")).toMatchObject([{ payload: { turnId: before.id } }]);
    expect(replay.events.filter(event => event.type === "tool.call")).toMatchObject([{
      payload: { turnId: before.id, name: "fs_write", callId: "fixture_write" },
    }]);
    expect(replay.events.filter(event => event.type === "tool.result")).toMatchObject([{
      payload: { turnId: before.id, callId: "fixture_write" },
    }]);
    const resumedRequest = requests.at(-1)!;
    assertCompactedContext(resumedRequest);
    expect(resumedRequest.messages.some(message => message.tool_call_id === "fixture_write")).toBe(true);

    await send(restarted, "follow-up", followUp);
    await completed(restarted, "follow-up");
    expect((await projection(restarted)).messages.at(-1)?.text).toBe("Recovered context received.");
    assertCompactedContext(requests.at(-1)!);
  } finally {
    await Promise.all(hosts.map(host => host.close()));
    const closing = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closing;
    await rm(root, { recursive: true, force: true });
  }
});
