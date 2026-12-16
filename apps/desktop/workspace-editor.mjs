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

export function createHostActionGuard({ trusted, legacyTabs, hostStartup, isHostReady }) {
  return async function ensureHostActionReady(event, errorMessage, { allowWithoutHost = false, requireReady } = {}) {
    if (!trusted(event) || legacyTabs) {
      throw new Error(errorMessage);
    }
    if (!allowWithoutHost) {
      try {
        await hostStartup;
      } catch {
        throw new Error(errorMessage);
      }
      if (!trusted(event) || !isHostReady() || (requireReady && !requireReady())) {
        throw new Error(errorMessage);
      }
    }
  };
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
    const lostReply = (message, code) => {
      if (!mutates) {
        const err = new Error(message);
        if (code) err.code = code;
        return finish(err);
      }
      uncertainPorts.set(port, unconfirmedEdit);
      finish(null, unconfirmedEdit);
    };
    const closed = () => lostReply("Editor port disconnected during command", "LIVE_STAGE_SESSION_CLOSED");
    const reply = ({ data }) => {
      if (data?.id !== id || data.method) return;
      if (mutates && data.ok === true && data.result?.uncertain === true) {
        uncertainPorts.set(port, unconfirmedEdit);
        return finish(null, unconfirmedEdit);
      }
      if (data.ok === true) return finish(null, data.result);
      const err = new Error(data.error ?? "Editor rejected command");
      if (typeof data.errorCode === "string" && data.errorCode) err.code = data.errorCode;
      if (Number.isInteger(data.selectedSlide) && data.selectedSlide >= 1) err.selectedSlide = data.selectedSlide;
      if (typeof data.selectedSlideBlank === "boolean") err.selectedSlideBlank = data.selectedSlideBlank;
      if (data.slideCleared === true) err.slideCleared = true;
      if (data.untouched === true) err.untouched = true;
      if (data.coverAckTimeout === true) err.coverAckTimeout = true;
      if (data.staticPreviewFallback === true) err.staticPreviewFallback = true;
      finish(err);
    };
    const timer = setTimeout(() => lostReply("Editor command timed out", "LIVE_STAGE_TIMEOUT"), timeout);
    port.on("message", reply).once("close", closed);
    try { port.postMessage({ ...command, id }); }
    catch (error) { finish(error); }
  });
}
