import { randomUUID } from "node:crypto";
import path from "node:path";
import { editorCommandTimeoutMs, editorSaveTimeoutMs, editorToolAccess, isEditorClientToolName, parseEditorClientTool } from "../../packages/contracts/src/editor-bridge.ts";

const pendingEdits = new WeakSet();
const uncertainPorts = new WeakMap();
const unconfirmedEdit = {
  uncertain: true, retryable: false,
  reason: "The editor did not confirm the dispatched edit. Inspect it and reopen the editor before making another agent edit.",
};

export function recordId(value) {
  if (typeof value !== "string" || !value || value === "." || value === "..") throw new Error("Invalid record ID");
  return encodeURIComponent(value);
}

export async function libraryRecord(connection, fileId, route) {
  const response = await fetch(`${connection.origin}/v1/files/${recordId(fileId)}/${route}`, {
    headers: { Authorization: `Bearer ${connection.token}` }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Library file unavailable (HTTP ${response.status})`);
  return response.json();
}

export async function libraryPath(connection, fileId) {
  const file = await libraryRecord(connection, fileId, "path");
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Expected an absolute library path");
  return file;
}

export function commandTimeout(method, tool) {
  const saves = method === "saveIntent" || method === "exportCopy" ||
    (method === "agent.exec" && isEditorClientToolName(tool) && editorToolAccess(tool) === "save");
  return saves ? editorSaveTimeoutMs : editorCommandTimeoutMs;
}

export function editorCommand(port, command, timeout = commandTimeout(command.method, command.tool)) {
  if (!port) return Promise.reject(new Error("Editor port is disconnected"));
  let mutates = false;
  if (command.method === "agent.exec") {
    const operation = parseEditorClientTool(command.tool, command.args);
    if (!operation || typeof command.callId !== "string" || !command.callId.trim() || command.callId.length > 128) {
      return Promise.reject(new Error("Invalid editor tool or arguments"));
    }
    const toolAccess = editorToolAccess(operation.tool);
    command = { method: "agent.exec", callId: command.callId, ...operation, toolAccess };
    mutates = toolAccess !== "read";
    if (mutates) {
      if (uncertainPorts.has(port)) return Promise.resolve(uncertainPorts.get(port));
      if (pendingEdits.has(port)) return Promise.reject(new Error("An editor tool edit is already pending"));
      pendingEdits.add(port);
    }
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer);
      port.off("message", reply);
      port.off("close", closed);
      if (mutates) pendingEdits.delete(port);
      if (error) reject(error);
      else resolve(result);
    };
    const lostReply = message => {
      if (!mutates) return finish(new Error(message));
      uncertainPorts.set(port, unconfirmedEdit);
      finish(null, unconfirmedEdit);
    };
    const closed = () => lostReply("Editor port disconnected during command");
    const reply = ({ data }) => {
      if (data?.id !== id || data.method) return;
      if (mutates && data.ok === true && data.result?.uncertain === true) {
        uncertainPorts.set(port, unconfirmedEdit);
        return finish(null, unconfirmedEdit);
      }
      finish(data.ok === true ? null : new Error(data.error ?? "Editor rejected command"), data.result);
    };
    const timer = setTimeout(() => lostReply("Editor command timed out"), timeout);
    port.on("message", reply).once("close", closed);
    try { port.postMessage({ ...command, id }); }
    catch (error) { finish(error); }
  });
}
