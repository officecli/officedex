import { createInterface } from "node:readline";

const tools = [
  { name: "echo", description: "Echo fixture text",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "read_stats", description: "Read this process's successful echo count",
    inputSchema: { type: "object", properties: {} } },
];
let echoes = 0;
const textResult = text => ({ content: [{ type: "text", text }] });
const reply = (id, body) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try { request = JSON.parse(line); } catch {
    reply(null, { error: { code: -32700, message: "Parse error" } });
    continue;
  }
  if (request?.id === undefined) continue;
  const { id, method, params } = request;
  if (method === "initialize") {
    reply(id, { result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "officedex-fixture", version: "1.0.0" } } });
  } else if (method === "ping") reply(id, { result: {} });
  else if (method === "tools/list") reply(id, { result: { tools } });
  else if (method === "tools/call" && params?.name === "read_stats") {
    reply(id, { result: textResult(JSON.stringify({ echoes })) });
  } else if (method === "tools/call" && params?.name === "echo" && typeof params.arguments?.text === "string") {
    echoes++;
    reply(id, { result: textResult(params.arguments.text) });
  } else {
    reply(id, { error: method === "tools/call" ? { code: -32602, message: "Invalid tool or arguments" }
      : { code: -32601, message: "Unknown method" } });
  }
}
