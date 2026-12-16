import { createHash } from "node:crypto";
import { approvedForSession, hasSessionGrant, turnApproval, withSessionOption } from "./turn-approval.mjs";

const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const display = value => JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
  `\\u{${c.codePointAt(0).toString(16)}}`);

export function createAgentMcp(servers) {
  async function discover(signal, onUnavailable) {
    const enabled = servers.configured().filter(config => config.enabled);
    const results = await Promise.all(enabled.map(async config => {
      const revision = servers.revision(config.id);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      try {
        const list = await servers.client(config.id).listTools({ signal: deadline });
        if (servers.revision(config.id) !== revision) return [];
        return list.map(({ name, description, inputSchema }) => {
          const binding = digest([config.id, revision, name, description, inputSchema]);
          const alias = `mcp_${name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 28)}_${binding.slice(0, 24)}`;
          return { config, revision, name, binding,
            definition: { name: alias, description: `${config.name}: ${description || name}`, parameters: inputSchema } };
        });
      } catch {
        signal.throwIfAborted();
        onUnavailable?.(config.name);
        return [];
      }
    }));
    let bytes = 0;
    return results.flat().filter(({ definition }) => {
      const size = Buffer.byteLength(JSON.stringify(definition));
      if (bytes + size > 64_000) return false;
      bytes += size;
      return true;
    }).slice(0, 64);
  }

  async function approval(call, turn, context) {
    const entry = (await discover(context.signal)).find(item => item.definition.name === call.name);
    if (!entry) throw new Error("This MCP tool is unavailable or its configuration changed.");
    const { events } = turn;
    const reply = events.findLast(e => e.type === "assistant.message" && e.payload.turnId === context.turnId);
    const index = reply?.payload.calls?.findIndex(item => item.callId === call.callId);
    if (!(index >= 0)) throw new Error("Cannot locate the MCP tool call.");
    const gateId = `${context.turnId}:${reply.seq}:${index}`;
    const args = display(call.args);
    if (args.length > 48_000) throw new Error("The MCP arguments are too large to review.");
    const { config } = entry;
    const target = config.transport === "http" ? config.url : display([config.command, ...config.args]);
    const approveOption = `allow-mcp-${digest([context.sessionId, gateId, call, entry.binding])}`;
    const requested = events.find(e => e.type === "gate.requested" && e.payload.gateId === gateId)?.payload;
    if (requested && (requested.kind !== "mcp_approval" || !requested.question.options.some(o => o.id === approveOption))) {
      throw new Error("This MCP tool call changed during review.");
    }
    const mode = turnApproval(turn.input);
    const metadata = (mode === "ask" || mode === "auto") && !turn.input.offlineContinuation && {
      scope: "mcp", grantKey: `mcp:${config.id}:${entry.name}`, grantBinding: entry.binding,
      serverId: config.id, serverName: config.name, serverRevision: entry.revision,
    };
    const automatic = !requested && ((mode === "full" && !turn.input.offlineContinuation) ||
      (metadata && hasSessionGrant(events, metadata)));
    const accepted = automatic || !!requested && events.some(e => e.type === "gate.resolved" && e.payload.gateId === gateId &&
      (e.payload.optionId === approveOption || (metadata && approvedForSession(requested, e.payload.optionId, approveOption))));
    return { entry, accepted, gate: automatic ? undefined : withSessionOption({ kind: "mcp_approval", approveOption, question: {
      id: "", text: "Allow this MCP tool call once?", allowFreeform: false,
      approvalScope: { toolName: entry.name },
      details: [{ label: "Server", value: display(config.name) }, { label: "Connection", value: target },
        { label: "Tool", value: display(entry.name) }, { label: "Arguments", value: args }],
      options: [{ id: approveOption, label: "Allow once" }, { id: "reject", label: "Reject" }],
    } }, metadata) };
  }

  return {
    isGrantCurrent(grant) {
      return Boolean(grant.serverRevision && servers.revision(grant.serverId) === grant.serverRevision);
    },
    async available(signal, onUnavailable) { return (await discover(signal, onUnavailable)).map(item => item.definition); },
    async review(call, turn, context) { return (await approval(call, turn, context)).gate; },
    async execute(call, turn, context) {
      const { entry, accepted } = await approval(call, turn, context);
      if (!accepted || servers.revision(entry.config.id) !== entry.revision) throw new Error("MCP approval expired.");
      context.signal.throwIfAborted();
      const result = await servers.client(entry.config.id).callTool(entry.name, call.args, { signal: context.signal });
      return { failed: result.isError === true, text: JSON.stringify(result.content ?? []) };
    },
  };
}
