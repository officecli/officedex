import type { McpPort, McpList, McpSnapshot, McpTool } from "../shared/uiPort";
import { hostResult, type HostRequest } from "./hostHttp";

const collection = "/v1/mcp/servers";

function serverRoute(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid MCP server ID");
  return `${collection}/${encodeURIComponent(id)}`;
}

export function createHostMcp(request: HostRequest): McpPort {
  return {
    snapshot: memory => hostResult(request<McpList>("GET", collection + (memory ? "?includeMemory=1" : ""))),
    tools: async id => (await hostResult(request<{ tools: McpTool[] }>("GET", `${serverRoute(id)}/tools`))).tools,
    reconnect: id => hostResult(request<McpSnapshot>("POST", `${serverRoute(id)}/reconnect`)),
    authenticate: id => hostResult(request<{ status: "started"; authorizeUrl: string }>("POST", `${serverRoute(id)}/auth/start`)),
    logout: id => hostResult(request<McpSnapshot>("POST", `${serverRoute(id)}/auth/logout`)),
    importJson: json => hostResult(request<Awaited<ReturnType<McpPort["importJson"]>>>("POST", "/v1/mcp/import", { json })),
    async save(config) { await request("PUT", serverRoute(config.id), config); },
    async remove(id) {
      await request("DELETE", serverRoute(id));
    },
  };
}
