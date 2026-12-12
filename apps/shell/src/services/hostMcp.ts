import type { McpPort, McpServerConfig } from "../shared/uiPort";
import { hostResult, type HostRequest } from "./hostHttp";

const collection = "/v1/mcp/servers";

function serverRoute(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid MCP server ID");
  return `${collection}/${encodeURIComponent(id)}`;
}

export function createHostMcp(request: HostRequest): McpPort {
  return {
    async list() {
      const { servers } = await hostResult(request<{ servers: McpServerConfig[] }>("GET", collection));
      if (!Array.isArray(servers)) throw new Error("Invalid MCP server list");
      return servers;
    },
    async save(config) {
      const { id, name, enabled, transport } = config;
      const endpoint = config.transport === "stdio" ? { command: config.command, args: config.args } : { url: config.url };
      await request("PUT", serverRoute(id), { id, name, enabled, transport, ...endpoint });
    },
    async remove(id) {
      await request("DELETE", serverRoute(id));
    },
  };
}
