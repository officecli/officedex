import { createHash } from "node:crypto";
import { approvedForSession, hasSessionGrant, turnApproval, withSessionOption } from "./turn-approval.mjs";

const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const display = value => JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
  `\\u{${c.codePointAt(0).toString(16)}}`);

const definitions = ["mcp_describe_tool", "mcp_call_tool"].map((name, index) => ({
  name, description: index ? "Call an indexed MCP tool using its described arguments." : "Inspect an indexed MCP tool and its input schema.",
  parameters: { type: "object", required: ["serverId", "toolName"], additionalProperties: false,
    properties: { serverId: { type: "string" }, toolName: { type: "string" }, ...(index && { arguments: { type: "object" } }) } },
}));

export function createAgentMcp(servers) {
  async function approval(call, turn, context) {
    const state = servers.ready().find(item => item.config.id === call.args?.serverId);
    const tool = state?.tools.find(item => item.name === call.args.toolName);
    if (!tool || !definitions.some(item => item.name === call.name)) throw new Error("This MCP tool is unavailable or its configuration changed.");
    const { config } = state;
    const revision = servers.revision(config.id);
    const entry = { config, revision, name: tool.name, binding: digest([config.id, revision, tool]) };
    if (call.name === "mcp_describe_tool") return { entry, accepted: true, description: {
      serverId: config.id, serverName: config.name, toolName: tool.name, description: tool.description ?? "",
      inputSchema: tool.inputSchema, readOnly: !!tool.readOnly,
    } };
    const { events } = turn;
    const reply = events.findLast(e => e.type === "assistant.message" && e.payload.turnId === context.turnId);
    const index = reply?.payload.calls?.findIndex(item => item.callId === call.callId);
    if (!(index >= 0)) throw new Error("Cannot locate the MCP tool call.");
    const gateId = `${context.turnId}:${reply.seq}:${index}`;
    const args = display(call.args);
    if (args.length > 48_000) throw new Error("The MCP arguments are too large to review.");
    const target = config.transport === "builtin" ? config.name : config.transport === "http" ? config.url : display([config.command, ...config.args]);
    const approveOption = `allow-mcp-${digest([context.sessionId, gateId, call, entry.binding])}`;
    const requested = events.find(e => e.type === "gate.requested" && e.payload.gateId === gateId)?.payload;
    if (requested && (requested.kind !== "mcp_approval" || !requested.question.options.some(o => o.id === approveOption))) {
      throw new Error("This MCP tool call changed during review.");
    }
    const mode = turnApproval(turn.input);
    const policy = config.approvalPolicy ?? "follow";
    const offline = !!turn.input?.offlineContinuation;
    const metadata = (policy === "ask" || mode === "ask" || mode === "auto") && !offline && {
      scope: "mcp", grantKey: `mcp:${config.id}:${entry.name}`, grantBinding: entry.binding,
      serverId: config.id, serverName: config.name, serverRevision: entry.revision,
    };
    const automatic = !requested && !offline && (policy === "auto" || (policy === "follow" && mode === "full") ||
      (metadata && hasSessionGrant(events, metadata)));
    const accepted = automatic || !!requested && events.some(e => e.type === "gate.resolved" && e.payload.gateId === gateId &&
      (e.payload.optionId === approveOption || (metadata && approvedForSession(requested, e.payload.optionId, approveOption))));
    return { entry, accepted, gate: automatic ? undefined : withSessionOption({ kind: "mcp_approval", approveOption, question: {
      id: "", text: "Allow this MCP tool call once?", allowFreeform: false,
      approvalScope: { toolName: entry.name, serverName: config.name },
      details: [{ label: "Server", value: display(config.name) }, { label: "Connection", value: target },
        { label: "Tool", value: display(entry.name) }, { label: "Arguments", value: args }],
      options: [{ id: approveOption, label: "Allow once" }, { id: "reject", label: "Reject" }],
    } }, metadata) };
  }

  return {
    isGrantCurrent(grant) {
      return Boolean(grant.serverRevision && servers.revision(grant.serverId) === grant.serverRevision);
    },
    promptContext: () => servers.promptContext(),
    selectedContext: ids => servers.selectedContext?.(ids) ?? "",
    async available(signal) { signal?.throwIfAborted(); return servers.ready().length ? definitions : []; },
    async review(call, turn, context) { return (await approval(call, turn, context)).gate; },
    async execute(call, turn, context) {
      const { entry, accepted, description } = await approval(call, turn, context);
      if (!accepted || servers.revision(entry.config.id) !== entry.revision) throw new Error("MCP approval expired.");
      context.signal.throwIfAborted();
      if (description) return { failed: false, text: JSON.stringify(description) };
      const result = await servers.call(entry.config.id, entry.name, call.args.arguments ?? {},
        { signal: context.signal, folderId: turn.folderId ?? "folder:default" });
      return { failed: result.isError === true, text: JSON.stringify(result.content ?? []) };
    },
  };
}
