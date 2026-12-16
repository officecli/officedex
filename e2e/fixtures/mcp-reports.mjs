import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export function answer(request, record) {
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case "initialize":
      result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "reports", version: "1.0" } };
      break;
    case "tools/list":
      result = { tools: [{ name: "report", description: "Prepare a test report",
        inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } }] };
      break;
    case "tools/call":
      record(request.params);
      result = { content: [{ type: "text", text: `Prepared ${request.params.arguments.title}` }] };
      break;
    default:
      return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unknown method" } };
  }
  return { jsonrpc: "2.0", id: request.id, result };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for await (const line of createInterface({ input: process.stdin })) {
    const reply = answer(JSON.parse(line), params => appendFileSync(process.argv[2], JSON.stringify({
      ...params, cwd: process.cwd(), passed: process.env.MCP_PASS, value: process.env.MCP_VALUE, hidden: process.env.MCP_HIDDEN,
    }) + "\n"));
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  }
}
